import * as net from 'node:net';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import WebSocket from 'ws';
import { SecureChannel, HandshakeOptions } from '../crypto/channel';
import { PeerSession } from './peer';

/**
 * TCP transport.
 *
 * Each app listens on one TCP port for inbound peer connections and dials out
 * to addresses learned from discovery, invites, or peer gossip. The port must
 * be reachable for members on other networks to connect directly; when it is
 * not, the optional relay is used instead. Nothing here opens a firewall hole
 * or configures a router on the user's behalf.
 */

export interface ListenerOptions extends HandshakeOptions {
  port: number;
  host?: string;
  maxPendingHandshakes?: number;
}

export class PeerListener extends EventEmitter {
  private server?: net.Server;
  private pending = 0;

  constructor(private readonly opts: ListenerOptions) {
    super();
  }

  get port(): number {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : 0;
  }

  async start(): Promise<number> {
    const max = this.opts.maxPendingHandshakes ?? 16;
    this.server = net.createServer({ noDelay: true });

    this.server.on('connection', (socket) => {
      if (this.pending >= max) {
        socket.destroy();
        return;
      }
      this.pending += 1;
      socket.setKeepAlive(true, 20_000);
      SecureChannel.open(socket, this.opts, 'responder')
        .then((channel) => {
          this.pending -= 1;
          const session = new PeerSession(channel, {
            via: isPrivate(socket.remoteAddress) ? 'lan' : 'direct',
            address: `${socket.remoteAddress}:${socket.remotePort}`,
          });
          this.emit('peer', session);
        })
        .catch((err) => {
          this.pending -= 1;
          this.emit('refused', { address: socket.remoteAddress, error: String(err) });
        });
    });

    this.server.on('error', (err) => this.emit('error', err));

    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.opts.port, this.opts.host ?? '0.0.0.0', () => {
        this.server!.off('error', reject);
        resolve(this.port);
      });
    });
  }

  stop(): void {
    this.server?.close();
    this.server = undefined;
  }
}

export async function dialPeer(
  address: string,
  opts: HandshakeOptions,
  timeoutMs = 10_000,
): Promise<PeerSession> {
  const { host, port } = splitAddress(address);
  const socket = await connect(host, port, timeoutMs);
  const channel = await SecureChannel.open(socket, opts, 'initiator');
  return new PeerSession(channel, {
    via: isPrivate(host) ? 'lan' : 'direct',
    address,
  });
}

/** Wrap an already-connected stream (for example a relayed socket). */
export async function adoptSocket(
  socket: Duplex,
  opts: HandshakeOptions,
  role: 'initiator' | 'responder',
  via: 'lan' | 'direct' | 'relay',
  address?: string,
): Promise<PeerSession> {
  const channel = await SecureChannel.open(socket, opts, role);
  return new PeerSession(channel, { via, address });
}

/** Open a TCP rendezvous stream or a WebSocket stream for hosted relays. */
export async function connectRendezvous(address: string, timeoutMs = 15_000): Promise<Duplex> {
  if (!/^wss?:\/\//i.test(address)) {
    const { host, port } = splitAddress(address);
    return connect(host, port, timeoutMs);
  }

  const ws = new WebSocket(address, { perMessageDeflate: false, maxPayload: 20 * 1024 * 1024 });
  ws.binaryType = 'nodebuffer';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('timed out connecting to the rendezvous WebSocket'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('error', onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    ws.once('error', onError);
    ws.once('open', () => {
      cleanup();
      resolve(new WebSocketDuplex(ws));
    });
  });
}

/** Presents binary WebSocket messages as a byte stream for the existing protocol. */
class WebSocketDuplex extends Duplex {
  private wasClosed = false;

  constructor(private readonly ws: WebSocket) {
    super({ allowHalfOpen: false });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return this.destroy(new Error('relay sent a non-binary WebSocket message'));
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      this.push(chunk);
    });
    ws.on('close', () => {
      this.wasClosed = true;
      this.push(null);
    });
    ws.on('error', (error) => this.destroy(error));
  }

  override _read(): void {
    // WebSocket messages are already buffered by ws; Duplex's own readable
    // high-water mark keeps the protocol parser from consuming too quickly.
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.ws.readyState !== WebSocket.OPEN) return callback(new Error('relay WebSocket is not open'));
    this.ws.send(chunk, { binary: true }, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.ws.close();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.wasClosed && this.ws.readyState !== WebSocket.CLOSED) this.ws.terminate();
    callback(error);
  }
}

export function connect(host: string, port: number, timeoutMs = 10_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, noDelay: true });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timed out connecting to ${host}:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setKeepAlive(true, 20_000);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export function splitAddress(address: string): { host: string; port: number } {
  const index = address.lastIndexOf(':');
  if (index < 0) throw new Error(`"${address}" is not a host:port address`);
  const host = address.slice(0, index).replace(/^\[|\]$/g, '');
  const port = Number(address.slice(index + 1));
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`"${address}" does not contain a valid port`);
  }
  return { host, port };
}

export function isPrivate(host?: string): boolean {
  if (!host) return false;
  if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return true;
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 169;
}
