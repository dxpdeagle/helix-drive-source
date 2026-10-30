import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { CancellationToken } from 'builder-util-runtime';
import type { UpdateStatus } from '../shared/types';

let status: UpdateStatus = { state: 'idle' };
let publish: ((next: UpdateStatus) => void) | undefined;
let checkRunning = false;
let downloadToken: CancellationToken | null = null;

function setStatus(next: UpdateStatus): void {
  status = next;
  publish?.(next);
}

function updateErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (/\b404\b/.test(message) && /github|releases\.atom|latest\.yml/i.test(message)) {
    return 'No public Helix release was found. Check that dxpdeagle/helix-drive has a published release.';
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|network/i.test(`${code} ${message}`)) {
    return 'Could not reach the update service. Check your internet connection, then try again.';
  }
  return message || 'Could not check for updates.';
}

export function currentUpdateStatus(): UpdateStatus {
  return status;
}

export function initializeUpdater(onStatus: (next: UpdateStatus) => void): void {
  publish = onStatus;
  if (!app.isPackaged) {
    setStatus({ state: 'unsupported', message: 'Updates are checked by installed Helix releases.' });
    return;
  }

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('checking-for-update', () => setStatus({ state: 'checking' }));
  autoUpdater.on('update-available', (info) =>
    setStatus({ state: 'available', version: info.version, message: `Helix ${info.version} is ready to download.` }),
  );
  autoUpdater.on('update-not-available', () =>
    setStatus({ state: 'not-available', message: 'Helix is up to date.' }),
  );
  autoUpdater.on('download-progress', (progress) =>
    setStatus({ state: 'downloading', version: status.version, percent: progress.percent }),
  );
  autoUpdater.on('update-downloaded', (info) =>
    setStatus({ state: 'downloaded', version: info.version, message: `Helix ${info.version} is downloaded.` }),
  );
  autoUpdater.on('update-cancelled', () => {
    setStatus({ state: 'available', version: status.version, message: 'Update download cancelled. You can retry when ready.' });
  });
  autoUpdater.on('error', (error) =>
    setStatus({ state: 'error', message: updateErrorMessage(error) }),
  );

  void checkForUpdates();
  const timer = setInterval(() => void checkForUpdates(), 6 * 60 * 60 * 1000);
  timer.unref();
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  if (!app.isPackaged) {
    setStatus({ state: 'unsupported', message: 'Updates are checked by installed Helix releases.' });
    return status;
  }
  if (checkRunning) return status;
  checkRunning = true;
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    setStatus({ state: 'error', message: updateErrorMessage(error) });
  } finally {
    checkRunning = false;
  }
  return status;
}

export async function downloadUpdate(): Promise<void> {
  if (status.state !== 'available') throw new Error('Check for an available update first.');
  if (downloadToken) return;
  const token = new CancellationToken();
  downloadToken = token;
  try {
    await autoUpdater.downloadUpdate(token);
  } catch (error) {
    if (token.cancelled) {
      setStatus({ state: 'available', version: status.version, message: 'Update download cancelled. You can retry when ready.' });
      return;
    }
    throw error;
  } finally {
    if (downloadToken === token) downloadToken = null;
  }
}

export function cancelUpdateDownload(): void {
  if (!downloadToken || status.state !== 'downloading') return;
  downloadToken.cancel();
  setStatus({ state: 'available', version: status.version, message: 'Cancelling update download…' });
}

export function installUpdate(): void {
  if (status.state !== 'downloaded') throw new Error('The update has not finished downloading.');
  setStatus({ state: 'restarting', version: status.version, message: 'Restarting Helix to start the update installer.' });
  try {
    autoUpdater.quitAndInstall(false, true);
  } catch (error) {
    setStatus({ state: 'downloaded', version: status.version, message: updateErrorMessage(error) });
    throw error;
  }
}
