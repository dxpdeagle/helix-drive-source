import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { SecureChannel, ChannelPeerInfo, ChannelMessage } from '../crypto/channel';
import type { DeviceId } from '../types';
import { Envelope, WireMessage } from './protocol';

export interface PeerResponse {
  body: Envelope;
  blob?: Buffer;
}

export type RequestHandler = (
  message: Envelope,
  blob: Buffer | undefined,
  peer: PeerSession,
) => Promise<{ body: WireMessage; blob?: Buffer } | void>;

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * One live connection to another member's PC.
 *
 * Adds request/response correlation and liveness tracking on top of the
 * encrypted channel. A peer that stops answering pings is treated as offline;
 * nothing is assumed about why, because a friend's PC going to sleep is the
 * normal case rather than an error.
 */
export class PeerSession extends EventEmitter {
  readonly deviceId: DeviceId;
  readonly info: ChannelPeerInfo;
  via: 'lan' | 'direct' | 'relay';
  address?: string;
  rttMs?: number;
  lastSeenAt = Date.now();
  remoteStatus?: Extract<WireMessage, { m: 'status' }>;

  private pending = new Map<string, {
    resolve: (value: PeerResponse) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private handler?: RequestHandler;
  private closed = false;

  constructor(
    private readonly channel: SecureChannel,
    opts: { via: 'lan' | 'direct' | 'relay'; address?: string },
  ) {
    super();
    this.info = channel.peer;
    this.deviceId = channel.peer.deviceId;
    this.via = opts.via;
    this.address = opts.address;

    channel.on('message', (msg: ChannelMessage) => this.dispatch(msg));
    channel.on('close', (reason?: string) => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason ?? 'connection closed'));
      }
      this.pending.clear();
      this.emit('close', reason);
    });
    channel.on('error', (err: Error) => this.emit('error', err));
  }

  onRequest(handler: RequestHandler): void {
    this.handler = handler;
  }

  get isOpen(): boolean {
    return !this.closed && this.channel.isOpen;
  }

  notify(message: WireMessage, blob?: Buffer): void {
    if (!this.isOpen) return;
    if (blob) this.channel.sendBlob(message, blob);
    else this.channel.send(message);
  }

  request(
    message: WireMessage,
    opts: { blob?: Buffer; timeoutMs?: number } = {},
  ): Promise<PeerResponse> {
    if (!this.isOpen) return Promise.reject(new Error('peer is not connected'));
    const rid = randomBytes(8).toString('hex');
    const payload = { ...message, rid } as Envelope;
    return new Promise<PeerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error(`peer did not answer "${message.m}" in time`));
      }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      this.pending.set(rid, { resolve, reject, timer });
      if (opts.blob) this.channel.sendBlob(payload, opts.blob);
      else this.channel.send(payload);
    });
  }

  async ping(): Promise<number> {
    const started = Date.now();
    await this.request({ m: 'ping', t: started }, { timeoutMs: 10_000 });
    this.rttMs = Date.now() - started;
    this.lastSeenAt = Date.now();
    return this.rttMs;
  }

  waitForDrain(): Promise<void> {
    return this.channel.waitForDrain();
  }

  close(reason?: string): void {
    this.channel.close(reason);
  }

  private dispatch(msg: ChannelMessage): void {
    this.lastSeenAt = Date.now();
    const body = (msg.kind === 'json' ? msg.body : msg.header) as Envelope;
    const blob = msg.kind === 'blob' ? msg.blob : undefined;
    if (!body || typeof body.m !== 'string') return;

    const rid = body.rid;
    if (rid && this.pending.has(rid)) {
      const entry = this.pending.get(rid)!;
      this.pending.delete(rid);
      clearTimeout(entry.timer);
      entry.resolve({ body, blob });
      return;
    }

    if (body.m === 'status') {
      this.remoteStatus = body as unknown as Extract<WireMessage, { m: 'status' }>;
      this.emit('status', this.remoteStatus);
    }

    void this.handleIncoming(body, blob, rid);
  }

  private async handleIncoming(
    body: Envelope,
    blob: Buffer | undefined,
    rid: string | undefined,
  ): Promise<void> {
    if (body.m === 'ping') {
      if (rid) this.channel.send({ m: 'pong', t: body.t, rid });
      return;
    }
    if (!this.handler) {
      if (rid) this.channel.send({ m: 'error', reason: 'node is not ready', rid });
      return;
    }
    try {
      const result = await this.handler(body, blob, this);
      if (!rid || !result) return;
      const payload = { ...result.body, rid } as Envelope;
      if (result.blob) this.channel.sendBlob(payload, result.blob);
      else this.channel.send(payload);
    } catch (err) {
      if (rid) this.channel.send({ m: 'error', reason: String(err), rid });
      this.emit('error', err);
    }
  }
}
