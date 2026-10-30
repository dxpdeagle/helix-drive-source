import * as fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { CHUNK_WINDOW } from '../net/protocol';
import type { PeerSession } from '../net/peer';
import type { ChunkStore } from '../storage/chunkstore';
import { decryptChunk, encryptChunk } from '../crypto/content';
import type { ChunkHash, DeviceId, TransferProgress } from '../types';

/**
 * Chunk transfers.
 *
 * Bytes move in 512 KB windows inside a 4 MiB chunk, and every partially
 * received chunk is kept in the storage folder's staging area. That gives two
 * useful properties:
 *
 *  - An interrupted transfer resumes from the last completed window, including
 *    after the app or Windows restarts. A 4 GB file does not start over.
 *  - Nothing is ever held entirely in memory: at most one window per transfer.
 *
 * Chunks travel in their encrypted form, exactly as a host stores them, so a
 * host never needs to decrypt data in order to serve it.
 */

export interface TransferManagerOptions {
  store: ChunkStore;
  contentKey: () => string;
  maxParallel?: number;
}

export class TransferManager extends EventEmitter {
  private active = new Map<string, TransferProgress>();
  private inflight = new Map<ChunkHash, Promise<Buffer>>();
  private slots: number;
  private queue: Array<() => void> = [];

  constructor(private readonly opts: TransferManagerOptions) {
    super();
    this.slots = opts.maxParallel ?? 4;
  }

  list(): TransferProgress[] {
    return [...this.active.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  setParallelism(n: number): void {
    const delta = Math.max(1, n) - (this.opts.maxParallel ?? 4);
    this.opts.maxParallel = Math.max(1, n);
    this.slots = Math.max(1, this.slots + delta);
    this.pump();
  }

  /**
   * Fetch one chunk from the first peer that has it. Concurrent requests for
   * the same chunk share a single transfer.
   */
  fetchChunk(
    hash: ChunkHash,
    peers: PeerSession[],
    context: { path: string; nodeId?: string } = { path: hash },
  ): Promise<Buffer> {
    const existing = this.inflight.get(hash);
    if (existing) return existing;
    const work = this.withSlot(() => this.fetchFrom(hash, peers, context)).finally(() => {
      this.inflight.delete(hash);
    });
    this.inflight.set(hash, work);
    return work;
  }

  private async fetchFrom(
    hash: ChunkHash,
    peers: PeerSession[],
    context: { path: string; nodeId?: string },
  ): Promise<Buffer> {
    const cached = await this.opts.store.read(hash);
    if (cached) return cached;

    const partPath = this.opts.store.stagingPath(`dl-${hash}.part`);
    let have = await fileSize(partPath);

    const ordered = [...peers].sort((a, b) => (a.rttMs ?? 9999) - (b.rttMs ?? 9999));
    const errors: string[] = [];

    for (const peer of ordered) {
      if (!peer.isOpen) continue;
      const progress = this.begin({
        kind: 'download',
        path: context.path,
        nodeId: context.nodeId,
        bytesTotal: 0,
        bytesResumed: have,
        peerId: peer.deviceId,
      });
      try {
        let total = 0;
        for (;;) {
          const response = await peer.request(
            { m: 'chunk.get', hash, offset: have, length: CHUNK_WINDOW },
            { timeoutMs: 60_000 },
          );
          const body = response.body as { m: string; total?: number; eof?: boolean; reason?: string };
          if (body.m === 'chunk.missing') throw new Error(`${peer.info.displayName} no longer has this piece`);
          if (body.m === 'error') throw new Error(body.reason ?? 'peer reported an error');
          if (body.m !== 'chunk.data' || !response.blob) throw new Error('unexpected reply to a chunk request');

          total = body.total ?? total;
          progress.bytesTotal = total;
          if (response.blob.length > 0) {
            await appendAt(partPath, response.blob, have);
            have += response.blob.length;
          }
          this.update(progress, have);
          if (body.eof || have >= total) break;
        }

        const encrypted = await fs.readFile(partPath);
        const plaintext = decryptChunk(this.opts.contentKey(), hash, encrypted);
        const actual = createHash('sha256').update(plaintext).digest('hex');
        if (actual !== hash) throw new Error('received data did not match its hash');

        if (this.opts.store.canAccept(plaintext.length)) await this.opts.store.putPinned(hash, plaintext);
        else await this.opts.store.putCached(hash, plaintext);
        await fs.rm(partPath, { force: true });
        this.finish(progress);
        return plaintext;
      } catch (err) {
        errors.push(`${peer.info.displayName}: ${err instanceof Error ? err.message : String(err)}`);
        this.fail(progress, String(err));
        // A corrupt partial is worthless; start clean with the next peer.
        if (String(err).includes('did not match') || String(err).includes('Unsupported state')) {
          await fs.rm(partPath, { force: true });
          have = 0;
        }
      }
    }

    throw new Error(
      peers.length === 0
        ? 'No member who stores this piece is online right now.'
        : `Could not download a piece of this file. ${errors.join('; ')}`,
    );
  }

  /**
   * Replicate a chunk to one peer. Returns true when the peer confirms it is
   * stored, false when the peer legitimately declined (for example its approved
   * contribution is full).
   */
  async pushChunk(
    hash: ChunkHash,
    plaintext: Buffer,
    peer: PeerSession,
    context: { path: string; nodeId?: string } = { path: hash },
  ): Promise<boolean> {
    const encrypted = encryptChunk(this.opts.contentKey(), hash, plaintext);
    const offer = await peer.request({ m: 'chunk.offer', hash, size: encrypted.length });
    const body = offer.body as { m: string; from?: number; reason?: string };
    if (body.m === 'chunk.stored') return true;
    if (body.m === 'chunk.refuse') {
      this.emit('declined', { hash, peerId: peer.deviceId, reason: body.reason });
      return false;
    }
    if (body.m !== 'chunk.accept') throw new Error(`unexpected reply "${body.m}" to a chunk offer`);

    let offset = Math.min(Math.max(0, body.from ?? 0), encrypted.length);
    const progress = this.begin({
      kind: 'upload',
      path: context.path,
      nodeId: context.nodeId,
      bytesTotal: encrypted.length,
      bytesResumed: offset,
      peerId: peer.deviceId,
    });

    try {
      for (;;) {
        const window = encrypted.subarray(offset, Math.min(offset + CHUNK_WINDOW, encrypted.length));
        const eof = offset + window.length >= encrypted.length;
        const reply = await peer.request(
          { m: 'chunk.put', hash, offset, total: encrypted.length, eof },
          { blob: window, timeoutMs: 120_000 },
        );
        offset += window.length;
        this.update(progress, offset);
        const replyBody = reply.body as { m: string; reason?: string };
        if (replyBody.m === 'chunk.error') throw new Error(replyBody.reason ?? 'peer rejected the data');
        if (replyBody.m === 'chunk.refuse') {
          this.cancel(progress);
          this.emit('declined', { hash, peerId: peer.deviceId, reason: replyBody.reason });
          return false;
        }
        if (replyBody.m === 'chunk.stored') break;
        await peer.waitForDrain();
        if (eof) break;
      }
      this.finish(progress);
      return true;
    } catch (err) {
      this.fail(progress, String(err));
      throw err;
    }
  }

  // --- progress bookkeeping -------------------------------------------

  private begin(init: {
    kind: 'upload' | 'download';
    path: string;
    nodeId?: string;
    bytesTotal: number;
    bytesResumed: number;
    peerId?: DeviceId;
  }): TransferProgress {
    const progress: TransferProgress = {
      id: randomBytes(6).toString('hex'),
      kind: init.kind,
      path: init.path,
      nodeId: init.nodeId,
      bytesDone: init.bytesResumed,
      bytesTotal: init.bytesTotal,
      bytesResumed: init.bytesResumed,
      peerId: init.peerId,
      state: 'active',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.active.set(progress.id, progress);
    this.emit('progress', progress);
    return progress;
  }

  private update(progress: TransferProgress, bytesDone: number): void {
    progress.bytesDone = bytesDone;
    progress.updatedAt = Date.now();
    this.emit('progress', progress);
  }

  private finish(progress: TransferProgress): void {
    progress.state = 'done';
    progress.bytesDone = progress.bytesTotal || progress.bytesDone;
    progress.updatedAt = Date.now();
    this.emit('progress', progress);
    setTimeout(() => this.active.delete(progress.id), 15_000);
  }

  private fail(progress: TransferProgress, error: string): void {
    progress.state = 'failed';
    progress.error = error;
    progress.updatedAt = Date.now();
    this.emit('progress', progress);
    setTimeout(() => this.active.delete(progress.id), 60_000);
  }

  private cancel(progress: TransferProgress): void {
    this.active.delete(progress.id);
    this.emit('progress', { ...progress, state: 'done' });
  }

  private withSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.slots > 0) {
      this.slots -= 1;
      return work().finally(() => {
        this.slots += 1;
        this.pump();
      });
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push(() => {
        this.slots -= 1;
        work()
          .then(resolve, reject)
          .finally(() => {
            this.slots += 1;
            this.pump();
          });
      });
    });
  }

  private pump(): void {
    while (this.slots > 0 && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next();
    }
  }
}

async function fileSize(file: string): Promise<number> {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return 0;
  }
}

/** Write at an exact offset so an interrupted window cannot corrupt the part file. */
export async function appendAt(file: string, data: Buffer, offset: number): Promise<void> {
  const handle = await fs.open(file, offset === 0 ? 'w' : 'r+').catch(async (err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fs.open(file, 'w');
    throw err;
  });
  try {
    await handle.write(data, 0, data.length, offset);
    await handle.truncate(offset + data.length);
  } finally {
    await handle.close();
  }
}
