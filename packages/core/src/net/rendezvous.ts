import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { signObject } from '../crypto/identity';
import { connectRendezvous } from './transport';
import { hashedGroupId } from './discovery';
import type { DeviceId } from '../types';

/**
 * Optional rendezvous / relay client.
 *
 * Friends on the same network never need this. It exists for the case where
 * two members are behind home routers with no reachable port, which is the
 * common situation on the public internet.
 *
 * What the rendezvous service sees and stores:
 *   - a *hash* of the group id, not the group id
 *   - member device ids, display names, identity public keys
 *   - the IP address and port each member connects from
 *   - nothing is persisted: registrations live only while a member is connected
 *
 * When it relays, it copies encrypted bytes between two sockets. The secure
 * channel is established end to end between the two members, so the relay
 * cannot read file contents, file names, or operations. It can see how much
 * data moves and when. Running one costs whatever a small VPS costs; the
 * source is in packages/rendezvous.
 */

export interface RendezvousPeerRecord {
  deviceId: DeviceId;
  displayName: string;
  signingPublicKey: string;
  addresses: string[];
}

export interface RendezvousOptions {
  url: string; // host:port or wss://host/relay
  groupId: string;
  deviceId: DeviceId;
  signingPublicKey: string;
  signingPrivateKey: string;
  displayName: string;
  addresses: string[];
  reconnectMs?: number;
}

type ControlMessage =
  | { op: 'registered'; peers: RendezvousPeerRecord[] }
  | { op: 'peers'; peers: RendezvousPeerRecord[] }
  | { op: 'connecting'; session: string }
  | { op: 'incoming'; from: DeviceId; session: string }
  | { op: 'error'; reason: string }
  | { op: 'pong' };

export class RendezvousClient extends EventEmitter {
  private socket?: Duplex;
  private buffer: Buffer = Buffer.alloc(0);
  private retry?: NodeJS.Timeout;
  private stopped = false;
  private heartbeat?: NodeJS.Timeout;
  private connectWaiters = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  peers: RendezvousPeerRecord[] = [];
  connected = false;

  constructor(private readonly opts: RendezvousOptions) {
    super();
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.openControl();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.socket?.destroy();
    this.socket = undefined;
    this.connected = false;
  }

  /**
   * Ask the service to introduce us to `target`. Resolves with a socket that is
   * piped to that peer; the caller then runs the normal secure handshake over it.
   */
  async waitConnected(timeoutMs = 120_000): Promise<void> {
    if (this.connected) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('rendezvous relay is still unavailable')); }, timeoutMs);
      const onConnected = () => { cleanup(); resolve(); };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('connected', onConnected);
      };
      this.on('connected', onConnected);
      if (this.connected) onConnected();
    });
  }

  async openRelay(target: DeviceId): Promise<Duplex> {
    if (!this.socket || !this.connected) throw new Error('not connected to the rendezvous service');
    const session = randomBytes(16).toString('hex');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connectWaiters.delete(session);
        reject(new Error('rendezvous did not prepare the relay session'));
      }, 15_000);
      this.connectWaiters.set(session, { resolve, reject, timer });
      this.send({ op: 'connect', target, session });
    });
    const socket = await connectRendezvous(this.opts.url, 15_000);
    writeFrame(socket, { op: 'open', session, deviceId: this.opts.deviceId });
    await waitForAck(socket);
    return socket;
  }

  /** Accept an inbound relay introduction. */
  async acceptRelay(session: string): Promise<Duplex> {
    const socket = await connectRendezvous(this.opts.url, 15_000);
    writeFrame(socket, { op: 'accept', session, deviceId: this.opts.deviceId });
    await waitForAck(socket);
    return socket;
  }

  private async openControl(): Promise<void> {
    let socket: Duplex;
    try {
      socket = await connectRendezvous(this.opts.url, 15_000);
    } catch (err) {
      this.emit('offline', String(err));
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    this.buffer = Buffer.alloc(0);

    const payload = {
      op: 'register' as const,
      groupHash: hashedGroupId(this.opts.groupId),
      deviceId: this.opts.deviceId,
      signingPublicKey: this.opts.signingPublicKey,
      displayName: this.opts.displayName,
      addresses: this.opts.addresses,
      ts: Date.now(),
    };
    writeFrame(socket, { ...payload, sig: signObject(this.opts.signingPrivateKey, payload) });

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const frame = takeFrame(this.buffer);
        if (!frame) break;
        this.buffer = frame.rest;
        this.onControl(frame.message as ControlMessage);
      }
    });
    socket.on('error', (err) => this.emit('offline', String(err)));
    socket.on('close', () => {
      this.connected = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      this.emit('disconnected');
      this.scheduleRetry();
    });
  }

  private onControl(message: ControlMessage): void {
    switch (message.op) {
      case 'registered':
        this.connected = true;
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.heartbeat = setInterval(() => this.send({ op: 'ping' }), 60_000);
        this.heartbeat.unref();
        this.peers = message.peers;
        this.emit('connected', message.peers);
        break;
      case 'peers':
        this.peers = message.peers;
        this.emit('peers', message.peers);
        break;
      case 'incoming':
        this.emit('incoming', message);
        break;
      case 'connecting': {
        const waiter = this.connectWaiters.get(message.session);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.connectWaiters.delete(message.session);
          waiter.resolve();
        }
        break;
      }
      case 'error':
        for (const [session, waiter] of this.connectWaiters) {
          clearTimeout(waiter.timer);
          this.connectWaiters.delete(session);
          waiter.reject(new Error(message.reason));
        }
        this.emit('serviceError', new Error(message.reason));
        break;
      case 'pong':
        break;
    }
  }

  private send(message: unknown): void {
    if (this.socket) writeFrame(this.socket, message);
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.openControl();
    }, this.opts.reconnectMs ?? 15_000);
  }
}

export function writeFrame(socket: Duplex, message: unknown): void {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  socket.write(Buffer.concat([head, body]));
}

export function takeFrame(
  buffer: Buffer,
): { message: unknown; rest: Buffer } | null {
  if (buffer.length < 4) return null;
  const len = buffer.readUInt32BE(0);
  if (len > 1024 * 1024) throw new Error('rendezvous frame too large');
  if (buffer.length < 4 + len) return null;
  const message = JSON.parse(buffer.subarray(4, 4 + len).toString('utf8'));
  return { message, rest: buffer.subarray(4 + len) };
}

function waitForAck(socket: Duplex): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('relay did not acknowledge the session'));
    }, 15_000);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let frame: { message: unknown; rest: Buffer } | null;
      try {
        frame = takeFrame(buffer);
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }
      if (!frame) return;
      const message = frame.message as { op?: string; reason?: string };
      // Anything the relay sent after the ack belongs to the peer channel.
      if (frame.rest.length) socket.unshift(frame.rest);
      cleanup();
      if (message.op === 'paired') resolve();
      else reject(new Error(message.reason ?? 'relay refused the session'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.once('error', onError);
  });
}
