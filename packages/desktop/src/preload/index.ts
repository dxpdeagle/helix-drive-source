import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppInfo,
  ConflictView,
  CreateGroupParams,
  FileEntry,
  GroupSnapshot,
  HelixBridge,
  JoinParams,
  InvitePreview,
  LocalTransfer,
  StorageVolume,
  UiSettings,
  VersionView,
  UpdateStatus,
} from '../shared/types';
import type { IpcResult, GroupSettings } from '../shared/types';

/**
 * The `window.helix` bridge.
 *
 * The renderer runs sandboxed with no Node access, and it only ever talks to
 * the app through this explicit list of calls. Channels are pinned by the
 * functions below - the renderer cannot name an arbitrary channel, and every
 * result is an `IpcResult` instead of a thrown native rejection.
 */

function call<T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<T>>;
}

const api: HelixBridge = {
  // app
  info: () => call<AppInfo>('app:info'),
  quit: () => call<null>('app:quit'),
  updateStatus: () => call<UpdateStatus>('app:updateStatus'),
  consumeInvite: () => call<string | null>('app:consumeInvite'),
  listDrives: () => call<Array<{ groupId: string; name: string; active: boolean; role: string }>>('drives:list'),
  selectDrive: (groupId) => call<null>('drives:select', groupId),
  renameDrive: (groupId, name) => call<null>('drives:rename', groupId, name),
  removeDrive: (groupId) => call<null>('drives:remove', groupId),
  checkForUpdates: () => call<UpdateStatus>('app:checkForUpdates'),
  downloadUpdate: () => call<null>('app:downloadUpdate'),
  cancelUpdateDownload: () => call<null>('app:cancelUpdateDownload'),
  installUpdate: () => call<null>('app:installUpdate'),
  onUpdateStatus: (listener) => {
    const wrapped = (_e: unknown, payload: unknown) => {
      const event = payload as { type?: string; data?: UpdateStatus };
      if (event.type === 'updateStatus' && event.data) listener(event.data);
    };
    ipcRenderer.on('ev', wrapped);
    return () => ipcRenderer.removeListener('ev', wrapped);
  },

  // dialogs
  pickStorageDir: () => call<string | null>('dialog:pickStorageDir'),
  pickFiles: () => call<string[]>('dialog:pickFiles'),

  // onboarding
  createGroup: (params: CreateGroupParams) => call<null>('onboard:createGroup', params),
  previewInvite: (code) => call<InvitePreview>('onboard:previewInvite', code),
  joinGroup: (params: JoinParams) =>
    call<{ status: 'pending' | 'joined'; message: string }>('onboard:join', params),
  leaveGroup: (deleteLocalData: boolean) => call<null>('onboard:leaveGroup', deleteLocalData),

  // dashboard
  snapshot: () => call<GroupSnapshot>('group:snapshot'),
  updateGroupSettings: (patch: Partial<GroupSettings>) =>
    call<null>('group:updateSettings', patch),

  // members
  createInvite: (role, ttlHours) => call<string>('members:createInvite', role, ttlHours),
  setRole: (deviceId, role) => call<null>('members:setRole', deviceId, role),
  removeMember: (deviceId, reason) => call<null>('members:remove', deviceId, reason),
  memberImpact: (deviceId) =>
    call<{ chunks: number; bytes: number; files: string[] }>('members:impact', deviceId),
  approveJoin: (deviceId) => call<null>('join:approve', deviceId),
  declineJoin: (deviceId) => call<null>('join:decline', deviceId),

  // files
  listFiles: (path) => call<FileEntry[]>('files:list', path),
  searchFiles: (query) => call<FileEntry[]>('files:search', query),
  mkdir: (parent, name) => call<FileEntry>('files:mkdir', parent, name),
  createFile: (parent, name, content) => call<FileEntry>('files:create', parent, name, content),
  rename: (path, newName) => call<FileEntry>('files:rename', path, newName),
  move: (path, destDir) => call<FileEntry>('files:move', path, destDir),
  copyEntry: (path, destDir, newName) => call<FileEntry>('files:copy', path, destDir, newName),
  deleteEntry: (path) => call<null>('files:delete', path),
  restore: (nodeId) => call<FileEntry>('files:restore', nodeId),
  purge: (nodeId) => call<null>('files:purge', nodeId),
  openFile: (path) => call<{ transferId: string }>('files:open', path),
  addFiles: (dirPath, filePaths) => call<string[]>('files:add', dirPath, filePaths),
  history: (nodeId) => call<VersionView[]>('files:history', nodeId),
  revert: (nodeId, versionId) => call<null>('files:revert', nodeId, versionId),

  // conflicts / trash
  conflictList: () => call<ConflictView[]>('conflicts:list'),
  resolveConflict: (nodeId, keep, mode) => call<null>('conflicts:resolve', nodeId, keep, mode),
  trashList: () => call<FileEntry[]>('trash:list'),

  // transfers
  transferList: () => call<LocalTransfer[]>('transfers:list'),
  pauseTransfer: (id) => call<boolean>('transfers:pause', id),
  resumeTransfer: (id) => call<boolean>('transfers:resume', id),
  cancelTransfer: (id) => call<boolean>('transfers:cancel', id),

  // settings
  getSettings: () =>
    call<{ ui: UiSettings; deviceName: string; vault: string }>('settings:get'),
  updateUiSettings: (patch: Partial<UiSettings>) =>
    call<{ ui: UiSettings }>('settings:updateUi', patch),
  renameSelf: (displayName: string) => call<null>('settings:renameSelf', displayName),
  updateConnection: (patch) => call<null>('settings:updateConnection', patch),

  // storage
  listStorageVolumes: () => call<StorageVolume[]>('storage:listVolumes'),
  setStorageVolume: (root) => call<null>('storage:setVolume', root),
  setContribution: (bytes, paused) => call<null>('storage:setContribution', bytes, paused),
  setCacheLimit: (bytes) => call<null>('storage:setCacheLimit', bytes),
  withdraw: () => call<{ moved: number; stillHere: number }>('storage:withdraw'),
  drainAgain: () => call<{ moved: number; stillHere: number } | null>('storage:drainAgain'),
  openStorageFolder: () => call<null>('storage:openFolder'),
  driveStatus: () => call<{ mounted: boolean; letter: string; service: string; engine: 'driver' | 'webdav' }>('drive:status'),
  mountDrive: () => call<{ letter: string }>('drive:mount'),
  unmountDrive: () => call<null>('drive:unmount'),
  openDrive: () => call<null>('drive:open'),

  // events
  onEvent: (listener) => {
    const wrapped = (_e: unknown, payload: unknown) => listener(payload as never);
    ipcRenderer.on('ev', wrapped);
    return () => ipcRenderer.removeListener('ev', wrapped);
  },
};

contextBridge.exposeInMainWorld('helix', api);
