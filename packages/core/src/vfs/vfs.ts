import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import {
  CHUNK_SIZE,
  Availability,
  Capability,
  DeviceId,
  FileVersion,
  NodeId,
  TreeNode,
} from '../types';
import { newNodeId, newVersionId } from '../ids';
import {
  GroupState,
  ROOT_ID,
  currentVersion,
  isTrashed,
  liveChildren,
  pathOf,
  resolvePath,
} from '../oplog/state';
import type { Operation, OpPayload } from '../oplog/ops';
import type { ChunkStore } from '../storage/chunkstore';
import type { TransferManager } from '../transfers/manager';
import type { PeerSession } from '../net/peer';

/**
 * The shared file system.
 *
 * This is the single place that turns "a signed operation log plus chunks
 * scattered over friends' PCs" into ordinary file operations. The WebDAV
 * server and the app UI both go through here, so permissions, conflict
 * handling and availability behave identically however a member reaches a file.
 */

export interface DriveBackend {
  state(): GroupState;
  selfId(): DeviceId;
  can(capability: Capability): boolean;
  onlineIds(): Set<DeviceId>;
  readonly store: ChunkStore;
  readonly transfers: TransferManager;
  /** Connected peers that report holding `hash`, best first. */
  peersWithChunk(hash: string): PeerSession[];
  /** Connected peers with room to accept new data. */
  peersWithRoom(size: number): PeerSession[];
  append(payload: OpPayload): Promise<Operation>;
  contentKey(): string;
  scheduleReplication(hashes: string[]): void;
}

export class PermissionError extends Error {
  readonly code = 'EACCES';
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}

export class NotFoundError extends Error {
  readonly code = 'ENOENT';
  constructor(path: string) {
    super(`"${path}" does not exist in the shared drive.`);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  readonly code = 'EEXIST';
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class LockedError extends Error {
  readonly code = 'ELOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'LockedError';
  }
}

export class OutOfSpaceError extends Error {
  readonly code = 'ENOSPC';
  constructor(message: string) {
    super(message);
    this.name = 'OutOfSpaceError';
  }
}

export interface DriveEntry {
  nodeId: NodeId;
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size: number;
  createdAt: number;
  modifiedAt: number;
  createdBy: DeviceId;
  createdByName: string;
  modifiedBy: DeviceId;
  modifiedByName: string;
  availability: Availability;
  /** Number of member PCs holding a complete copy of every piece. */
  copies: number;
  hasConflict: boolean;
  lockedBy?: string;
  versionCount: number;
  childCount?: number;
  deletedAt?: number;
  deletedByName?: string;
}

const WINDOWS_FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export class Vfs extends EventEmitter {
  constructor(private readonly backend: DriveBackend) {
    super();
  }

  // --- reading ---------------------------------------------------------

  stat(path: string): DriveEntry {
    const node = this.resolve(path);
    return this.describe(node);
  }

  exists(path: string): boolean {
    try {
      this.resolve(path);
      return true;
    } catch {
      return false;
    }
  }

  list(path: string): DriveEntry[] {
    this.requireCapability('read');
    const node = this.resolve(path);
    if (node.kind !== 'dir') throw new ConflictError(`"${path}" is a file, not a folder.`);
    return liveChildren(this.backend.state(), node.id).map((child) => this.describe(child));
  }

  describe(node: TreeNode): DriveEntry {
    const state = this.backend.state();
    const version = currentVersion(state, node);
    const online = this.backend.onlineIds();
    const lock = state.locks.get(node.id);
    const members = state.members;

    return {
      nodeId: node.id,
      name: node.name,
      path: pathOf(state, node.id),
      kind: node.kind,
      size: version?.size ?? 0,
      createdAt: node.createdAt,
      modifiedAt: version?.clientMtime ?? node.modifiedAt,
      createdBy: node.createdBy,
      createdByName: members.get(node.createdBy)?.displayName ?? 'unknown',
      modifiedBy: node.modifiedBy,
      modifiedByName: members.get(node.modifiedBy)?.displayName ?? 'unknown',
      availability: this.availabilityOf(version),
      copies: this.copiesOf(version),
      hasConflict: (node.conflictVersionIds?.length ?? 0) > 0,
      lockedBy: lock && lock.expiresAt > Date.now() ? lock.ownerName : undefined,
      versionCount: (state.versionsOfNode.get(node.id) ?? []).length,
      childCount: node.kind === 'dir' ? liveChildren(state, node.id).length : undefined,
      deletedAt: node.deletedAt,
      deletedByName: node.deletedBy ? members.get(node.deletedBy)?.displayName : undefined,
    };
  }

  private availabilityOf(version: FileVersion | undefined): Availability {
    if (!version || version.chunks.length === 0) return 'available';
    const state = this.backend.state();
    const online = this.backend.onlineIds();
    const self = this.backend.selfId();
    let allLocal = true;
    let anyUnreachable = false;
    let replicatedSomewhere = false;

    for (const hash of version.chunks) {
      const local = this.backend.store.has(hash);
      if (!local) allLocal = false;
      const holders = (state.placement.get(hash)?.holders ?? []).filter(
        (h) => !state.members.get(h)?.removedAt,
      );
      if (holders.some((h) => h !== self)) replicatedSomewhere = true;
      const reachable = local || holders.some((h) => online.has(h));
      if (!reachable) anyUnreachable = true;
    }

    if (anyUnreachable) return 'unavailable';
    if (allLocal && !replicatedSomewhere) return 'pending';
    if (allLocal) return 'local';
    return 'available';
  }

  private copiesOf(version: FileVersion | undefined): number {
    if (!version || version.chunks.length === 0) return 0;
    const state = this.backend.state();
    let min = Infinity;
    for (const hash of version.chunks) {
      const holders = (state.placement.get(hash)?.holders ?? []).filter(
        (h) => !state.members.get(h)?.removedAt,
      );
      min = Math.min(min, holders.length);
    }
    return Number.isFinite(min) ? min : 0;
  }

  /**
   * Stream a byte range of a file. Chunks are pulled on demand, so opening a
   * 10 GB file in a video player does not download 10 GB first and never holds
   * more than one chunk in memory.
   */
  createReadStream(path: string, range?: { start?: number; end?: number }): Readable {
    this.requireCapability('read');
    const node = this.resolve(path);
    if (node.kind !== 'file') throw new ConflictError(`"${path}" is a folder.`);
    const state = this.backend.state();
    const version = currentVersion(state, node);
    if (!version) return Readable.from([]);

    const start = Math.max(0, range?.start ?? 0);
    const end = Math.min(version.size - 1, range?.end ?? version.size - 1);
    if (start > end) return Readable.from([]);

    const backend = this.backend;
    const displayPath = pathOf(state, node.id);
    let cursor = start;
    let closed = false;

    return new Readable({
      highWaterMark: CHUNK_SIZE,
      async read() {
        if (closed || cursor > end) {
          this.push(null);
          return;
        }
        try {
          const index = Math.floor(cursor / CHUNK_SIZE);
          const hash = version.chunks[index];
          if (!hash) {
            this.push(null);
            return;
          }
          let data = await backend.store.read(hash);
          if (!data) {
            const holders = backend.peersWithChunk(hash);
            data = await backend.transfers.fetchChunk(hash, holders, {
              path: displayPath,
              nodeId: node.id,
            });
          }
          const chunkStart = index * CHUNK_SIZE;
          const from = cursor - chunkStart;
          const to = Math.min(data.length, end - chunkStart + 1);
          if (to <= from) {
            this.push(null);
            return;
          }
          cursor = chunkStart + to;
          this.push(data.subarray(from, to));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      },
      destroy(err, cb) {
        closed = true;
        cb(err);
      },
    });
  }

  async readFile(path: string): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.createReadStream(path)) parts.push(part as Buffer);
    return Buffer.concat(parts);
  }

  // --- writing ---------------------------------------------------------

  async mkdir(path: string): Promise<DriveEntry> {
    this.requireCapability('write');
    const { parent, name } = this.splitTarget(path);
    this.validateName(name);
    const existing = this.childNamed(parent.id, name);
    if (existing) {
      if (existing.kind === 'dir') return this.describe(existing);
      throw new ConflictError(`A file called "${name}" already exists here.`);
    }
    const nodeId = newNodeId();
    await this.backend.append({ t: 'node.create', nodeId, parentId: parent.id, name, kind: 'dir' });
    this.emit('changed', path);
    return this.describe(this.backend.state().nodes.get(nodeId)!);
  }

  /**
   * Open a file for writing. The returned writer hashes and stores data as it
   * arrives, so a large save never buffers the whole file. The new version only
   * becomes visible to the group when `commit()` succeeds, which means a crash
   * mid-save leaves the previous version intact.
   */
  async createWriter(
    path: string,
    opts: { expectedSize?: number; clientMtime?: number } = {},
  ): Promise<FileWriter> {
    this.requireCapability('write');
    const { parent, name } = this.splitTarget(path);
    this.validateName(name);

    const state = this.backend.state();
    const node = this.childNamed(parent.id, name);
    if (node && node.kind === 'dir') throw new ConflictError(`"${name}" is a folder.`);

    if (node) {
      const lock = state.locks.get(node.id);
      if (lock && lock.expiresAt > Date.now() && lock.owner !== this.backend.selfId()) {
        throw new LockedError(`${lock.ownerName} has this file locked for editing.`);
      }
    }

    // A new file is created only when the save completes. Creating it here
    // would leave an empty ghost file behind whenever the client aborts or the
    // connection drops mid-upload.
    const pending = node ? null : { nodeId: newNodeId(), parentId: parent.id, name };

    return new FileWriter(this.backend, node?.id ?? pending!.nodeId, path, {
      parents: node?.currentVersionId ? [node.currentVersionId] : [],
      clientMtime: opts.clientMtime,
      expectedSize: opts.expectedSize,
      onCommitted: () => this.emit('changed', path),
      ensureNode: pending
        ? async () => {
            // A concurrent save may have created the name while this upload was
            // streaming; adopt that node instead of leaving two files behind.
            const raced = this.childNamed(pending.parentId, pending.name);
            if (raced) {
              if (raced.kind === 'dir') throw new ConflictError(`"${pending.name}" is a folder.`);
              return { nodeId: raced.id, parents: raced.currentVersionId ? [raced.currentVersionId] : [] };
            }
            await this.backend.append({
              t: 'node.create',
              nodeId: pending.nodeId,
              parentId: pending.parentId,
              name: pending.name,
              kind: 'file',
            });
            return { nodeId: pending.nodeId, parents: [] };
          }
        : undefined,
    });
  }

  async writeFile(path: string, data: Buffer, clientMtime?: number): Promise<DriveEntry> {
    const writer = await this.createWriter(path, { expectedSize: data.length, clientMtime });
    await writer.write(data);
    await writer.commit();
    return this.stat(path);
  }

  async rename(fromPath: string, toPath: string, overwrite = true): Promise<DriveEntry> {
    this.requireCapability('write');
    const node = this.resolve(fromPath);
    if (node.id === ROOT_ID) throw new ConflictError('The drive root cannot be moved.');
    const { parent, name } = this.splitTarget(toPath);
    this.validateName(name);

    const existing = this.childNamed(parent.id, name);
    if (existing && existing.id !== node.id) {
      if (!overwrite) throw new ConflictError(`"${name}" already exists here.`);
      this.requireCapability('delete');
      await this.backend.append({ t: 'node.delete', nodeId: existing.id });
    }
    if (node.parentId !== parent.id) {
      await this.backend.append({ t: 'node.move', nodeId: node.id, parentId: parent.id });
    }
    if (node.name !== name) {
      await this.backend.append({ t: 'node.rename', nodeId: node.id, name });
    }
    this.emit('changed', toPath);
    return this.describe(this.backend.state().nodes.get(node.id)!);
  }

  /**
   * Copy. Because content is addressed by hash, copying a 4 GB folder creates
   * new tree entries that point at the same chunks - no bytes are moved and no
   * extra storage is consumed.
   */
  async copy(fromPath: string, toPath: string, overwrite = true): Promise<DriveEntry> {
    this.requireCapability('write');
    const source = this.resolve(fromPath);
    const { parent, name } = this.splitTarget(toPath);
    this.validateName(name);

    const existing = this.childNamed(parent.id, name);
    if (existing) {
      if (!overwrite) throw new ConflictError(`"${name}" already exists here.`);
      this.requireCapability('delete');
      await this.backend.append({ t: 'node.delete', nodeId: existing.id });
    }
    const newId = await this.copyInto(source, parent.id, name);
    this.emit('changed', toPath);
    return this.describe(this.backend.state().nodes.get(newId)!);
  }

  private async copyInto(source: TreeNode, parentId: NodeId, name: string): Promise<NodeId> {
    const nodeId = newNodeId();
    await this.backend.append({
      t: 'node.create',
      nodeId,
      parentId,
      name,
      kind: source.kind,
    });
    if (source.kind === 'file') {
      const version = currentVersion(this.backend.state(), source);
      if (version) {
        await this.backend.append({
          t: 'file.version',
          nodeId,
          versionId: newVersionId(),
          size: version.size,
          contentHash: version.contentHash,
          chunks: version.chunks,
          parents: [],
          clientMtime: version.clientMtime,
        });
      }
    } else {
      for (const child of liveChildren(this.backend.state(), source.id)) {
        await this.copyInto(child, nodeId, child.name);
      }
    }
    return nodeId;
  }

  /** Move to the trash. Recoverable for the group's retention period. */
  async remove(path: string): Promise<void> {
    this.requireCapability('delete');
    const node = this.resolve(path);
    if (node.id === ROOT_ID) throw new ConflictError('The drive root cannot be deleted.');
    await this.backend.append({ t: 'node.delete', nodeId: node.id });
    this.emit('changed', path);
  }

  async restore(nodeId: NodeId): Promise<DriveEntry> {
    this.requireCapability('restore');
    const state = this.backend.state();
    const node = state.nodes.get(nodeId);
    if (!node) throw new NotFoundError(nodeId);

    // If the original parent is also in the trash, bring the item back to the
    // root rather than restoring it somewhere the member cannot see.
    let parentId = node.parentId ?? ROOT_ID;
    if (parentId !== ROOT_ID && isTrashed(state, parentId)) parentId = ROOT_ID;

    let name = node.name;
    if (this.childNamed(parentId, name)) name = this.uniqueName(parentId, name);

    await this.backend.append({ t: 'node.restore', nodeId, parentId, name });
    this.emit('changed', name);
    return this.describe(this.backend.state().nodes.get(nodeId)!);
  }

  async purge(nodeId: NodeId): Promise<void> {
    this.requireCapability('restore');
    await this.backend.append({ t: 'node.purge', nodeId });
    this.emit('changed', nodeId);
  }

  // --- conflicts and versions ------------------------------------------

  async resolveConflict(nodeId: NodeId, keep: 'current' | string, mode: 'choose' | 'keepBoth'): Promise<void> {
    this.requireCapability('write');
    const state = this.backend.state();
    const node = state.nodes.get(nodeId);
    if (!node) throw new NotFoundError(nodeId);
    const branches = [node.currentVersionId, ...(node.conflictVersionIds ?? [])].filter(
      Boolean,
    ) as string[];
    if (branches.length < 2) return;

    if (mode === 'keepBoth') {
      // Every losing branch becomes its own file, so nothing is thrown away.
      const parentId = node.parentId ?? ROOT_ID;
      for (const versionId of node.conflictVersionIds ?? []) {
        const version = state.versions.get(versionId);
        if (!version) continue;
        const author = state.members.get(version.author)?.displayName ?? version.author;
        const name = this.uniqueName(
          parentId,
          conflictName(node.name, author, version.createdAt),
        );
        const copyId = newNodeId();
        await this.backend.append({
          t: 'node.create',
          nodeId: copyId,
          parentId,
          name,
          kind: 'file',
        });
        await this.backend.append({
          t: 'file.version',
          nodeId: copyId,
          versionId: newVersionId(),
          size: version.size,
          contentHash: version.contentHash,
          chunks: version.chunks,
          parents: [],
          clientMtime: version.clientMtime,
        });
      }
      await this.backend.append({
        t: 'file.resolve',
        nodeId,
        versionId: node.currentVersionId!,
        discarded: [],
      });
    } else {
      const chosen = keep === 'current' ? node.currentVersionId! : keep;
      if (!state.versions.has(chosen)) throw new NotFoundError(chosen);
      await this.backend.append({
        t: 'file.resolve',
        nodeId,
        versionId: chosen,
        discarded: branches.filter((id) => id !== chosen),
      });
    }
    this.emit('changed', node.name);
  }

  /** Make an older version live again. The newer version stays recoverable. */
  async revertTo(nodeId: NodeId, versionId: string): Promise<void> {
    this.requireCapability('write');
    const state = this.backend.state();
    const node = state.nodes.get(nodeId);
    const version = state.versions.get(versionId);
    if (!node || !version) throw new NotFoundError(versionId);
    await this.backend.append({
      t: 'file.version',
      nodeId,
      versionId: newVersionId(),
      size: version.size,
      contentHash: version.contentHash,
      chunks: version.chunks,
      parents: node.currentVersionId ? [node.currentVersionId, versionId] : [versionId],
      clientMtime: Date.now(),
    });
    this.emit('changed', node.name);
  }

  // --- search ----------------------------------------------------------

  search(query: string, limit = 200): DriveEntry[] {
    this.requireCapability('read');
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const state = this.backend.state();
    const out: DriveEntry[] = [];
    for (const node of state.nodes.values()) {
      if (node.id === ROOT_ID || node.deletedAt) continue;
      if (isTrashed(state, node.id)) continue;
      if (!node.name.toLowerCase().includes(needle)) continue;
      out.push(this.describe(node));
      if (out.length >= limit) break;
    }
    return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  // --- helpers ---------------------------------------------------------

  resolve(path: string): TreeNode {
    const node = resolvePath(this.backend.state(), normalisePath(path));
    if (!node) throw new NotFoundError(path);
    return node;
  }

  private splitTarget(path: string): { parent: TreeNode; name: string } {
    const clean = normalisePath(path);
    const segments = clean.split('/').filter(Boolean);
    const name = segments.pop();
    if (!name) throw new ConflictError('A name is required.');
    const parentPath = '/' + segments.join('/');
    const parent = resolvePath(this.backend.state(), parentPath);
    if (!parent) throw new NotFoundError(parentPath);
    if (parent.kind !== 'dir') throw new ConflictError(`"${parentPath}" is not a folder.`);
    return { parent, name: decodeURIComponent(name) };
  }

  private childNamed(parentId: NodeId, name: string): TreeNode | undefined {
    return liveChildren(this.backend.state(), parentId).find(
      (child) => child.name.toLowerCase() === name.toLowerCase(),
    );
  }

  private uniqueName(parentId: NodeId, name: string): string {
    if (!this.childNamed(parentId, name)) return name;
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${stem} (${i})${ext}`;
      if (!this.childNamed(parentId, candidate)) return candidate;
    }
    return `${stem} (${Date.now()})${ext}`;
  }

  private validateName(name: string): void {
    if (!name || name === '.' || name === '..') throw new ConflictError('That name is not allowed.');
    if (name.length > 255) throw new ConflictError('That name is too long for Windows.');
    if (WINDOWS_FORBIDDEN.test(name)) {
      throw new ConflictError('Windows does not allow < > : " / \\ | ? * in names.');
    }
    if (WINDOWS_RESERVED.test(name)) {
      throw new ConflictError(`"${name}" is a name Windows reserves for devices.`);
    }
    if (name.endsWith(' ') || name.endsWith('.')) {
      throw new ConflictError('Windows names cannot end with a space or a dot.');
    }
  }

  private requireCapability(capability: Capability): void {
    if (!this.backend.can(capability)) {
      throw new PermissionError(
        capability === 'read'
          ? 'Your role does not allow reading this drive.'
          : `Your role does not allow you to ${capability.replace('_', ' ')} here.`,
      );
    }
  }
}

/**
 * Streaming writer. Buffers at most one chunk, stores each completed chunk
 * before moving on, and publishes a single version operation at the end.
 */
export class FileWriter {
  private buffer: Buffer[] = [];
  private buffered = 0;
  private chunks: string[] = [];
  private total = 0;
  private digest = createHash('sha256');
  private committed = false;
  private failed = false;

  constructor(
    private readonly backend: DriveBackend,
    private nodeId: NodeId,
    readonly path: string,
    private readonly opts: {
      parents: string[];
      clientMtime?: number;
      expectedSize?: number;
      onCommitted?: () => void;
      /** Creates the file node on first commit; absent when it already exists. */
      ensureNode?: () => Promise<{ nodeId: NodeId; parents: string[] }>;
    },
  ) {}

  async write(data: Buffer): Promise<void> {
    if (this.committed) throw new Error('writer has already been committed');
    this.digest.update(data);
    this.total += data.length;
    this.buffer.push(data);
    this.buffered += data.length;
    while (this.buffered >= CHUNK_SIZE) {
      const joined = Buffer.concat(this.buffer);
      await this.storeChunk(joined.subarray(0, CHUNK_SIZE));
      const rest = joined.subarray(CHUNK_SIZE);
      this.buffer = rest.length ? [rest] : [];
      this.buffered = rest.length;
    }
  }

  async commit(): Promise<void> {
    if (this.committed) return;
    if (this.buffered > 0) {
      await this.storeChunk(Buffer.concat(this.buffer));
      this.buffer = [];
      this.buffered = 0;
    }
    if (this.opts.ensureNode) {
      const ready = await this.opts.ensureNode();
      this.nodeId = ready.nodeId;
      this.opts.parents = ready.parents;
    }
    const versionId = newVersionId();
    await this.backend.append({
      t: 'file.version',
      nodeId: this.nodeId,
      versionId,
      size: this.total,
      contentHash: this.digest.digest('hex'),
      chunks: this.chunks,
      parents: this.opts.parents,
      clientMtime: this.opts.clientMtime ?? Date.now(),
    });
    this.committed = true;
    this.backend.scheduleReplication(this.chunks);
    this.opts.onCommitted?.();
  }

  /** Called when the client aborted. The previous version is untouched. */
  abort(): void {
    this.failed = true;
    this.buffer = [];
    this.buffered = 0;
  }

  get bytesWritten(): number {
    return this.total;
  }

  private async storeChunk(plaintext: Buffer): Promise<void> {
    const hash = createHash('sha256').update(plaintext).digest('hex');
    this.chunks.push(hash);

    if (this.backend.store.has(hash)) {
      // Identical data already exists in the group; nothing to store or send.
      if (!this.backend.store.isPinned(hash) && this.backend.store.canAccept(plaintext.length)) {
        await this.backend.store.putPinned(hash, plaintext);
        await this.announce(hash, plaintext.length);
      }
      return;
    }

    if (this.backend.store.canAccept(plaintext.length)) {
      await this.backend.store.putPinned(hash, plaintext);
      await this.announce(hash, plaintext.length);
      return;
    }

    // This PC's own contribution is full, so the data has to land on another
    // member's PC before the write can be acknowledged. Anything else would
    // mean reporting success for bytes that exist nowhere durable.
    const peers = this.backend.peersWithRoom(plaintext.length);
    for (const peer of peers) {
      try {
        const stored = await this.backend.transfers.pushChunk(hash, plaintext, peer, {
          path: this.path,
          nodeId: this.nodeId,
        });
        if (stored) {
          await this.backend.store.putCached(hash, plaintext);
          return;
        }
      } catch {
        continue;
      }
    }

    throw new OutOfSpaceError(
      'The group has no room for this file. Raise your storage contribution, ask another ' +
        'member to raise theirs, or free space in the drive.',
    );
  }

  private async announce(hash: string, size: number): Promise<void> {
    await this.backend.append({ t: 'chunk.have', hashes: [hash], sizes: [size] });
  }
}

export function normalisePath(path: string): string {
  const cleaned = path.replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed = cleaned.length > 1 ? cleaned.replace(/\/$/, '') : cleaned;
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function conflictName(name: string, author: string, at: number): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const stamp = new Date(at).toISOString().slice(0, 16).replace('T', ' ').replace(':', '-');
  const safeAuthor = author.replace(WINDOWS_FORBIDDEN, '_');
  return `${stem} (conflicted copy from ${safeAuthor} ${stamp})${ext}`;
}
