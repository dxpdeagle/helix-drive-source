/**
 * Core domain types for Helix Drive.
 *
 * Terminology used throughout the codebase:
 *  - `Group`   : a private set of people who share one drive.
 *  - `Device`  : one Windows PC running the app. Identity is per-device.
 *  - `Member`  : a device admitted to the group, with a role.
 *  - `Node`    : an entry in the shared tree (a folder or a file).
 *  - `Version` : an immutable snapshot of a file's content.
 *  - `Chunk`   : a fixed-size piece of a version's bytes, content-addressed.
 *  - `Host`    : a device that physically stores chunks for the group.
 */

export const CHUNK_SIZE = 4 * 1024 * 1024;

/** Base32 (Crockford) encoding of SHA-256 over the device signing public key. */
export type DeviceId = string;
/** Hex encoding of 16 random bytes, created when the group is founded. */
export type GroupId = string;
/** Opaque tree-node identifier (hex, 16 bytes). Stable across renames and moves. */
export type NodeId = string;
/** Opaque version identifier (hex, 16 bytes). */
export type VersionId = string;
/** Hex SHA-256 of a chunk's plaintext. */
export type ChunkHash = string;

export type Role = 'admin' | 'editor' | 'viewer';

/** Capabilities are derived from roles; the group may remap them in settings. */
export type Capability =
  | 'read'
  | 'write'
  | 'delete'
  | 'restore'
  | 'manage_members'
  | 'manage_settings';

export const ROLE_RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2 };

export interface MemberState {
  deviceId: DeviceId;
  /** Ed25519 public key, base64. Used to verify every operation this device signs. */
  signingPublicKey: string;
  displayName: string;
  role: Role;
  /** Bytes this member has explicitly approved for group data on their own PC. */
  contributionBytes: number;
  /** Bytes of group data this member currently stores, as last reported by them. */
  storedBytes: number;
  /** Member has paused accepting new data but keeps serving what it already holds. */
  contributionPaused: boolean;
  /** Set when the member asked to withdraw; data is drained before removal. */
  withdrawing: boolean;
  joinedAt: number;
  removedAt?: number;
  /** Last time any peer saw this device online (local observation, not replicated). */
  lastSeenAt?: number;
}

export type NodeKind = 'dir' | 'file';

export interface TreeNode {
  id: NodeId;
  kind: NodeKind;
  name: string;
  /** `null` for the root folder. */
  parentId: NodeId | null;
  createdBy: DeviceId;
  createdAt: number;
  modifiedBy: DeviceId;
  modifiedAt: number;
  /** Present on files: the version currently considered live. */
  currentVersionId?: VersionId;
  /** Non-empty when two edits diverged and both were kept. */
  conflictVersionIds?: VersionId[];
  deletedAt?: number;
  deletedBy?: DeviceId;
  purgedAt?: number;
}

export interface FileVersion {
  id: VersionId;
  nodeId: NodeId;
  size: number;
  /** SHA-256 over the whole plaintext, for integrity and duplicate detection. */
  contentHash: string;
  chunks: ChunkHash[];
  author: DeviceId;
  createdAt: number;
  /** Version ids this version was derived from. Enables divergence detection. */
  parents: VersionId[];
  /** Mtime the writing application intended, when the client reported one. */
  clientMtime?: number;
}

export interface ChunkPlacement {
  hash: ChunkHash;
  size: number;
  /** Devices that have confirmed they hold this chunk. */
  holders: DeviceId[];
}

export interface LockState {
  nodeId: NodeId;
  token: string;
  owner: DeviceId;
  ownerName: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface GroupSettings {
  name: string;
  /** How many distinct member PCs should hold each chunk. 1..5. */
  replicationFactor: number;
  /** Days a deleted item stays in the trash before it may be purged. */
  trashRetentionDays: number;
  /** Role -> capability map. Groups can tighten or loosen this. */
  rolePermissions: Record<Role, Capability[]>;
  /** Minimum admins the group tries to keep. Used for handover warnings. */
  minAdmins: number;
  /** Days of total admin absence after which members may vote in a new admin. */
  adminRecoveryAfterDays: number;
  updatedAt: number;
}

export const DEFAULT_ROLE_PERMISSIONS: Record<Role, Capability[]> = {
  viewer: ['read'],
  editor: ['read', 'write', 'delete', 'restore'],
  admin: ['read', 'write', 'delete', 'restore', 'manage_members', 'manage_settings'],
};

export function defaultGroupSettings(name: string): GroupSettings {
  return {
    name,
    replicationFactor: 2,
    trashRetentionDays: 30,
    rolePermissions: DEFAULT_ROLE_PERMISSIONS,
    minAdmins: 2,
    adminRecoveryAfterDays: 30,
    updatedAt: 0,
  };
}

/** How much of a file's content can be served right now. */
export type Availability =
  | 'available' // every chunk is reachable (locally or from an online host)
  | 'local' // every chunk is on this PC
  | 'syncing' // being transferred right now
  | 'pending' // written here, not yet replicated anywhere else
  | 'unavailable'; // at least one chunk's only holders are offline

export interface PeerPresence {
  deviceId: DeviceId;
  online: boolean;
  address?: string;
  /** 'lan' | 'direct' | 'relay' */
  via?: 'lan' | 'direct' | 'relay';
  rttMs?: number;
  lastSeenAt?: number;
}

export interface TransferProgress {
  id: string;
  kind: 'upload' | 'download';
  path: string;
  nodeId?: NodeId;
  bytesDone: number;
  bytesTotal: number;
  /** Bytes already present when the transfer resumed. */
  bytesResumed: number;
  peerId?: DeviceId;
  state: 'active' | 'paused' | 'done' | 'failed';
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export interface ConflictRecord {
  nodeId: NodeId;
  path: string;
  versions: FileVersion[];
  detectedAt: number;
  resolved: boolean;
}

export interface InviteToken {
  v: 1;
  groupId: GroupId;
  groupName: string;
  /** Base64 AES-256 key that protects chunk contents for this group. */
  contentKey: string;
  inviteId: string;
  /** Device that issued the invite. */
  inviter: DeviceId;
  inviterName: string;
  inviterKey: string;
  /** Addresses to try first, as `host:port`. */
  bootstrap: string[];
  rendezvous?: string;
  expiresAt: number;
  role: Role;
  /** Signature by the inviter over the canonical form of all other fields. */
  sig: string;
}
