import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { encryptChunk, decryptChunk, encryptedChunkSize } from '../crypto/content';
import type { ChunkHash } from '../types';

const runFile = promisify(execFile);
const RESERVATION_SAFETY_BYTES = 64 * 1024 * 1024;

/**
 * Local chunk storage.
 *
 * Everything the group stores on this PC lives under one folder the member
 * picked, and nowhere else. Inside it:
 *
 *   chunks/<ab>/<hash>   pinned group data, counted against the contribution
 *   cache/<ab>/<hash>    chunks fetched for reading, evicted when the cache is full
 *   staging/             partial writes and resumable downloads
 *
 * The quota is enforced before any write, so the app can never exceed what the
 * member approved. When the limit is reached a write is refused and the caller
 * is told - it is never silently absorbed by taking more disk space.
 */

export class QuotaExceededError extends Error {
  constructor(readonly needed: number, readonly free: number) {
    super(
      `This PC's storage contribution is full: ${needed} bytes needed, ${free} bytes free. ` +
        `Raise the contribution limit or let the group place this data elsewhere.`,
    );
    this.name = 'QuotaExceededError';
  }
}

export interface ChunkStoreOptions {
  root: string;
  /** Bytes the member approved for pinned group data. */
  contributionBytes: number;
  /** Bytes allowed for the read-through cache, on top of the contribution. */
  cacheBytes?: number;
  /** Physically reserve the unused contribution on the selected volume. */
  reserveContribution?: boolean;
}

export interface StoreUsage {
  contributionBytes: number;
  pinnedBytes: number;
  pinnedCount: number;
  cacheBytes: number;
  cacheLimitBytes: number;
  cacheCount: number;
  stagingBytes: number;
  freeContributionBytes: number;
  /** Physically reserved but not yet occupied by pinned group chunks. */
  reservedBytes: number;
  /** Free space reported by the operating system for the volume, if known. */
  diskFreeBytes?: number;
}

interface Entry {
  size: number;
  lastUsed: number;
}

export class ChunkStore extends EventEmitter {
  readonly root: string;
  private contributionBytes: number;
  private cacheLimitBytes: number;
  private readonly reserveContribution: boolean;
  private readonly reservationDir: string;
  private reservedBytes = 0;
  private quotaQueue: Promise<void> = Promise.resolve();

  private pinned = new Map<ChunkHash, Entry>();
  private cached = new Map<ChunkHash, Entry>();
  private pinnedBytes = 0;
  private cachedBytes = 0;
  private writeLock = new Map<ChunkHash, Promise<void>>();

  constructor(opts: ChunkStoreOptions) {
    super();
    this.root = path.resolve(opts.root);
    this.contributionBytes = Math.max(0, opts.contributionBytes);
    this.cacheLimitBytes = Math.max(0, opts.cacheBytes ?? 2 * 1024 * 1024 * 1024);
    this.reserveContribution = opts.reserveContribution ?? false;
    this.reservationDir = path.join(this.root, '.helix-reservation');
  }

  get chunksDir(): string {
    return path.join(this.root, 'chunks');
  }
  get cacheDir(): string {
    return path.join(this.root, 'cache');
  }
  get stagingDir(): string {
    return path.join(this.root, 'staging');
  }

  async open(): Promise<void> {
    await fs.mkdir(this.chunksDir, { recursive: true });
    await fs.mkdir(this.cacheDir, { recursive: true });
    await fs.mkdir(this.stagingDir, { recursive: true });
    await fs.writeFile(
      path.join(this.root, 'README.txt'),
      READ_ME,
      'utf8',
    );
    this.pinned = await scan(this.chunksDir);
    this.cached = await scan(this.cacheDir);
    this.pinnedBytes = total(this.pinned);
    this.cachedBytes = total(this.cached);
    if (this.reserveContribution) {
      await fs.mkdir(this.reservationDir, { recursive: true });
      if (process.platform === 'win32') {
        await runFile('attrib.exe', ['+h', this.reservationDir], { windowsHide: true }).catch(() => undefined);
      }
      await this.resizeReservation(Math.max(0, this.contributionBytes - this.pinnedBytes));
    }
  }

  async setContribution(bytes: number): Promise<void> {
    const next = Math.max(0, Math.round(bytes));
    await this.serialiseQuota(async () => {
      if (this.reserveContribution) {
        await this.resizeReservation(Math.max(0, next - this.pinnedBytes));
      }
      this.contributionBytes = next;
    });
  }

  /** Release this store's unused reservation after a successful volume move. */
  async releaseReservation(): Promise<void> {
    await this.serialiseQuota(async () => {
      await this.resizeReservation(0);
    });
  }

  setCacheLimit(bytes: number): void {
    this.cacheLimitBytes = Math.max(0, bytes);
  }

  has(hash: ChunkHash): boolean {
    return this.pinned.has(hash) || this.cached.has(hash);
  }

  isPinned(hash: ChunkHash): boolean {
    return this.pinned.has(hash);
  }

  pinnedHashes(): ChunkHash[] {
    return [...this.pinned.keys()];
  }

  sizeOf(hash: ChunkHash): number | undefined {
    return (this.pinned.get(hash) ?? this.cached.get(hash))?.size;
  }

  /** Room left for pinned group data. */
  freeContribution(): number {
    return Math.max(0, this.contributionBytes - this.pinnedBytes);
  }

  canAccept(plaintextSize: number): boolean {
    return encryptedChunkSize(plaintextSize) <= this.freeContribution();
  }

  async usage(): Promise<StoreUsage> {
    let stagingBytes = 0;
    try {
      stagingBytes = await dirSize(this.stagingDir);
    } catch {
      stagingBytes = 0;
    }
    let diskFreeBytes: number | undefined;
    try {
      const stat = await fs.statfs(this.root);
      diskFreeBytes = Number(stat.bavail) * Number(stat.bsize);
    } catch {
      diskFreeBytes = undefined;
    }
    return {
      contributionBytes: this.contributionBytes,
      pinnedBytes: this.pinnedBytes,
      pinnedCount: this.pinned.size,
      cacheBytes: this.cachedBytes,
      cacheLimitBytes: this.cacheLimitBytes,
      cacheCount: this.cached.size,
      stagingBytes,
      freeContributionBytes: this.freeContribution(),
      reservedBytes: this.reservedBytes,
      diskFreeBytes,
    };
  }

  /**
   * Store a chunk as pinned group data. Rejects when the member's approved
   * contribution has no room. Verifies the hash before writing so corrupt or
   * mislabelled data from a peer is never accepted.
   */
  async putPinned(hash: ChunkHash, plaintext: Buffer): Promise<void> {
    verifyHash(hash, plaintext);
    if (this.pinned.has(hash)) {
      this.touch(this.pinned, hash);
      return;
    }
    const encrypted = this.sealed(hash, plaintext);
    await this.serialiseQuota(async () => {
      if (this.pinned.has(hash)) return;
      const free = this.freeContribution();
      if (encrypted.length > free) throw new QuotaExceededError(encrypted.length, free);
      const reservationAfterWrite = Math.max(0, this.contributionBytes - this.pinnedBytes - encrypted.length);
      if (this.reserveContribution) await this.resizeReservation(reservationAfterWrite);
      try {
        await writeAtomic(this.pathFor(this.chunksDir, hash), encrypted);
      } catch (err) {
        if (this.reserveContribution) {
          await this.resizeReservation(Math.max(0, this.contributionBytes - this.pinnedBytes)).catch(() => undefined);
        }
        throw err;
      }
      this.pinned.set(hash, { size: encrypted.length, lastUsed: Date.now() });
      this.pinnedBytes += encrypted.length;
      // Promoting out of the cache avoids paying for the same bytes twice.
      const cachedEntry = this.cached.get(hash);
      if (cachedEntry) {
        this.cached.delete(hash);
        this.cachedBytes -= cachedEntry.size;
        await fs.rm(this.pathFor(this.cacheDir, hash), { force: true });
      }
    });
    this.emit('changed');
  }

  /** Store a chunk in the read-through cache, evicting least-recently-used entries. */
  async putCached(hash: ChunkHash, plaintext: Buffer): Promise<void> {
    verifyHash(hash, plaintext);
    if (this.has(hash)) {
      this.touch(this.cached, hash);
      return;
    }
    if (this.cacheLimitBytes === 0) return;
    const encrypted = this.sealed(hash, plaintext);
    await this.serialise(hash, async () => {
      await this.evictCacheFor(encrypted.length);
      if (this.has(hash)) return;
      await writeAtomic(this.pathFor(this.cacheDir, hash), encrypted);
      this.cached.set(hash, { size: encrypted.length, lastUsed: Date.now() });
      this.cachedBytes += encrypted.length;
    });
  }

  async read(hash: ChunkHash): Promise<Buffer | null> {
    const pinnedPath = this.pathFor(this.chunksDir, hash);
    const cachePath = this.pathFor(this.cacheDir, hash);
    for (const [map, file] of [
      [this.pinned, pinnedPath],
      [this.cached, cachePath],
    ] as const) {
      if (!map.has(hash)) continue;
      try {
        const raw = await fs.readFile(file);
        this.touch(map, hash);
        return decryptChunk(this.keyProvider(), hash, raw);
      } catch (err) {
        // A missing or unreadable file means our index is stale, or the data was
        // damaged. Drop the index entry so placement can repair it.
        this.forget(map, hash);
        this.emit('damaged', { hash, error: String(err) });
      }
    }
    return null;
  }

  async readEncrypted(hash: ChunkHash): Promise<Buffer | null> {
    for (const [map, dir] of [
      [this.pinned, this.chunksDir],
      [this.cached, this.cacheDir],
    ] as const) {
      if (!map.has(hash)) continue;
      try {
        const raw = await fs.readFile(this.pathFor(dir, hash));
        this.touch(map, hash);
        return raw;
      } catch {
        this.forget(map, hash);
      }
    }
    return null;
  }

  async drop(hash: ChunkHash): Promise<void> {
    await this.serialiseQuota(async () => {
      const entry = this.pinned.get(hash);
      if (entry) {
        await fs.rm(this.pathFor(this.chunksDir, hash), { force: true });
        this.pinned.delete(hash);
        this.pinnedBytes -= entry.size;
      }
      const cachedEntry = this.cached.get(hash);
      if (cachedEntry) {
        await fs.rm(this.pathFor(this.cacheDir, hash), { force: true });
        this.cached.delete(hash);
        this.cachedBytes -= cachedEntry.size;
      }
      if (this.reserveContribution && entry) {
        await this.resizeReservation(Math.max(0, this.contributionBytes - this.pinnedBytes));
      }
      if (entry || cachedEntry) this.emit('changed');
    });
  }

  /** Remove pinned chunks the group no longer references. */
  async collectGarbage(
    referenced: Set<ChunkHash>,
  ): Promise<{ removed: number; freed: number; hashes: ChunkHash[] }> {
    return this.serialiseQuota(async () => {
      let removed = 0;
      let freed = 0;
      const hashes: ChunkHash[] = [];
      for (const [hash, entry] of [...this.pinned]) {
        if (referenced.has(hash)) continue;
        await fs.rm(this.pathFor(this.chunksDir, hash), { force: true });
        this.pinned.delete(hash);
        this.pinnedBytes -= entry.size;
        removed += 1;
        freed += entry.size;
        hashes.push(hash);
      }
      if (this.reserveContribution && removed) {
        await this.resizeReservation(Math.max(0, this.contributionBytes - this.pinnedBytes));
      }
      if (removed) this.emit('changed');
      return { removed, freed, hashes };
    });
  }

  /** Clear everything this PC holds for the group. Used when leaving a group. */
  async purgeAll(): Promise<void> {
    await fs.rm(this.chunksDir, { recursive: true, force: true });
    await fs.rm(this.cacheDir, { recursive: true, force: true });
    await fs.rm(this.stagingDir, { recursive: true, force: true });
    await fs.rm(this.reservationDir, { recursive: true, force: true });
    this.pinned.clear();
    this.cached.clear();
    this.pinnedBytes = 0;
    this.cachedBytes = 0;
    this.reservedBytes = 0;
    await fs.mkdir(this.chunksDir, { recursive: true });
    await fs.mkdir(this.cacheDir, { recursive: true });
    await fs.mkdir(this.stagingDir, { recursive: true });
    await fs.writeFile(path.join(this.root, 'README.txt'), READ_ME, 'utf8');
    this.emit('changed');
  }

  stagingPath(name: string): string {
    return path.join(this.stagingDir, name.replace(/[^A-Za-z0-9._-]/g, '_'));
  }

  async clearStaging(olderThanMs = 7 * 24 * 60 * 60 * 1000): Promise<void> {
    const cutoff = Date.now() - olderThanMs;
    let names: string[] = [];
    try {
      names = await fs.readdir(this.stagingDir);
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(this.stagingDir, name);
      try {
        const stat = await fs.stat(file);
        if (stat.mtimeMs < cutoff) await fs.rm(file, { force: true, recursive: true });
      } catch {
        /* a concurrent transfer may have removed it already */
      }
    }
  }

  // The content key is injected by the node so the store never persists it.
  private keyProvider: () => string = () => {
    throw new Error('chunk store has no content key yet');
  };

  useContentKey(provider: () => string): void {
    this.keyProvider = provider;
  }

  private sealed(hash: ChunkHash, plaintext: Buffer): Buffer {
    return encryptChunk(this.keyProvider(), hash, plaintext);
  }

  private pathFor(dir: string, hash: ChunkHash): string {
    return path.join(dir, hash.slice(0, 2), hash);
  }

  private touch(map: Map<ChunkHash, Entry>, hash: ChunkHash): void {
    const entry = map.get(hash);
    if (entry) entry.lastUsed = Date.now();
  }

  private forget(map: Map<ChunkHash, Entry>, hash: ChunkHash): void {
    const entry = map.get(hash);
    if (!entry) return;
    map.delete(hash);
    if (map === this.pinned) this.pinnedBytes -= entry.size;
    else this.cachedBytes -= entry.size;
  }

  private async evictCacheFor(bytes: number): Promise<void> {
    if (this.cachedBytes + bytes <= this.cacheLimitBytes) return;
    const candidates = [...this.cached.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [hash, entry] of candidates) {
      if (this.cachedBytes + bytes <= this.cacheLimitBytes) break;
      await fs.rm(this.pathFor(this.cacheDir, hash), { force: true });
      this.cached.delete(hash);
      this.cachedBytes -= entry.size;
    }
  }

  private serialise(hash: ChunkHash, work: () => Promise<void>): Promise<void> {
    const previous = this.writeLock.get(hash) ?? Promise.resolve();
    const next = previous.then(work, work).finally(() => {
      if (this.writeLock.get(hash) === next) this.writeLock.delete(hash);
    });
    this.writeLock.set(hash, next);
    return next;
  }

  private async serialiseQuota<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.quotaQueue;
    let release!: () => void;
    this.quotaQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  private async resizeReservation(target: number): Promise<void> {
    if (!this.reserveContribution) return;
    const safeTarget = Math.max(0, Math.floor(target));
    await fs.mkdir(this.reservationDir, { recursive: true });
    const files = (await fs.readdir(this.reservationDir))
      .filter((name) => /^reserve-[a-f0-9-]+\.bin$/i.test(name))
      .sort();
    const entries: Array<{ file: string; size: number }> = [];
    for (const name of files) {
      try {
        const file = path.join(this.reservationDir, name);
        const stat = await fs.stat(file);
        if (stat.isFile()) entries.push({ file, size: stat.size });
      } catch { /* a concurrent cleanup removed it */ }
    }
    let current = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (safeTarget > current) {
      const needed = safeTarget - current;
      const free = await this.volumeFreeBytes();
      if (free === undefined) throw new Error('Helix cannot read free space on the selected storage volume.');
      if (free < needed + RESERVATION_SAFETY_BYTES) {
        throw new Error(`Cannot reserve ${bytesLabel(needed)}: only ${bytesLabel(free)} is free on the selected storage volume.`);
      }
      const temp = path.join(this.reservationDir, `reserve-${randomBytes(8).toString('hex')}.tmp`);
      const final = temp.replace(/\.tmp$/, '.bin');
      try {
        await allocateFile(temp, needed);
        await fs.rename(temp, final);
      } catch (err) {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        throw err;
      }
      current += needed;
    } else if (safeTarget < current) {
      let excess = current - safeTarget;
      for (const entry of entries.slice().reverse()) {
        if (excess <= 0) break;
        if (excess >= entry.size) {
          await fs.rm(entry.file, { force: true });
          excess -= entry.size;
          current -= entry.size;
        } else {
          await fs.truncate(entry.file, entry.size - excess);
          current -= excess;
          excess = 0;
        }
      }
      if (excess > 0) throw new Error('Could not release the requested storage reservation.');
    }
    this.reservedBytes = current;
  }

  private async volumeFreeBytes(): Promise<number | undefined> {
    try {
      const stat = await fs.statfs(this.root);
      return Number(stat.bavail) * Number(stat.bsize);
    } catch {
      return undefined;
    }
  }
}

async function allocateFile(file: string, size: number): Promise<void> {
  if (process.platform === 'win32') {
    try {
      await runFile('fsutil.exe', ['file', 'createnew', file, String(size)], {
        windowsHide: true,
        timeout: 10 * 60_000,
      });
      return;
    } catch {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }
  const handle = await fs.open(file, 'wx');
  const block = Buffer.alloc(8 * 1024 * 1024);
  let offset = 0;
  try {
    while (offset < size) {
      const length = Math.min(block.length, size - offset);
      let written = 0;
      while (written < length) {
        const result = await handle.write(block, written, length - written, offset + written);
        if (result.bytesWritten === 0) throw new Error('Could not allocate the selected storage volume.');
        written += result.bytesWritten;
      }
      offset += length;
    }
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await fs.rm(file, { force: true }).catch(() => undefined);
    throw err;
  }
  await handle.close();
}

function bytesLabel(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(2)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`;
}

function verifyHash(hash: ChunkHash, plaintext: Buffer): void {
  const actual = createHash('sha256').update(plaintext).digest('hex');
  if (actual !== hash) {
    throw new Error(`chunk content does not match its hash (expected ${hash}, got ${actual})`);
  }
}

async function writeAtomic(file: string, data: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temp, data);
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function scan(dir: string): Promise<Map<ChunkHash, Entry>> {
  const out = new Map<ChunkHash, Entry>();
  let shards: string[] = [];
  try {
    shards = await fs.readdir(dir);
  } catch {
    return out;
  }
  for (const shard of shards) {
    let names: string[] = [];
    try {
      names = await fs.readdir(path.join(dir, shard));
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.endsWith('.tmp')) {
        await fs.rm(path.join(dir, shard, name), { force: true });
        continue;
      }
      if (!/^[0-9a-f]{64}$/.test(name)) continue;
      try {
        const stat = await fs.stat(path.join(dir, shard, name));
        out.set(name, { size: stat.size, lastUsed: stat.mtimeMs });
      } catch {
        continue;
      }
    }
  }
  return out;
}

async function dirSize(dir: string): Promise<number> {
  let bytes = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += await dirSize(full);
    else {
      try {
        bytes += (await fs.stat(full)).size;
      } catch {
        /* ignore */
      }
    }
  }
  return bytes;
}

function total(map: Map<ChunkHash, Entry>): number {
  let sum = 0;
  for (const entry of map.values()) sum += entry.size;
  return sum;
}

const READ_ME = `Helix Drive storage folder
==========================

This folder holds the share of the group's files that this PC contributes.

  chunks/   group data this PC has agreed to keep (counts against your limit)
  .helix-reservation/ unused contribution space physically reserved on this volume
  cache/    copies of files you recently read (separate cache limit)
  staging/  partial uploads and downloads that can be resumed

File names are content hashes and the contents are encrypted, so these files
are not directly openable. Delete this folder only while the app is closed, and
expect the group to need to re-replicate whatever was stored here.

Nothing outside this folder is shared with the group.
`;
