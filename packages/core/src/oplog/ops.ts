import type { Hlc } from '../hlc';
import type {
  ChunkHash,
  DeviceId,
  GroupSettings,
  NodeId,
  Role,
  VersionId,
} from '../types';

/**
 * Every change to the shared drive is an operation appended to a per-author,
 * signed, append-only log. Peers exchange operations; each peer independently
 * replays them to build the same tree. There is no central database.
 */

export type OpPayload =
  | { t: 'group.create'; name: string; founder: DeviceId; founderKey: string; founderName: string }
  | { t: 'group.settings'; settings: Partial<GroupSettings> }
  | {
      t: 'member.add';
      deviceId: DeviceId;
      signingPublicKey: string;
      displayName: string;
      role: Role;
      inviteId?: string;
    }
  | { t: 'member.role'; deviceId: DeviceId; role: Role }
  | { t: 'member.rename'; deviceId: DeviceId; displayName: string }
  | { t: 'member.remove'; deviceId: DeviceId; reason?: string }
  | {
      t: 'member.storage';
      deviceId: DeviceId;
      contributionBytes: number;
      storedBytes: number;
      paused: boolean;
      withdrawing: boolean;
    }
  /** Majority-signed promotion used when every admin has gone for good. */
  | { t: 'member.recoverAdmin'; deviceId: DeviceId; endorsements: Endorsement[] }
  | { t: 'node.create'; nodeId: NodeId; parentId: NodeId | null; name: string; kind: 'dir' | 'file' }
  | { t: 'node.rename'; nodeId: NodeId; name: string }
  | { t: 'node.move'; nodeId: NodeId; parentId: NodeId }
  | { t: 'node.delete'; nodeId: NodeId }
  | { t: 'node.restore'; nodeId: NodeId; parentId?: NodeId; name?: string }
  | { t: 'node.purge'; nodeId: NodeId }
  | {
      t: 'file.version';
      nodeId: NodeId;
      versionId: VersionId;
      size: number;
      contentHash: string;
      chunks: ChunkHash[];
      parents: VersionId[];
      clientMtime?: number;
    }
  /** Picks a winner after a divergence, keeping the losing versions recoverable. */
  | { t: 'file.resolve'; nodeId: NodeId; versionId: VersionId; discarded: VersionId[] }
  | { t: 'chunk.have'; hashes: ChunkHash[]; sizes: number[] }
  | { t: 'chunk.dropped'; hashes: ChunkHash[] }
  | { t: 'lock.acquire'; nodeId: NodeId; token: string; expiresAt: number }
  | { t: 'lock.release'; nodeId: NodeId; token: string };

export type OpType = OpPayload['t'];

export interface Endorsement {
  deviceId: DeviceId;
  sig: string;
}

export interface Operation {
  /** `${author}:${seq}` - globally unique and cheap to index. */
  id: string;
  author: DeviceId;
  /** Monotonic per author, starting at 1. Gaps are never allowed. */
  seq: number;
  hlc: Hlc;
  payload: OpPayload;
  /** Ed25519 signature by `author` over the canonical form of all other fields. */
  sig: string;
}

export type UnsignedOperation = Omit<Operation, 'sig'>;

export function opId(author: DeviceId, seq: number): string {
  return `${author}:${seq}`;
}

/** Capability each operation type requires of its author. */
export function requiredCapability(payload: OpPayload): string | null {
  switch (payload.t) {
    case 'group.create':
      return null;
    case 'group.settings':
      return 'manage_settings';
    case 'member.add':
    case 'member.role':
    case 'member.remove':
      return 'manage_members';
    case 'member.recoverAdmin':
      return null; // guarded by endorsement checks instead
    case 'member.rename':
    case 'member.storage':
    case 'chunk.have':
    case 'chunk.dropped':
      return 'self'; // may only affect the author's own record
    case 'node.create':
    case 'node.rename':
    case 'node.move':
    case 'file.version':
    case 'file.resolve':
    case 'lock.acquire':
    case 'lock.release':
      return 'write';
    case 'node.delete':
      return 'delete';
    case 'node.restore':
    case 'node.purge':
      return 'restore';
    default:
      return 'write';
  }
}

/** Short human-readable description used in the activity feed. */
export function describeOp(op: Operation, nameOf: (id: DeviceId) => string): string {
  const who = nameOf(op.author);
  const p = op.payload;
  switch (p.t) {
    case 'group.create':
      return `${who} created the group "${p.name}"`;
    case 'group.settings':
      return `${who} changed group settings`;
    case 'member.add':
      return `${who} added ${p.displayName} as ${p.role}`;
    case 'member.role':
      return `${who} changed ${nameOf(p.deviceId)}'s role to ${p.role}`;
    case 'member.rename':
      return `${nameOf(p.deviceId)} is now called ${p.displayName}`;
    case 'member.remove':
      return `${who} removed ${nameOf(p.deviceId)}`;
    case 'member.storage':
      return `${who} set their contribution to ${p.contributionBytes} bytes`;
    case 'member.recoverAdmin':
      return `${nameOf(p.deviceId)} was promoted to admin by group vote`;
    case 'node.create':
      return `${who} created ${p.kind === 'dir' ? 'folder' : 'file'} "${p.name}"`;
    case 'node.rename':
      return `${who} renamed an item to "${p.name}"`;
    case 'node.move':
      return `${who} moved an item`;
    case 'node.delete':
      return `${who} moved an item to the trash`;
    case 'node.restore':
      return `${who} restored an item from the trash`;
    case 'node.purge':
      return `${who} permanently deleted an item`;
    case 'file.version':
      return `${who} saved a new version (${p.size} bytes)`;
    case 'file.resolve':
      return `${who} resolved a conflict`;
    case 'chunk.have':
      return `${who} stored ${p.hashes.length} chunk(s)`;
    case 'chunk.dropped':
      return `${who} released ${p.hashes.length} chunk(s)`;
    case 'lock.acquire':
      return `${who} locked a file for editing`;
    case 'lock.release':
      return `${who} released a file lock`;
    default:
      return `${who} made a change`;
  }
}
