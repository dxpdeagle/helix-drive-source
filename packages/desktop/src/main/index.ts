import { app } from 'electron';
import { HelixRuntime } from './runtime';
import { WindowManager, type WindowTarget } from './window';
import { TrayController } from './tray';
import { registerIpc } from './ipc';
import type { HelixEvent } from '../shared/types';
import { initializeUpdater } from './updater';

/**
 * App entry. Responsibilities kept deliberately small:
 *  - one instance per Windows session
 *  - boot order: window first, node starting in parallel (the renderer shows
 *    its own loading state until the first snapshot arrives)
 *  - tray and notifications consume the same event stream the renderer gets
 *  - no silent system changes: the only OS effects this app performs are
 *    Electron dialogs, the login item on request, and the tray icon
 */

let windows: WindowManager | null = null;
let runtime: HelixRuntime | null = null;
let tray: TrayController | null = null;
let trayRefreshTimer: NodeJS.Timeout | undefined;
let pendingInvite = process.argv.find((arg) => arg.startsWith('helix://invite/')) ?? null;

function receiveInvite(url: string): void {
  if (!url.startsWith('helix://invite/')) return;
  pendingInvite = url;
  windows?.send('ev', { type: 'inviteReceived', data: { code: url } });
  windows?.showMainWindow();
}

function consumeInvite(): string | null {
  const invite = pendingInvite;
  pendingInvite = null;
  return invite;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

app.on('second-instance', (_event, commandLine) => {
  const invite = commandLine.find((arg) => arg.startsWith('helix://invite/'));
  if (invite) receiveInvite(invite);
  else {
    windows?.send('ev', { type: 'navigate', route: 'dashboard' });
    windows?.showMainWindow();
  }
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  receiveInvite(url);
});

if (process.defaultApp && process.argv[1]) {
  app.setAsDefaultProtocolClient('helix', process.execPath, [process.argv[1]]);
} else {
  app.setAsDefaultProtocolClient('helix');
}

app.whenReady().then(async () => {
  windows = new WindowManager();
  runtime = new HelixRuntime(eventTargetFor(windows), app.getVersion());
  tray = new TrayController(runtime, windows, () => app.quit());

  windows.hideToTray = () => runtime?.closeHidesToTray() ?? true;

  registerIpc(runtime, { trayRefresh: () => void tray?.refresh(), consumeInvite });
  initializeUpdater((status) => windows?.send('ev', { type: 'updateStatus', data: status }));

  windows.load(process.env['ELECTRON_RENDERER_URL']);

  // The tray shows up once the node has either started or failed: even a
  // failed start deserves a tray item with a Quit button.
  void runtime
    .info()
    .catch(() => undefined)
    .then(() => (tray ? tray.show() : undefined));
});

/** Wrap the window manager so runtime pushes also feed desktop notifications. */
function eventTargetFor(wm: WindowManager): WindowTarget {
  return {
    send: (channel: string, event: HelixEvent) => {
      wm.send(channel, event);
      maybeNotify(wm, event);
      if (event.type === 'state' && tray) {
        if (trayRefreshTimer) clearTimeout(trayRefreshTimer);
        trayRefreshTimer = setTimeout(() => {
          trayRefreshTimer = undefined;
          void tray?.refresh();
        }, 500);
      }
    },
    focusMainWindow: () => wm.focusMainWindow(),
    firstWindow: () => wm.firstWindow(),
    visibleWindows: () => wm.visibleWindows(),
    isFocused: () => wm.isFocused(),
  };
}

/**
 * Notifications. Focused-window suppression keeps the app from double-talking
 * (toast + in-app banner). Per-type rules mirror the member's preferences;
 * low-storage and offline-host alerts are filtered inside the core module
 * already, so anything that reaches an event here is worth surfacing.
 */
function maybeNotify(wm: WindowManager, event: HelixEvent): void {
  if (!runtime || wm.isFocused()) return;
  switch (event.type) {
    case 'joinRequest':
      runtime.showNotification('Helix', `${event.data.displayName} asked to join. Open Dashboard to approve or decline.`);
      break;
    case 'alert':
      runtime.showNotification('Helix', event.data.message);
      break;
    case 'notice':
      if (event.data.level === 'warn') {
        runtime.showNotification('Helix', event.data.message);
      }
      break;
    case 'conflict': {
      void (runtime as HelixRuntime)
        .snapshot()
        .then((snap) => {
          if (snap.ui.notifications.conflicts) {
            runtime?.showNotification(
              'Helix',
              'A file changed on two PCs at once. Open Conflicts to keep both versions.',
            );
          }
        })
        .catch(() => undefined);
      break;
    }
    default:
      break;
  }
}

let shutdownStarted = false;
let shutdownComplete = false;
app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;
  tray?.destroy();
  windows?.requestQuit();
  if (trayRefreshTimer) clearTimeout(trayRefreshTimer);
  trayRefreshTimer = undefined;
  void (async () => {
    try {
      await runtime?.shutdown();
    } catch (err) {
      console.error('[helix] shutdown failed', err);
    } finally {
      shutdownComplete = true;
      app.quit();
    }
  })();
});

app.on('quit', () => {
  if (trayRefreshTimer) clearTimeout(trayRefreshTimer);
  trayRefreshTimer = undefined;
  tray?.destroy();
});

app.on('window-all-closed', () => {
  // Helix is a storage node: the tray keeps it serving after the window
  // closes, so we only exit when the member asks for it or the member has
  // chosen "close means quit" in settings.
  if (!(runtime?.closeHidesToTray() ?? true)) app.quit();
});

process.on('uncaughtException', (err) => {
  console.error('[helix] uncaught exception', err);
});

