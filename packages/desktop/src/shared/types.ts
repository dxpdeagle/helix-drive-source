/**
 * Contract between the Electron main process and the renderer.
 *
 * Both sides import these types; they carry no runtime code, so it is safe to
 * import them from any bundle. Anything pulled from `@helix/core` is a
 * type-only import and is erased at build time - the renderer never loads the
 * core package itself.
 */

import type {
  Capability,
  DeviceId,
  GroupSettings,
  LocalGroupConfig,
  ReplicationHealth,
  Role,
  StoreUsage,
  TransferProgress,
  UiSettings,
} from '@helix/core';

/** Events the main process pushes to the renderer on a single channel. */
export type HelixEvent =
  | { type: 'state' }
  | { type: 'peers' }
  | { type: 'transfer'; data: LocalTransfer }
  | { type: 'notice'; data: { level: 'info' | 'warn' | 'error'; message: string } }
  | { type: 'alert'; data: { message: string } }
  | { type: 'joinRequest'; data: { displayName: string } }
  | { type: 'conflict' }
  | { type: 'ready' }
  | { type: 'navigate'; route: string }
  | { type: 'updateStatus'; data: UpdateStatus }
  | { type: 'inviteReceived'; data: { code: string } }
  | { type: 'quit' };

/** Re-exports so the main and preload bundles can import core types from here
 *  through one stable module (they are type-only - nothing loads the core). */
export type {
  Capability,
  DeviceId,
  GroupSettings,
  LocalGroupConfig,
  ReplicationHealth,
  Role,
  StoreUsage,
  TransferProgress,
  UiSettings,
} from '@helix/core';

export interface MemberView {
  deviceId: DeviceId;
  displayName: string;
  role: Role;
  isSelf: boolean;
  isFounder: boolean;
  online: boolean;
  via?: 'lan' | 'direct' | 'relay';
  rttMs?: number;
  lastSeenAt?: number;
  joinedAt: number;
  contributionBytes: number;
  storedBytes: number;
  contributionPaused: boolean;
  withdrawing: boolean;
}

export interface JoinRequestView {
  deviceId: DeviceId;
  displayName: string;
  role: Role;
  requestedAt: number;
}

export interface ActivityItem {
  id: string;
  at: number;
  author: DeviceId;
  authorName: string;
  text: string;
}

export interface TreeCounts {
  files: number;
  dirs: number;
  bytes: number;
  trashedCount: number;
  conflictCount: number;
}

export interface PeerSummary {
  totalMembers: number;
  onlineCount: number;
  lan: number;
  direct: number;
  relay: number;
  rendezvousConfigured: boolean;
}

export interface GroupSnapshot {
  now: number;
  appVersion: string;
  platform: string;
  configured: boolean;
  /** Why private keys are protectable on this PC (DPAPI or file fallback). */
  vaultDescription: string;
  self: {
    deviceId: DeviceId;
    displayName: string;
    role: Role | 'pending' | 'none';
    capabilities: Capability[];
  };
  group?: LocalGroupConfig;
  settings?: GroupSettings;
  members: MemberView[];
  joinRequests: JoinRequestView[];
  counts: TreeCounts;
  capacity: {
    contributed: number;
    used: number;
    usable: number;
    onlineContributed: number;
    replicationFactor: number;
  };
  health: ReplicationHealth;
  storage?: StoreUsage;
  peers: PeerSummary;
  activity: ActivityItem[];
  ui: UiSettings;
}

export interface AppInfo {
  appVersion: string;
  platform: string;
  configured: boolean;
  deviceName: string;
  vaultDescription: string;
}

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'restarting' | 'not-available' | 'error' | 'unsupported';
  version?: string;
  percent?: number;
  message?: string;
}

export interface StorageVolume {
  root: string;
  totalBytes: number;
  freeBytes: number;
}

export interface CreateGroupParams {
  groupName: string;
  displayName: string;
  storageRoot: string;
  contributionBytes: number;
  rendezvous?: string;
}

export interface InvitePreview { driveName: string; pcName: string; role: 'admin' | 'editor' | 'viewer'; expiresAt: number; expired: boolean; }

export interface JoinParams {
  invite: string;
  displayName: string;
  storageRoot: string;
  contributionBytes: number;
}

export type FileListResult = { path: string; entries: FileEntry[] };

export type FileEntry = {
  nodeId: string;
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size: number;
  createdAt: number;
  modifiedAt: number;
  createdByName: string;
  modifiedByName: string;
  availability: 'available' | 'local' | 'syncing' | 'pending' | 'unavailable';
  copies: number;
  hasConflict: boolean;
  lockedBy?: string;
  versionCount: number;
  childCount?: number;
  deletedAt?: number;
  deletedByName?: string;
};

/** One local import tracked by the desktop app itself (see main/runtime.ts). */
export interface LocalTransfer extends TransferProgress {
  basis: 'local-import' | 'core';
}

export interface Result<T> {
  ok: true;
  data: T;
}
export type IpcResult<T> = Result<T> | { ok: false; error: string };

/** Conflict record as the app surfaces it (author names resolved). */
export interface ConflictView {
  nodeId: string;
  path: string;
  versions: Array<{ id: string; size: number; createdAt: number; authorName: string }>;
}

/** Version record as the app surfaces it (author names resolved). */
export interface VersionView {
  id: string;
  size: number;
  createdAt: number;
  authorName: string;
  contentHash: string;
}

/** Functions exposed to the renderer over the context bridge. */
export interface HelixBridge {
  // app
  info: () => Promise<IpcResult<AppInfo>>;
  quit: () => Promise<IpcResult<null>>;
  updateStatus: () => Promise<IpcResult<UpdateStatus>>;
  checkForUpdates: () => Promise<IpcResult<UpdateStatus>>;
  downloadUpdate: () => Promise<IpcResult<null>>;
  cancelUpdateDownload: () => Promise<IpcResult<null>>;
  installUpdate: () => Promise<IpcResult<null>>;
  onUpdateStatus: (listener: (status: UpdateStatus) => void) => () => void;
  consumeInvite: () => Promise<IpcResult<string | null>>;
  listDrives: () => Promise<IpcResult<Array<{ groupId: string; name: string; active: boolean; role: string }>>>;
  selectDrive: (groupId: string) => Promise<IpcResult<null>>;
  renameDrive: (groupId: string, name: string) => Promise<IpcResult<null>>;
  removeDrive: (groupId: string) => Promise<IpcResult<null>>;

  // dialogs
  pickStorageDir: () => Promise<IpcResult<string | null>>;
  pickFiles: () => Promise<IpcResult<string[]>>;

  // onboarding
  createGroup: (params: CreateGroupParams) => Promise<IpcResult<null>>;
  previewInvite: (code: string) => Promise<IpcResult<InvitePreview>>;
  joinGroup: (
    params: JoinParams,
  ) => Promise<IpcResult<{ status: 'pending' | 'joined'; message: string }>>;
  leaveGroup: (deleteLocalData: boolean) => Promise<IpcResult<null>>;

  // dashboard
  snapshot: () => Promise<IpcResult<GroupSnapshot>>;
  updateGroupSettings: (patch: Partial<GroupSettings>) => Promise<IpcResult<null>>;

  // members
  createInvite: (role: 'admin' | 'editor' | 'viewer', ttlHours: number) => Promise<IpcResult<string>>;
  setRole: (deviceId: string, role: 'admin' | 'editor' | 'viewer') => Promise<IpcResult<null>>;
  removeMember: (deviceId: string, reason?: string) => Promise<IpcResult<null>>;
  memberImpact: (deviceId: string) => Promise<IpcResult<{ chunks: number; bytes: number; files: string[] }>>;
  approveJoin: (deviceId: string) => Promise<IpcResult<null>>;
  declineJoin: (deviceId: string) => Promise<IpcResult<null>>;

  // files
  listFiles: (path: string) => Promise<IpcResult<FileEntry[]>>;
  searchFiles: (query: string) => Promise<IpcResult<FileEntry[]>>;
  mkdir: (parent: string, name: string) => Promise<IpcResult<FileEntry>>;
  createFile: (parent: string, name: string, content: string) => Promise<IpcResult<FileEntry>>;
  rename: (path: string, newName: string) => Promise<IpcResult<FileEntry>>;
  move: (path: string, destDir: string) => Promise<IpcResult<FileEntry>>;
  copyEntry: (path: string, destDir: string, newName: string) => Promise<IpcResult<FileEntry>>;
  deleteEntry: (path: string) => Promise<IpcResult<null>>;
  restore: (nodeId: string) => Promise<IpcResult<FileEntry>>;
  purge: (nodeId: string) => Promise<IpcResult<null>>;
  openFile: (path: string) => Promise<IpcResult<{ transferId: string }>>;
  addFiles: (dirPath: string, filePaths: string[]) => Promise<IpcResult<string[]>>;
  history: (nodeId: string) => Promise<IpcResult<VersionView[]>>;
  revert: (nodeId: string, versionId: string) => Promise<IpcResult<null>>;

  // conflicts / trash
  conflictList: () => Promise<IpcResult<ConflictView[]>>;
  resolveConflict: (
    nodeId: string,
    keep: string,
    mode: 'choose' | 'keepBoth',
  ) => Promise<IpcResult<null>>;
  trashList: () => Promise<IpcResult<FileEntry[]>>;

  // transfers
  transferList: () => Promise<IpcResult<LocalTransfer[]>>;
  pauseTransfer: (id: string) => Promise<IpcResult<boolean>>;
  resumeTransfer: (id: string) => Promise<IpcResult<boolean>>;
  cancelTransfer: (id: string) => Promise<IpcResult<boolean>>;

  // settings
  getSettings: () => Promise<IpcResult<{ ui: UiSettings; deviceName: string; vault: string }>>;
  updateUiSettings: (patch: Partial<UiSettings>) => Promise<IpcResult<{ ui: UiSettings }>>;
  renameSelf: (displayName: string) => Promise<IpcResult<null>>;
  updateConnection: (
    patch: { lanDiscovery?: boolean; discoveryPort?: number; rendezvous?: string },
  ) => Promise<IpcResult<null>>;

  // storage
  listStorageVolumes: () => Promise<IpcResult<StorageVolume[]>>;
  setStorageVolume: (root: string) => Promise<IpcResult<null>>;
  setContribution: (bytes: number, paused?: boolean) => Promise<IpcResult<null>>;
  setCacheLimit: (bytes: number) => Promise<IpcResult<null>>;
  withdraw: () => Promise<IpcResult<{ moved: number; stillHere: number }>>;
  drainAgain: () => Promise<IpcResult<{ moved: number; stillHere: number } | null>>;
  openStorageFolder: () => Promise<IpcResult<null>>;
  driveStatus: () => Promise<IpcResult<{ mounted: boolean; letter: string; service: string; engine: 'driver' | 'webdav' }>>;
  mountDrive: () => Promise<IpcResult<{ letter: string }>>;
  unmountDrive: () => Promise<IpcResult<null>>;
  openDrive: () => Promise<IpcResult<null>>;

  // events
  onEvent: (listener: (event: HelixEvent) => void) => () => void;
}
