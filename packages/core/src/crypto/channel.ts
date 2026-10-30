import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { canonicalJson, sha256 } from '../ids';
import { signObject, verifyObject, deviceIdFromPublicKey } from './identity';
import type { DeviceId, GroupId } from '../types';

/**
 * Authenticated, encrypted peer channel.
 *
 * Why not plain TLS: membership here is a list of known Ed25519 public keys,
 * not a certificate authority. A handshake that authenticates those exact keys
 * is both simpler to reason about and removes any need to ship or trust certs.
 *
 * Handshake (3 messages, sent as plaintext length-prefixed frames):
 *   1. initiator -> responder : group id, identity key, ephemeral X25519 key, nonce
 *   2. responder -> initiator : same, plus a signature over the full transcript
 *   3. initiator -> responder : signature over the full transcript
 *
 * Both sides then derive directional AES-256-GCM keys from the X25519 shared
 * secret bound to the transcript. A man in the middle cannot complete the
 * handshake without one of the two private identity keys, and replaying an old
 * transcript yields keys nobody holds.
 */

const PROTOCOL_VERSION = 1;
const MAX_FRAME = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;

export interface ChannelPeerInfo {
  deviceId: DeviceId;
  signingPublicKey: string;
  displayName: string;
}

export interface HandshakeOptions {
  groupId: GroupId;
  deviceId: DeviceId;
  signingPublicKey: string;
  signingPrivateKey: string;
  displayName: string;
  /** Return false to refuse a peer that is not a current group member. */
  authorize: (peer: ChannelPeerInfo) => boolean | Promise<boolean>;
}

interface HelloBody {
  v: number;
  groupId: string;
  deviceId: string;
  signPub: string;
  ephPub: string;
  nonce: string;
  name: string;
}

export type ChannelMessage =
  | { kind: 'json'; body: unknown }
  | { kind: 'blob'; header: unknown; blob: Buffer };

const FRAME_JSON = 0;
const FRAME_BLOB = 1;

export class SecureChannel extends EventEmitter {
  peer!: ChannelPeerInfo;

  private sendKey!: Buffer;
  private recvKey!: Buffer;
  private sendCounter = 0n;
  private recvCounter = 0n;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private established = false;

  private constructor(private readonly socket: Duplex) {
    super();
  }

  static async open(
    socket: Duplex,
    opts: HandshakeOptions,
    role: 'initiator' | 'responder',
  ): Promise<SecureChannel> {
    const channel = new SecureChannel(socket);
    try {
      await channel.handshake(opts, role);
    } catch (err) {
      socket.destroy();
      throw err;
    }
    channel.startReading();
    return channel;
  }

  private async handshake(opts: HandshakeOptions, role: 'initiator' | 'responder'): Promise<void> {
    const eph = generateKeyPairSync('x25519');
    const ephPubDer = eph.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

    const mine: HelloBody = {
      v: PROTOCOL_VERSION,
      groupId: opts.groupId,
      deviceId: opts.deviceId,
      signPub: opts.signingPublicKey,
      ephPub: ephPubDer.toString('base64'),
      nonce: randomBytes(32).toString('base64'),
      name: opts.displayName,
    };

    let init: HelloBody;
    let resp: HelloBody;

    if (role === 'initiator') {
      await this.writePlainFrame(Buffer.from(canonicalJson(mine), 'utf8'));
      const raw = await this.readPlainFrame();
      resp = parseHello(raw);
      init = mine;
      verifyTranscript('responder', init, resp, raw, resp.signPub);
      const sig = signObject(opts.signingPrivateKey, transcript('initiator', init, resp));
      await this.writePlainFrame(Buffer.from(canonicalJson({ sig }), 'utf8'));
    } else {
      const raw = await this.readPlainFrame();
      init = parseHello(raw);
      resp = mine;
      if (init.v !== PROTOCOL_VERSION) throw new Error(`unsupported protocol version ${init.v}`);
      if (init.groupId !== opts.groupId) throw new Error('peer belongs to a different group');
      const sig = signObject(opts.signingPrivateKey, transcript('responder', init, resp));
      await this.writePlainFrame(Buffer.from(canonicalJson({ ...resp, sig }), 'utf8'));
      const confirm = JSON.parse((await this.readPlainFrame()).toString('utf8')) as { sig?: string };
      if (!confirm.sig) throw new Error('peer did not confirm the handshake');
      if (!verifyObject(init.signPub, transcript('initiator', init, resp), confirm.sig)) {
        throw new Error('peer failed to prove ownership of its identity key');
      }
    }

    const other = role === 'initiator' ? resp : init;
    if (other.groupId !== opts.groupId) throw new Error('peer belongs to a different group');
    if (deviceIdFromPublicKey(other.signPub) !== other.deviceId) {
      throw new Error('peer device id does not match its identity key');
    }
    if (other.deviceId === opts.deviceId) throw new Error('refusing to connect to self');

    const peer: ChannelPeerInfo = {
      deviceId: other.deviceId,
      signingPublicKey: other.signPub,
      displayName: other.name,
    };
    if (!(await opts.authorize(peer))) {
      throw new Error(`peer ${other.deviceId} is not an approved member of this group`);
    }
    this.peer = peer;

    const shared = diffieHellman({
      privateKey: eph.privateKey,
      publicKey: createPublicKey({
        key: Buffer.from(other.ephPub, 'base64'),
        format: 'der',
        type: 'spki',
      }),
    });
    const salt = sha256(Buffer.concat([
      Buffer.from(init.nonce, 'base64'),
      Buffer.from(resp.nonce, 'base64'),
    ]));
    // Bind the keys to the stripped transcript: the wire copy of the responder
    // hello also carries its signature, so hashing the raw objects would give
    // the two sides different key material.
    const material = Buffer.from(
      hkdfSync(
        'sha256',
        shared,
        salt,
        Buffer.from(canonicalJson({ init: strip(init), resp: strip(resp) })),
        64,
      ),
    );
    const initToResp = material.subarray(0, 32);
    const respToInit = material.subarray(32, 64);
    this.sendKey = role === 'initiator' ? initToResp : respToInit;
    this.recvKey = role === 'initiator' ? respToInit : initToResp;
    this.established = true;
  }

  send(body: unknown): void {
    const json = Buffer.from(JSON.stringify(body), 'utf8');
    this.writeSealed(Buffer.concat([Buffer.from([FRAME_JSON]), json]));
  }

  sendBlob(header: unknown, blob: Buffer): void {
    const json = Buffer.from(JSON.stringify(header), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(json.length, 0);
    this.writeSealed(Buffer.concat([Buffer.from([FRAME_BLOB]), len, json, blob]));
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.emit('close', reason);
  }

  get isOpen(): boolean {
    return !this.closed && this.established;
  }

  /** Backpressure signal so transfer loops do not outrun the socket. */
  get writableNeedsDrain(): boolean {
    return (this.socket as unknown as { writableNeedsDrain?: boolean }).writableNeedsDrain === true;
  }

  waitForDrain(): Promise<void> {
    if (!this.writableNeedsDrain) return Promise.resolve();
    return new Promise((resolve) => this.socket.once('drain', () => resolve()));
  }

  // --- framing ---------------------------------------------------------

  private writeSealed(payload: Buffer): void {
    if (this.closed) return;
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(this.sendCounter, 4);
    this.sendCounter += 1n;
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonce);
    const body = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    this.socket.write(Buffer.concat([head, body]));
  }

  private startReading(): void {
    this.socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      try {
        this.drainFrames();
      } catch (err) {
        this.emit('error', err);
        this.close(String(err));
      }
    });
    this.socket.on('error', (err) => {
      this.emit('error', err);
      this.close(String(err));
    });
    this.socket.on('close', () => this.close('socket closed'));
  }

  private drainFrames(): void {
    for (;;) {
      if (this.buffer.length < 4) return;
      const len = this.buffer.readUInt32BE(0);
      if (len > MAX_FRAME) throw new Error(`frame of ${len} bytes exceeds the limit`);
      if (this.buffer.length < 4 + len) return;
      const body = this.buffer.subarray(4, 4 + len);
      this.buffer = this.buffer.subarray(4 + len);
      this.emitMessage(this.openSealed(body));
    }
  }

  private openSealed(body: Buffer): Buffer {
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(this.recvCounter, 4);
    this.recvCounter += 1n;
    const tag = body.subarray(body.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', this.recvKey, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
  }

  private emitMessage(payload: Buffer): void {
    const kind = payload[0];
    if (kind === FRAME_JSON) {
      this.emit('message', { kind: 'json', body: JSON.parse(payload.subarray(1).toString('utf8')) });
      return;
    }
    if (kind === FRAME_BLOB) {
      const headerLen = payload.readUInt32BE(1);
      const header = JSON.parse(payload.subarray(5, 5 + headerLen).toString('utf8'));
      this.emit('message', {
        kind: 'blob',
        header,
        blob: Buffer.from(payload.subarray(5 + headerLen)),
      });
      return;
    }
    throw new Error(`unknown frame kind ${kind}`);
  }

  private writePlainFrame(payload: Buffer): Promise<void> {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(payload.length, 0);
    return new Promise((resolve, reject) => {
      this.socket.write(Buffer.concat([head, payload]), (err) => (err ? reject(err) : resolve()));
    });
  }

  private readPlainFrame(): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('handshake timed out'));
      }, HANDSHAKE_TIMEOUT_MS);

      const onData = (chunk: Buffer) => {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        if (this.buffer.length < 4) return;
        const len = this.buffer.readUInt32BE(0);
        if (len > 64 * 1024) {
          cleanup();
          reject(new Error('handshake frame too large'));
          return;
        }
        if (this.buffer.length < 4 + len) return;
        const body = Buffer.from(this.buffer.subarray(4, 4 + len));
        this.buffer = Buffer.from(this.buffer.subarray(4 + len));
        cleanup();
        resolve(body);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('peer closed the connection during the handshake'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.socket.off('data', onData);
        this.socket.off('error', onError);
        this.socket.off('close', onClose);
      };

      this.socket.on('data', onData);
      this.socket.once('error', onError);
      this.socket.once('close', onClose);
      onData(Buffer.alloc(0));
    });
  }
}

function parseHello(raw: Buffer): HelloBody {
  const parsed = JSON.parse(raw.toString('utf8')) as Partial<HelloBody>;
  for (const key of ['v', 'groupId', 'deviceId', 'signPub', 'ephPub', 'nonce'] as const) {
    if (parsed[key] === undefined) throw new Error(`handshake is missing "${key}"`);
  }
  return strip({ ...parsed, name: parsed.name ?? '' } as HelloBody);
}

function transcript(role: 'initiator' | 'responder', init: HelloBody, resp: HelloBody) {
  return { role, init: strip(init), resp: strip(resp) };
}

function strip(h: HelloBody): HelloBody {
  const { v, groupId, deviceId, signPub, ephPub, nonce, name } = h;
  return { v, groupId, deviceId, signPub, ephPub, nonce, name };
}

function verifyTranscript(
  role: 'initiator' | 'responder',
  init: HelloBody,
  resp: HelloBody,
  raw: Buffer,
  signPub: string,
): void {
  const parsed = JSON.parse(raw.toString('utf8')) as { sig?: string };
  if (!parsed.sig) throw new Error('peer did not sign the handshake');
  if (!verifyObject(signPub, transcript(role, init, resp), parsed.sig)) {
    throw new Error('peer failed to prove ownership of its identity key');
  }
}

export function assertSafeFrameSize(size: number): void {
  if (size > MAX_FRAME) throw new Error(`payload of ${size} bytes exceeds the channel frame limit`);
}
