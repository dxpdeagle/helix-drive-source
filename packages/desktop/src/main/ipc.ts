import { ipcMain, app } from 'electron';
import type {
  CreateGroupParams,
  IpcResult,
  JoinParams,
  UiSettings,
} from '../shared/types';
import type { GroupSettings } from '@helix/core';
import type { HelixRuntime } from './runtime';
import { cancelUpdateDownload, checkForUpdates, currentUpdateStatus, downloadUpdate, installUpdate } from './updater';

/**
 * IPC registration.
 *
 * Every handler returns an `IpcResult` so the renderer never has to unwrap
 * native rejections, and every handler re-throws nothing: user-facing error
 * messages come from the core package's own error classes.
 */

function ok<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  return Promise.resolve()
    .then(work)
    // Renderer `expect()` requires a defined payload to distinguish success.
    // Normalize void main-process operations to null so they don't look like
    // generic failures after they have already committed their changes.
    .then((data) => ({ ok: true as const, data: (data === undefined ? null : data) as T }))
    .catch((err: unknown) => ({
      ok: false as const,
      error: err instanceof Error
        ? [err.message, (err as Error & { remedy?: string }).remedy].filter(Boolean).join(' ')
        : String(err),
    }));
}

export function registerIpc(
  runtime: HelixRuntime,
  hooks: {
    trayRefresh: () => void;
    consumeInvite: () => string | null;
  },
): void {
  // --- app ---------------------------------------------------------------
  ipcMain.handle('app:info', () => ok(() => runtime.info()));
  ipcMain.handle('app:consumeInvite', () => ok(() => hooks.consumeInvite()));
  ipcMain.handle('app:updateStatus', () => ok(() => currentUpdateStatus()));
  ipcMain.handle('app:checkForUpdates', () => ok(() => checkForUpdates()));
  ipcMain.handle('app:downloadUpdate', () => ok(() => downloadUpdate()));
  ipcMain.handle('app:cancelUpdateDownload', () => ok(() => cancelUpdateDownload()));
  ipcMain.handle('app:installUpdate', () => ok(() => installUpdate()));
  ipcMain.handle('app:versionNotesEnabled', () => ok(() => false));
  ipcMain.handle('app:quit', () => {
    hooks.trayRefresh();
    app.quit();
  });
  ipcMain.handle('drives:list', () => ok(() => runtime.listDrives()));
  ipcMain.handle('drives:select', (_e, groupId: string) => ok(() => runtime.selectDrive(groupId)));
  ipcMain.handle('drives:rename', (_e, groupId: string, name: string) => ok(() => runtime.renameDrive(groupId, name)));
  ipcMain.handle('drives:remove', (_e, groupId: string) => ok(() => runtime.removeDrive(groupId)));

  // --- native pickers ----------------------------------------------------
  ipcMain.handle('dialog:pickStorageDir', () => ok(() => runtime.pickStorageDirectory()));
  ipcMain.handle('dialog:pickFiles', () => ok(() => runtime.pickFilesToAdd()));

  // --- onboarding --------------------------------------------------------
  ipcMain.handle('onboard:createGroup', (_e, params: CreateGroupParams) =>
    ok(() => runtime.createGroup(params)),
  );
  ipcMain.handle('onboard:previewInvite', (_e, code: string) => ok(() => runtime.previewInvite(code)));
  ipcMain.handle('onboard:join', (_e, params: JoinParams) => ok(() => runtime.joinGroup(params)));
  ipcMain.handle('onboard:leaveGroup', (_e, deleteLocalData: boolean) =>
    ok(() => runtime.leaveGroup(deleteLocalData)),
  );

  // --- dashboard ---------------------------------------------------------
  ipcMain.handle('group:snapshot', () => ok(() => runtime.snapshot()));
  ipcMain.handle('group:updateSettings', (_e, patch: Partial<GroupSettings>) =>
    ok(() => runtime.updateGroupSettings(patch)),
  );

  // --- members -----------------------------------------------------------
  ipcMain.handle('members:createInvite', (_e, role, ttlHours: number) =>
    ok(() => runtime.createInvite(role, ttlHours)),
  );
  ipcMain.handle('members:setRole', (_e, deviceId: string, role) =>
    ok(() => runtime.setRole(deviceId, role)),
  );
  ipcMain.handle('members:remove', (_e, deviceId: string, reason?: string) =>
    ok(() => runtime.removeMember(deviceId, reason)),
  );
  ipcMain.handle('members:impact', (_e, deviceId: string) => ok(() => runtime.removalImpact(deviceId)));
  ipcMain.handle('join:approve', (_e, deviceId: string) => ok(() => runtime.approveJoin(deviceId)));
  ipcMain.handle('join:decline', (_e, deviceId: string) => ok(() => runtime.declineJoin(deviceId)));

  // --- files -------------------------------------------------------------
  ipcMain.handle('files:list', (_e, pathStr: string) => ok(() => runtime.listFiles(pathStr)));
  ipcMain.handle('files:search', (_e, query: string) => ok(() => runtime.searchFiles(query)));
  ipcMain.handle('files:mkdir', (_e, parent: string, name: string) =>
    ok(() => runtime.mkdir(parent, name)),
  );
  ipcMain.handle('files:create', (_e, parent: string, name: string, content: string) =>
    ok(() => runtime.createFile(parent, name, content)),
  );
  ipcMain.handle('files:rename', (_e, pathStr: string, newName: string) =>
    ok(() => runtime.rename(pathStr, newName)),
  );
  ipcMain.handle('files:move', (_e, pathStr: string, destDir: string) =>
    ok(() => runtime.move(pathStr, destDir)),
  );
  ipcMain.handle('files:copy', (_e, pathStr: string, destDir: string, newName: string) =>
    ok(() => runtime.copyEntry(pathStr, destDir, newName)),
  );
  ipcMain.handle('files:delete', (_e, pathStr: string) => ok(() => runtime.deleteFile(pathStr)));
  ipcMain.handle('files:restore', (_e, nodeId: string) => ok(() => runtime.restore(nodeId)));
  ipcMain.handle('files:purge', (_e, nodeId: string) => ok(() => runtime.purge(nodeId)));
  ipcMain.handle('files:open', (_e, pathStr: string) => ok(() => runtime.openFile(pathStr)));
  ipcMain.handle('files:add', (_e, dirPath: string, filePaths: string[]) =>
    ok(() => runtime.addFiles(dirPath, filePaths)),
  );
  ipcMain.handle('files:history', (_e, nodeId: string) => ok(() => runtime.history(nodeId)));
  ipcMain.handle('files:revert', (_e, nodeId: string, versionId: string) =>
    ok(() => runtime.revertTo(nodeId, versionId)),
  );

  // --- conflicts / trash -------------------------------------------------
  ipcMain.handle('conflicts:list', () => ok(() => runtime.conflictList()));
  ipcMain.handle('conflicts:resolve', (_e, nodeId: string, keep: string, mode) =>
    ok(() => runtime.resolveConflict(nodeId, keep, mode)),
  );
  ipcMain.handle('trash:list', () => ok(() => runtime.trashList()));

  // --- transfers ---------------------------------------------------------
  ipcMain.handle('transfers:list', () => ok(() => runtime.allTransfers()));
  ipcMain.handle('transfers:pause', (_e, id: string) => ok(() => runtime.pauseLocal(id)));
  ipcMain.handle('transfers:resume', (_e, id: string) => ok(() => runtime.resumeLocal(id)));
  ipcMain.handle('transfers:cancel', (_e, id: string) => ok(() => runtime.cancelLocal(id)));

  // --- settings ----------------------------------------------------------
  ipcMain.handle('settings:get', () => ok(() => runtime.getSettings()));
  ipcMain.handle('settings:updateUi', (_e, patch: Partial<UiSettings>) =>
    ok(() => runtime.updateUiSettings(patch)),
  );
  ipcMain.handle('settings:renameSelf', (_e, displayName: string) =>
    ok(() => runtime.renameSelf(displayName)),
  );
  ipcMain.handle('settings:updateConnection', (_e, patch) =>
    ok(() => runtime.updateConnectionSettings(patch)),
  );

  // --- storage -----------------------------------------------------------
  ipcMain.handle('storage:listVolumes', () => ok(() => runtime.listStorageVolumes()));
  ipcMain.handle('storage:setVolume', (_e, root: string) => ok(() => runtime.setStorageVolume(root)));
  ipcMain.handle('storage:setContribution', (_e, bytes: number, paused?: boolean) =>
    ok(() => runtime.setContribution(bytes, paused)),
  );
  ipcMain.handle('storage:setCacheLimit', (_e, bytes: number) =>
    ok(() => runtime.setCacheLimit(bytes)),
  );
  ipcMain.handle('storage:withdraw', () => ok(() => runtime.withdrawStorage()));
  ipcMain.handle('storage:drainAgain', () => ok(() => runtime.drainAgain()));
  ipcMain.handle('storage:openFolder', () => ok(() => runtime.openStorageFolder()));
  ipcMain.handle('drive:status', () => ok(() => runtime.driveStatus()));
  ipcMain.handle('drive:mount', () => ok(() => runtime.mountExplorerDrive()));
  ipcMain.handle('drive:unmount', () => ok(() => runtime.unmountExplorerDrive()));
  ipcMain.handle('drive:open', () => ok(() => runtime.openExplorerDrive()));
}
