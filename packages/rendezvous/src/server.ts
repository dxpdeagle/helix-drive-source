import * as net from 'node:net';
import * as http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { Duplex } from 'node:stream';
import { deviceIdFromPublicKey, verifyObject, type DeviceId, takeFrame, writeFrame } from '@helix/core';

type Registration = {
  op: 'register'; groupHash: string; deviceId: DeviceId; signingPublicKey: string;
  displayName: string; addresses: string[]; ts: number; sig: string;
};
type Member = Registration & { socket: Duplex };
type Pending = { from: DeviceId; to: DeviceId; groupHash: string; expires: number; opener?: Duplex };

const host = process.env.HELIX_RENDEZVOUS_HOST ?? '0.0.0.0';
const port = Number(process.env.HELIX_RENDEZVOUS_PORT ?? 49495);
const groups = new Map<string, Map<DeviceId, Member>>();
const sessions = new Map<string, Pending>();

function attachSocket(socket: Duplex, setTimeoutFn?: (ms: number) => void): void {
  setTimeoutFn?.(30_000);
  let buffer: Buffer = Buffer.alloc(0);
  let member: Member | undefined;
  let relayMode = false;

  socket.on('error', () => undefined);
  socket.on('close', () => {
    if (!member) return;
    const group = groups.get(member.groupHash);
    if (group?.get(member.deviceId)?.socket === socket) {
      group.delete(member.deviceId);
      if (group.size === 0) groups.delete(member.groupHash);
      broadcast(member.groupHash);
    }
  });
  socket.on('data', (chunk: Buffer) => {
    if (relayMode) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > 2 * 1024 * 1024) return socket.destroy();
    try {
      for (;;) {
        const frame = takeFrame(buffer);
        if (!frame) break;
        buffer = frame.rest;
        const msg = frame.message as Record<string, unknown>;
        if (!member) {
          if (msg.op === 'open' || msg.op === 'accept') {
            relayMode = true;
            setTimeoutFn?.(0);
            attachRelay(socket, msg);
            return;
          }
          member = register(socket, msg);
          if (!member) return;
          setTimeoutFn?.(0);
        } else if (msg.op === 'connect') {
          introduce(member, msg);
        } else if (msg.op === 'ping') {
          writeFrame(socket, { op: 'pong' });
        } else {
          reject(socket, 'unsupported control message');
          return;
        }
      }
    } catch {
      reject(socket, 'invalid protocol frame');
    }
  });
}

const websocketMode = process.env.HELIX_RENDEZVOUS_MODE === 'websocket';
const server = websocketMode
  ? createWebSocketServer()
  : net.createServer({ noDelay: true }, (socket) => attachSocket(socket, (ms) => socket.setTimeout(ms)));

if (!websocketMode) {
  const tcpServer = server as net.Server;
  tcpServer.listen(port, host, () => console.log(`Helix rendezvous listening on ${host}:${port}`));
  tcpServer.on('error', (error) => { console.error('[rendezvous]', error); process.exitCode = 1; });
}

function createWebSocketServer(): http.Server {
  const httpServer = http.createServer((request, response) => {
    if (request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    response.writeHead(404).end('not found');
  });
  const wsServer = new WebSocketServer({ server: httpServer, path: '/relay', maxPayload: 20 * 1024 * 1024, perMessageDeflate: false });
  wsServer.on('connection', (ws) => attachSocket(new WebSocketDuplex(ws)));
  httpServer.listen(Number(process.env.PORT ?? port), '0.0.0.0', () => {
    console.log(`Helix WebSocket rendezvous listening on port ${process.env.PORT ?? port}`);
  });
  httpServer.on('error', (error) => { console.error('[rendezvous]', error); process.exitCode = 1; });
  return httpServer;
}

class WebSocketDuplex extends Duplex {
  constructor(private readonly ws: WebSocket) {
    super({ allowHalfOpen: false });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return this.destroy(new Error('text WebSocket frames are not supported'));
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      this.push(chunk);
    });
    ws.on('close', () => this.push(null));
    ws.on('error', (error) => this.destroy(error));
  }

  override _read(): void {
    // ws buffers complete messages until the downstream stream reads them.
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.ws.readyState !== WebSocket.OPEN) return callback(new Error('WebSocket is closed'));
    this.ws.send(chunk, { binary: true }, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.ws.close();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.ws.readyState !== WebSocket.CLOSED) this.ws.terminate();
    callback(error);
  }
}

function register(socket: Duplex, raw: Record<string, unknown>): Member | undefined {
  const { sig, ...payload } = raw as Registration;
  const p = payload as Registration;
  if (p.op !== 'register' || typeof sig !== 'string' || typeof p.groupHash !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(p.groupHash) || typeof p.signingPublicKey !== 'string' ||
      typeof p.deviceId !== 'string' || deviceIdFromPublicKey(p.signingPublicKey) !== p.deviceId ||
      !Number.isFinite(p.ts) || Math.abs(Date.now() - p.ts) > 120_000 ||
      !Array.isArray(p.addresses) || p.addresses.length > 64 ||
      !verifyObject(p.signingPublicKey, payload, sig)) {
    reject(socket, 'registration signature or fields are invalid');
    return;
  }
  p.displayName = String(p.displayName ?? '').slice(0, 100);
  p.addresses = p.addresses.filter((x): x is string => typeof x === 'string').slice(0, 64);
  const group = groups.get(p.groupHash) ?? new Map<DeviceId, Member>();
  groups.set(p.groupHash, group);
  const old = group.get(p.deviceId);
  if (old && old.socket !== socket) old.socket.destroy();
  const current = { ...p, sig, socket };
  group.set(p.deviceId, current);
  // The HTTP WebSocket hosting path has no socket idle timeout. The optional
  // native TCP path applies its own idle timeout in attachSocket.
  writeFrame(socket, { op: 'registered', peers: peerList(group, p.deviceId) });
  broadcast(p.groupHash);
  return current;
}

function introduce(member: Member, raw: Record<string, unknown>): void {
  const target = raw.target as DeviceId;
  const session = raw.session;
  const group = groups.get(member.groupHash);
  const peer = group?.get(target);
  if (typeof session !== 'string' || !/^[a-f0-9]{32}$/i.test(session) || !peer || target === member.deviceId) {
    writeFrame(member.socket, { op: 'error', reason: 'target is not online in this group' });
    return;
  }
  sessions.set(session, { from: member.deviceId, to: target, groupHash: member.groupHash, expires: Date.now() + 30_000 });
  writeFrame(member.socket, { op: 'connecting', session });
  writeFrame(peer.socket, { op: 'incoming', from: member.deviceId, session });
  const timer = setTimeout(() => {
    const pending = sessions.get(session);
    if (!pending) return;
    sessions.delete(session);
    pending.opener?.destroy();
  }, 30_000);
  timer.unref();
}

function attachRelay(socket: Duplex, msg: Record<string, unknown>): void {
  const session = msg.session;
  const deviceId = msg.deviceId as DeviceId;
  const pending = typeof session === 'string' ? sessions.get(session) : undefined;
  if (!pending || pending.expires < Date.now()) return reject(socket, 'relay session expired');
  const expected = msg.op === 'open' ? pending.from : pending.to;
  if (deviceId !== expected) return reject(socket, 'relay session is for another device');
  if (msg.op === 'open') {
    if (pending.opener) return reject(socket, 'relay opener already connected');
    pending.opener = socket;
    return;
  }
  const opener = pending.opener;
  if (!opener) return reject(socket, 'relay opener has not connected yet');
  sessions.delete(session as string);
  writeFrame(opener, { op: 'paired' });
  writeFrame(socket, { op: 'paired' });
  opener.pipe(socket);
  socket.pipe(opener);
}

function peerList(group: Map<DeviceId, Member>, omit?: DeviceId) {
  return [...group.values()].filter((x) => x.deviceId !== omit).map(({ deviceId, displayName, signingPublicKey, addresses }) => ({ deviceId, displayName, signingPublicKey, addresses }));
}
function broadcast(groupHash: string): void {
  const group = groups.get(groupHash);
  if (!group) return;
  for (const member of group.values()) writeFrame(member.socket, { op: 'peers', peers: peerList(group, member.deviceId) });
}
function reject(socket: Duplex, reason: string): void {
  if (!socket.destroyed) {
    try { writeFrame(socket, { op: 'error', reason }); } catch { /* socket is closing */ }
    socket.end();
  }
}

const cleanup = setInterval(() => {
  for (const [id, item] of sessions) if (item.expires < Date.now()) {
    item.opener?.destroy();
    sessions.delete(id);
  }
}, 10_000);
cleanup.unref();

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  server.close(() => process.exit(0));
  for (const group of groups.values()) for (const member of group.values()) member.socket.destroy();
  for (const session of sessions.values()) session.opener?.destroy();
  process.exit(0);
});
