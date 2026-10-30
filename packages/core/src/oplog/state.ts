import { compareHlc } from '../hlc';
import { canonicalJson } from '../ids';
import { verifyObject } from '../crypto/identity';
import {
  Availability,
  ChunkPlacement,
  Capability,
  DeviceId,
  FileVersion,
  GroupSettings,
  LockState,
  MemberState,
  NodeId,
  Role,
  TreeNode,
  VersionId,
  defaultGroupSettings,
} from '../types';
import { Operation, requiredCapability } from './ops';

export const ROOT_ID: NodeId = '00000000000000000000000000000000';
export const ADMIN_RECOVERY_CLAIM = 'helix-admin-recovery-v1';

export interface RejectedOp {
  opId: string;
  author: DeviceId;
  reason: string;
}

/**
 * The shared drive as every member sees it, derived purely from the operation
 * log. Nothing in here is authoritative on its own - rebuild it and you get
 * the same answer, which is what makes two PCs agree.
 */
export interface GroupState {
  groupId: string;
  settings: GroupSettings;
  founder?: DeviceId;
  members: Map<DeviceId, MemberState>;
  nodes: Map<NodeId, TreeNode>;
  childrenOf: Map<NodeId, NodeId[]>;
  versions: Map<VersionId, FileVersion>;
  versionsOfNode: Map<NodeId, VersionId[]>;
  placement: Map<string, ChunkPlacement>;
  locks: Map<NodeId, LockState>;
  usedInvites: Set<string>;
  rejected: RejectedOp[];
  opCount: number;
  lastChangeAt: number;
}

export function emptyState(groupId: string, groupName = 'Shared drive'): GroupState {
  const root: TreeNode = {
    id: ROOT_ID,
    kind: 'dir',
    name: '',
    parentId: null,
    createdBy: '',
    createdAt: 0,
    modifiedBy: '',
    modifiedAt: 0,
  };
  return {
    groupId,
    settings: defaultGroupSettings(groupName),
    members: new Map(),
    nodes: new Map([[ROOT_ID, root]]),
    childrenOf: new Map([[ROOT_ID, []]]),
    versions: new Map(),
    versionsOfNode: new Map(),
    placement: new Map(),
    locks: new Map(),
    usedInvites: new Set(),
    rejected: [],
    opCount: 0,
    lastChangeAt: 0,
  };
}

export function capabilitiesOf(state: GroupState, role: Role): Capability[] {
  return state.settings.rolePermissions[role] ?? [];
}

export function memberCan(state: GroupState, deviceId: DeviceId, cap: Capability): boolean {
  const member = state.members.get(deviceId);
  if (!member || member.removedAt) return false;
  return capabilitiesOf(state, member.role).includes(cap);
}

/** Replay the whole log. Deterministic: same operations in, same state out. */
export function materialize(ops: Operation[], groupId: string): GroupState {
  const state = emptyState(groupId);
  const ordered = [...ops].sort((a, b) => compareHlc(a.hlc, b.hlc));
  const ancestry = new VersionAncestry(state);

  for (const op of ordered) {
    const reason = authorize(state, op);
    if (reason) {
      state.rejected.push({ opId: op.id, author: op.author, reason });
      continue;
    }
    try {
      apply(state, op, ancestry);
      state.opCount += 1;
      state.lastChangeAt = Math.max(state.lastChangeAt, op.hlc.wall);
    } catch (err) {
      state.rejected.push({ opId: op.id, author: op.author, reason: String(err) });
    }
  }

  reindexChildren(state);
  expireLocks(state);
  return state;
}

function authorize(state: GroupState, op: Operation): string | null {
  const p = op.payload;

  if (p.t === 'group.create') {
    if (state.founder) return 'group was already created';
    return null;
  }
  if (!state.founder) return 'first operation must create the group';

  if (p.t === 'member.recoverAdmin') {
    return authorizeRecovery(state, op);
  }

  const member = state.members.get(op.author);
  if (!member) return 'author is not a member';
  if (member.removedAt) return 'author was removed from the group';

  const cap = requiredCapability(p);
  if (cap === null) return null;
  if (cap === 'self') {
    const target = 'deviceId' in p ? (p.deviceId as DeviceId) : op.author;
    if (p.t === 'chunk.have' || p.t === 'chunk.dropped') return null;
    return target === op.author ? null : 'members may only change their own record';
  }
  if (!capabilitiesOf(state, member.role).includes(cap as Capability)) {
    return `role "${member.role}" lacks the "${cap}" capability`;
  }

  // An admin must not demote or remove the last remaining admin.
  if ((p.t === 'member.role' || p.t === 'member.remove') && 'deviceId' in p) {
    const admins = [...state.members.values()].filter((m) => !m.removedAt && m.role === 'admin');
    const losingAdmin =
      (p.t === 'member.remove' && state.members.get(p.deviceId)?.role === 'admin') ||
      (p.t === 'member.role' && p.role !== 'admin' && state.members.get(p.deviceId)?.role === 'admin');
    if (losingAdmin && admins.length <= 1) return 'the group must keep at least one admin';
  }
  return null;
}

/**
 * Admin recovery. If every admin has gone, the group is not stranded: a
 * majority of the remaining members can sign an endorsement promoting someone.
 * The signatures are verifiable by every peer, so this cannot be forged by a
 * single member.
 */
function authorizeRecovery(state: GroupState, op: Operation): string | null {
  const p = op.payload;
  if (p.t !== 'member.recoverAdmin') return 'not a recovery operation';
  const active = [...state.members.values()].filter((m) => !m.removedAt);
  if (!active.some((m) => m.deviceId === p.deviceId)) return 'promotion target is not a member';

  const claim = { claim: ADMIN_RECOVERY_CLAIM, groupId: state.groupId, deviceId: p.deviceId };
  const seen = new Set<DeviceId>();
  for (const endorsement of p.endorsements) {
    const endorser = state.members.get(endorsement.deviceId);
    if (!endorser || endorser.removedAt) continue;
    if (seen.has(endorsement.deviceId)) continue;
    if (!verifyObject(endorser.signingPublicKey, claim, endorsement.sig)) continue;
    seen.add(endorsement.deviceId);
  }
  const needed = Math.floor(active.length / 2) + 1;
  if (seen.size < needed) {
    return `admin recovery needs ${needed} valid endorsements, got ${seen.size}`;
  }
  return null;
}

export function adminRecoveryClaim(groupId: string, deviceId: DeviceId): string {
  return canonicalJson({ claim: ADMIN_RECOVERY_CLAIM, groupId, deviceId });
}

function apply(state: GroupState, op: Operation, ancestry: VersionAncestry): void {
  const p = op.payload;
  const at = op.hlc.wall;

  switch (p.t) {
    case 'group.create': {
      state.founder = p.founder;
      state.settings = { ...defaultGroupSettings(p.name), updatedAt: at };
      state.members.set(p.founder, {
        deviceId: p.founder,
        signingPublicKey: p.founderKey,
        displayName: p.founderName,
        role: 'admin',
        contributionBytes: 0,
        storedBytes: 0,
        contributionPaused: false,
        withdrawing: false,
        joinedAt: at,
      });
      const root = state.nodes.get(ROOT_ID)!;
      root.createdBy = p.founder;
      root.createdAt = at;
      root.modifiedBy = p.founder;
      root.modifiedAt = at;
      return;
    }

    case 'group.settings': {
      state.settings = {
        ...state.settings,
        ...p.settings,
        rolePermissions: p.settings.rolePermissions ?? state.settings.rolePermissions,
        replicationFactor: clamp(
          p.settings.replicationFactor ?? state.settings.replicationFactor,
          1,
          5,
        ),
        trashRetentionDays: clamp(
          p.settings.trashRetentionDays ?? state.settings.trashRetentionDays,
          0,
          3650,
        ),
        updatedAt: at,
      };
      return;
    }

    case 'member.add': {
      if (p.inviteId) {
        if (state.usedInvites.has(p.inviteId)) throw new Error('invite was already used');
        state.usedInvites.add(p.inviteId);
      }
      const existing = state.members.get(p.deviceId);
      if (existing && existing.signingPublicKey !== p.signingPublicKey) {
        throw new Error('a different identity key is already registered for this device');
      }
      state.members.set(p.deviceId, {
        deviceId: p.deviceId,
        signingPublicKey: p.signingPublicKey,
        displayName: p.displayName,
        role: p.role,
        contributionBytes: existing?.contributionBytes ?? 0,
        storedBytes: existing?.storedBytes ?? 0,
        contributionPaused: existing?.contributionPaused ?? false,
        withdrawing: false,
        joinedAt: existing?.joinedAt ?? at,
      });
      return;
    }

    case 'member.role': {
      const m = required(state.members.get(p.deviceId), 'member');
      m.role = p.role;
      return;
    }

    case 'member.recoverAdmin': {
      const m = required(state.members.get(p.deviceId), 'member');
      m.role = 'admin';
      return;
    }

    case 'member.rename': {
      const m = required(state.members.get(p.deviceId), 'member');
      m.displayName = p.displayName;
      return;
    }

    case 'member.remove': {
      const m = required(state.members.get(p.deviceId), 'member');
      m.removedAt = at;
      for (const placement of state.placement.values()) {
        placement.holders = placement.holders.filter((h) => h !== p.deviceId);
      }
      return;
    }

    case 'member.storage': {
      const m = required(state.members.get(p.deviceId), 'member');
      m.contributionBytes = Math.max(0, p.contributionBytes);
      m.storedBytes = Math.max(0, p.storedBytes);
      m.contributionPaused = p.paused;
      m.withdrawing = p.withdrawing;
      return;
    }

    case 'node.create': {
      if (state.nodes.has(p.nodeId)) return; // idempotent re-delivery
      const parentId = p.parentId ?? ROOT_ID;
      if (!state.nodes.has(parentId)) throw new Error('parent folder does not exist');
      state.nodes.set(p.nodeId, {
        id: p.nodeId,
        kind: p.kind,
        name: p.name,
        parentId,
        createdBy: op.author,
        createdAt: at,
        modifiedBy: op.author,
        modifiedAt: at,
      });
      return;
    }

    case 'node.rename': {
      const n = required(state.nodes.get(p.nodeId), 'item');
      n.name = p.name;
      n.modifiedBy = op.author;
      n.modifiedAt = at;
      return;
    }

    case 'node.move': {
      const n = required(state.nodes.get(p.nodeId), 'item');
      if (!state.nodes.has(p.parentId)) throw new Error('destination folder does not exist');
      if (wouldCycle(state, p.nodeId, p.parentId)) {
        throw new Error('refusing a move that would put a folder inside itself');
      }
      n.parentId = p.parentId;
      n.modifiedBy = op.author;
      n.modifiedAt = at;
      return;
    }

    case 'node.delete': {
      const n = required(state.nodes.get(p.nodeId), 'item');
      n.deletedAt = at;
      n.deletedBy = op.author;
      n.modifiedBy = op.author;
      n.modifiedAt = at;
      return;
    }

    case 'node.restore': {
      const n = required(state.nodes.get(p.nodeId), 'item');
      delete n.deletedAt;
      delete n.deletedBy;
      if (p.parentId && state.nodes.has(p.parentId) && !wouldCycle(state, p.nodeId, p.parentId)) {
        n.parentId = p.parentId;
      }
      if (p.name) n.name = p.name;
      n.modifiedBy = op.author;
      n.modifiedAt = at;
      return;
    }

    case 'node.purge': {
      const n = state.nodes.get(p.nodeId);
      if (!n) return;
      n.purgedAt = at;
      n.deletedAt = n.deletedAt ?? at;
      return;
    }

    case 'file.version': {
      const n = required(state.nodes.get(p.nodeId), 'file');
      if (n.kind !== 'file') throw new Error('cannot attach a version to a folder');
      const version: FileVersion = {
        id: p.versionId,
        nodeId: p.nodeId,
        size: p.size,
        contentHash: p.contentHash,
        chunks: p.chunks,
        author: op.author,
        createdAt: at,
        parents: p.parents,
        clientMtime: p.clientMtime,
      };
      state.versions.set(version.id, version);
      const list = state.versionsOfNode.get(p.nodeId) ?? [];
      list.push(version.id);
      state.versionsOfNode.set(p.nodeId, list);
      ancestry.invalidate();
      electCurrentVersion(state, n, version, ancestry);
      n.modifiedBy = op.author;
      n.modifiedAt = at;
      return;
    }

    case 'file.resolve': {
      const n = required(state.nodes.get(p.nodeId), 'file');
      const chosen = required(state.versions.get(p.versionId), 'version');
      // Without this check an operation could point file A at file B's content.
      if (chosen.nodeId !== p.nodeId) {
        throw new Error('chosen version belongs to a different file');
      }
      n.currentVersionId = p.versionId;
      delete n.conflictVersionIds;
      n.modifiedBy = op.author;
      n.modifiedAt = at;
      return;
    }

    case 'chunk.have': {
      p.hashes.forEach((hash, i) => {
        const entry = state.placement.get(hash) ?? { hash, size: p.sizes[i] ?? 0, holders: [] };
        if (!entry.holders.includes(op.author)) entry.holders.push(op.author);
        if (!entry.size && p.sizes[i]) entry.size = p.sizes[i];
        state.placement.set(hash, entry);
      });
      return;
    }

    case 'chunk.dropped': {
      for (const hash of p.hashes) {
        const entry = state.placement.get(hash);
        if (!entry) continue;
        entry.holders = entry.holders.filter((h) => h !== op.author);
      }
      return;
    }

    case 'lock.acquire': {
      const existing = state.locks.get(p.nodeId);
      if (existing && existing.expiresAt > at && existing.owner !== op.author) {
        throw new Error(`file is already locked by ${existing.ownerName}`);
      }
      state.locks.set(p.nodeId, {
        nodeId: p.nodeId,
        token: p.token,
        owner: op.author,
        ownerName: state.members.get(op.author)?.displayName ?? op.author,
        acquiredAt: at,
        expiresAt: p.expiresAt,
      });
      return;
    }

    case 'lock.release': {
      const existing = state.locks.get(p.nodeId);
      if (existing && (existing.token === p.token || existing.owner === op.author)) {
        state.locks.delete(p.nodeId);
      }
      return;
    }
  }
}

/**
 * Decide which version is live after a new one arrives.
 *
 * Linear edits simply advance. Two edits from the same starting point are a
 * genuine divergence: both are kept, one is shown as current, and the node is
 * flagged so the app can explain the situation instead of losing a version.
 */
function electCurrentVersion(
  state: GroupState,
  node: TreeNode,
  incoming: FileVersion,
  ancestry: VersionAncestry,
): void {
  const currentId = node.currentVersionId;
  if (!currentId) {
    node.currentVersionId = incoming.id;
    return;
  }
  if (currentId === incoming.id) return;

  if (ancestry.isAncestor(incoming.id, currentId)) return; // stale arrival
  if (ancestry.isAncestor(currentId, incoming.id)) {
    node.currentVersionId = incoming.id;
    node.conflictVersionIds = (node.conflictVersionIds ?? []).filter(
      (id) => !ancestry.isAncestor(id, incoming.id) && id !== currentId,
    );
    if (node.conflictVersionIds.length === 0) delete node.conflictVersionIds;
    return;
  }

  const current = state.versions.get(currentId)!;
  const branches = new Set([...(node.conflictVersionIds ?? []), currentId, incoming.id]);
  const winner = pickWinner([...branches].map((id) => state.versions.get(id)!).filter(Boolean));
  node.currentVersionId = winner.id;
  node.conflictVersionIds = [...branches].filter((id) => id !== winner.id);
  void current;
}

function pickWinner(versions: FileVersion[]): FileVersion {
  return versions.reduce((best, v) => {
    if (v.createdAt !== best.createdAt) return v.createdAt > best.createdAt ? v : best;
    return v.id > best.id ? v : best;
  });
}

/** Memoised ancestor lookups over the version graph. */
class VersionAncestry {
  private cache = new Map<VersionId, Set<VersionId>>();

  constructor(private readonly state: GroupState) {}

  invalidate(): void {
    this.cache.clear();
  }

  isAncestor(maybeAncestor: VersionId, of: VersionId): boolean {
    if (maybeAncestor === of) return false;
    return this.ancestorsOf(of).has(maybeAncestor);
  }

  private ancestorsOf(id: VersionId): Set<VersionId> {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const out = new Set<VersionId>();
    const stack = [...(this.state.versions.get(id)?.parents ?? [])];
    while (stack.length) {
      const next = stack.pop()!;
      if (out.has(next)) continue;
      out.add(next);
      for (const parent of this.state.versions.get(next)?.parents ?? []) stack.push(parent);
    }
    this.cache.set(id, out);
    return out;
  }
}

function wouldCycle(state: GroupState, nodeId: NodeId, newParentId: NodeId): boolean {
  let cursor: NodeId | null = newParentId;
  const guard = new Set<NodeId>();
  while (cursor) {
    if (cursor === nodeId) return true;
    if (guard.has(cursor)) return true;
    guard.add(cursor);
    cursor = state.nodes.get(cursor)?.parentId ?? null;
  }
  return false;
}

function reindexChildren(state: GroupState): void {
  state.childrenOf = new Map();
  for (const id of state.nodes.keys()) state.childrenOf.set(id, []);
  for (const node of state.nodes.values()) {
    if (node.parentId === null) continue;
    const siblings = state.childrenOf.get(node.parentId);
    if (siblings) siblings.push(node.id);
  }
  for (const siblings of state.childrenOf.values()) {
    siblings.sort((a, b) => {
      const an = state.nodes.get(a)!;
      const bn = state.nodes.get(b)!;
      if (an.kind !== bn.kind) return an.kind === 'dir' ? -1 : 1;
      return an.name.localeCompare(bn.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }
}

function expireLocks(state: GroupState): void {
  const now = Date.now();
  for (const [nodeId, lock] of [...state.locks]) {
    if (lock.expiresAt <= now) state.locks.delete(nodeId);
  }
}

// --- derived views ----------------------------------------------------

export function isTrashed(state: GroupState, nodeId: NodeId): boolean {
  let cursor: NodeId | null = nodeId;
  const guard = new Set<NodeId>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const node = state.nodes.get(cursor);
    if (!node) return true;
    if (node.deletedAt) return true;
    cursor = node.parentId;
  }
  return false;
}

export function isPurged(state: GroupState, nodeId: NodeId): boolean {
  let cursor: NodeId | null = nodeId;
  const guard = new Set<NodeId>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const node = state.nodes.get(cursor);
    if (!node) return true;
    if (node.purgedAt) return true;
    cursor = node.parentId;
  }
  return false;
}

export function pathOf(state: GroupState, nodeId: NodeId): string {
  const parts: string[] = [];
  let cursor: NodeId | null = nodeId;
  const guard = new Set<NodeId>();
  while (cursor && cursor !== ROOT_ID && !guard.has(cursor)) {
    guard.add(cursor);
    const node = state.nodes.get(cursor);
    if (!node) break;
    parts.unshift(node.name);
    cursor = node.parentId;
  }
  return '/' + parts.join('/');
}

export function resolvePath(state: GroupState, inputPath: string): TreeNode | null {
  const segments = inputPath.split('/').filter(Boolean).map(decodeURIComponent);
  let node = state.nodes.get(ROOT_ID)!;
  for (const segment of segments) {
    const children = state.childrenOf.get(node.id) ?? [];
    const match = children
      .map((id) => state.nodes.get(id)!)
      .find(
        (child) =>
          !child.deletedAt && child.name.toLowerCase() === segment.toLowerCase(),
      );
    if (!match) return null;
    node = match;
  }
  return node;
}

export function liveChildren(state: GroupState, nodeId: NodeId): TreeNode[] {
  return (state.childrenOf.get(nodeId) ?? [])
    .map((id) => state.nodes.get(id)!)
    .filter((n) => n && !n.deletedAt);
}

export function trashedTopLevel(state: GroupState): TreeNode[] {
  return [...state.nodes.values()].filter(
    (n) => n.deletedAt && !n.purgedAt && !(n.parentId && isTrashed(state, n.parentId)),
  );
}

export function currentVersion(state: GroupState, node: TreeNode): FileVersion | undefined {
  return node.currentVersionId ? state.versions.get(node.currentVersionId) : undefined;
}

export function versionHistory(state: GroupState, nodeId: NodeId): FileVersion[] {
  return (state.versionsOfNode.get(nodeId) ?? [])
    .map((id) => state.versions.get(id)!)
    .filter(Boolean)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export interface CapacityReport {
  contributed: number;
  used: number;
  /** Capacity usable for new unique data after accounting for replication. */
  usable: number;
  onlineContributed: number;
  replicationFactor: number;
}

export function capacityReport(
  state: GroupState,
  onlineIds: Set<DeviceId>,
): CapacityReport {
  let contributed = 0;
  let used = 0;
  let onlineContributed = 0;
  for (const m of state.members.values()) {
    if (m.removedAt) continue;
    contributed += m.contributionBytes;
    used += m.storedBytes;
    if (onlineIds.has(m.deviceId)) onlineContributed += m.contributionBytes;
  }
  const rf = Math.max(1, state.settings.replicationFactor);
  return {
    contributed,
    used,
    usable: Math.max(0, Math.floor((contributed - used) / rf)),
    onlineContributed,
    replicationFactor: rf,
  };
}

export function availabilityOf(
  state: GroupState,
  version: FileVersion | undefined,
  onlineIds: Set<DeviceId>,
  localHas: (hash: string) => boolean,
  transferring = false,
): Availability {
  if (!version) return 'available';
  if (transferring) return 'syncing';
  let allLocal = true;
  let anyUnreachable = false;
  let onlyLocal = true;
  for (const hash of version.chunks) {
    const local = localHas(hash);
    if (!local) allLocal = false;
    const holders = state.placement.get(hash)?.holders ?? [];
    const remoteHolders = holders.filter((h) => !state.members.get(h)?.removedAt);
    if (remoteHolders.length > 1 || (remoteHolders.length === 1 && !local)) onlyLocal = false;
    const reachable = local || remoteHolders.some((h) => onlineIds.has(h));
    if (!reachable) anyUnreachable = true;
  }
  if (anyUnreachable) return 'unavailable';
  if (allLocal && onlyLocal && version.chunks.length > 0) return 'pending';
  if (allLocal) return 'local';
  return 'available';
}

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`${label} does not exist`);
  return value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
