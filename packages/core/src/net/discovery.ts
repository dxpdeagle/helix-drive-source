import * as dgram from 'node:dgram';
import * as os from 'node:os';
import { EventEmitter } from 'node:events';
import { sha256 } from '../ids';
import { signObject, verifyObject, deviceIdFromPublicKey } from '../crypto/identity';
import type { DeviceId } from '../types';

/**
 * Local network discovery.
 *
 * Members on the same home or office network find each other with a signed UDP
 * broadcast, so a group of friends in one house needs no server at all. The
 * group id is hashed before it goes on the wire, and the announcement is signed,
 * so a bystander on the network learns only that "some Helix group exists" and
 * cannot impersonate a member.
 *
 * Friends on different networks need either a reachable address (port forward)
 * or the optional rendezvous service. See ARCHITECTURE.md.
 */

export const DEFAULT_DISCOVERY_PORT = 47631;

interface Announcement {
  v: 1;
  g: string; // hashed group id
  d: DeviceId;
  k: string; // signing public key
  n: string; // display name
  p: number; // TCP port for peer connections
  ts: number;
  sig: string;
}

export interface DiscoveredPeer {
  deviceId: DeviceId;
  signingPublicKey: string;
  displayName: string;
  address: string;
  port: number;
  via: 'lan';
  seenAt: number;
}

export interface DiscoveryOptions {
  groupId: string;
  deviceId: DeviceId;
  signingPublicKey: string;
  signingPrivateKey: string;
  displayName: string;
  tcpPort: number;
  discoveryPort?: number;
  intervalMs?: number;
}

export function hashedGroupId(groupId: string): string {
  return sha256(`helix-group-v1:${groupId}`).toString('hex').slice(0, 24);
}

export class LanDiscovery extends EventEmitter {
  private socket?: dgram.Socket;
  private timer?: NodeJS.Timeout;
  private boundPort = 0;
  private readonly port: number;
  private readonly interval: number;
  private readonly groupHash: string;
  private stopped = false;

  constructor(private readonly opts: DiscoveryOptions) {
    super();
    this.port = opts.discoveryPort ?? DEFAULT_DISCOVERY_PORT;
    this.interval = opts.intervalMs ?? 5_000;
    this.groupHash = hashedGroupId(opts.groupId);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.socket = await this.bind(this.port).catch(async (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      // Another Helix instance on this PC already owns the well-known port.
      // Binding an ephemeral port still lets us announce ourselves - peers read
      // our TCP port from the packet, not from its source port.
      this.emit('notice', 'discovery port in use; announcing from an ephemeral port');
      return this.bind(0);
    });
    this.boundPort = this.socket.address().port;
    this.socket.setBroadcast(true);
    this.socket.on('message', (data, rinfo) => this.onMessage(data, rinfo));
    this.socket.on('error', (err) => this.emit('error', err));
    this.announce();
    this.timer = setInterval(() => this.announce(), this.interval);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
    this.socket = undefined;
  }

  /** Send an announcement immediately, e.g. right after connecting. */
  announce(): void {
    if (!this.socket || this.stopped) return;
    const unsigned = {
      v: 1 as const,
      g: this.groupHash,
      d: this.opts.deviceId,
      k: this.opts.signingPublicKey,
      n: this.opts.displayName,
      p: this.opts.tcpPort,
      ts: Date.now(),
    };
    const message: Announcement = {
      ...unsigned,
      sig: signObject(this.opts.signingPrivateKey, unsigned),
    };
    const payload = Buffer.from(JSON.stringify(message), 'utf8');
    for (const address of broadcastAddresses()) {
      this.socket.send(payload, this.port, address, (err) => {
        // Broadcast failures are routine on interfaces without a route.
        if (err && (err as NodeJS.ErrnoException).code !== 'ENETUNREACH') {
          this.emit('notice', `broadcast to ${address} failed: ${err.message}`);
        }
      });
      if (this.boundPort !== this.port) {
        this.socket.send(payload, this.boundPort, '127.0.0.1', () => undefined);
      }
    }
  }

  private bind(port: number): Promise<dgram.Socket> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.once('error', reject);
      socket.bind(port, () => {
        socket.off('error', reject);
        resolve(socket);
      });
    });
  }

  private onMessage(data: Buffer, rinfo: dgram.RemoteInfo): void {
    let msg: Announcement;
    try {
      msg = JSON.parse(data.toString('utf8')) as Announcement;
    } catch {
      return;
    }
    if (msg.v !== 1 || msg.g !== this.groupHash) return;
    if (msg.d === this.opts.deviceId) return;
    if (Math.abs(Date.now() - msg.ts) > 5 * 60 * 1000) return;
    if (deviceIdFromPublicKey(msg.k) !== msg.d) return;
    const { sig, ...unsigned } = msg;
    if (!verifyObject(msg.k, unsigned, sig)) return;

    this.emit('peer', {
      deviceId: msg.d,
      signingPublicKey: msg.k,
      displayName: msg.n,
      address: rinfo.address,
      port: msg.p,
      via: 'lan',
      seenAt: Date.now(),
    } satisfies DiscoveredPeer);
  }
}

function broadcastAddresses(): string[] {
  const out = new Set<string>(['255.255.255.255']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const addr of addresses ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (!addr.address || !addr.netmask) continue;
      out.add(broadcastFor(addr.address, addr.netmask));
    }
  }
  return [...out];
}

function broadcastFor(address: string, netmask: string): string {
  const a = address.split('.').map(Number);
  const m = netmask.split('.').map(Number);
  return a.map((octet, i) => (octet & m[i]) | (~m[i] & 255)).join('.');
}

/** Addresses this PC could be reached on, for invites and peer gossip. */
export function localAddresses(port: number): string[] {
  const out: string[] = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const addr of addresses ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      out.push(`${addr.address}:${port}`);
    }
  }
  if (out.length === 0) out.push(`127.0.0.1:${port}`);
  return out;
}
