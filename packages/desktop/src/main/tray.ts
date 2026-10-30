import { Menu, nativeImage, Tray } from 'electron';
import type { HelixRuntime } from './runtime';
import type { WindowManager } from './window';
import { trayIconPng } from './icons';

/**
 * The system tray.
 *
 * Helix is a storage node for other people, so closing the window must not
 * close the node. The tray shows the app is still running and gives one-tap
 * access to the storage contribution toggle - the action people most often
 * need while files keep syncing in the background.
 */
export class TrayController {
  private tray: Tray | null = null;

  constructor(
    private readonly runtime: HelixRuntime,
    private readonly windows: WindowManager,
    private readonly onAction: (action: 'quit') => void,
  ) {}

  async show(): Promise<void> {
    if (process.platform !== 'win32') return;
    const icon = nativeImage.createFromBuffer(trayIconPng(32), { scaleFactor: 1 });
    if (!this.tray) {
      this.tray = new Tray(icon);
      this.tray.on('click', () => this.openApp());
    } else {
      this.tray.setImage(icon);
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.tray) return;
    try {
      const snap = await this.runtime.snapshot();
      const group = snap.group;
      this.tray.setToolTip(
        !snap.configured || !group
          ? 'Helix\nNot in a group yet'
          : `Helix\n${group.groupName} - ${formatBytes(snap.storage?.pinnedBytes ?? 0)} of ${formatBytes(group.contributionBytes)} stored${group.contributionPaused ? ' - paused' : ''}`,
      );
      const menu = Menu.buildFromTemplate([
        { label: 'Open Helix', click: () => this.openApp() },
        { type: 'separator' },
        group
          ? {
              label: group.contributionPaused
                ? 'Resume storage contribution'
                : 'Pause storage contribution',
              click: () => void this.togglePaused(group.contributionPaused),
            }
          : { label: 'Join a group to start contributing storage', enabled: false as boolean },
        { type: 'separator' },
        ...(group
          ? [
              {
                label: 'Open my storage folder',
                click: () => void this.runtime.openStorageFolder().catch(() => undefined),
              },
              { type: 'separator' as const },
            ]
          : []),
        {
          label: 'Quit Helix and disconnect drive',
          click: () => this.onAction('quit'),
        },
      ]);
      this.tray.setContextMenu(menu);
    } catch {
      // Startup errors must not kill the tray; the base menu still works.
    }
  }

  private async togglePaused(currentlyPaused: boolean): Promise<void> {
    try {
      const snap = await this.runtime.snapshot();
      const bytes = snap.group?.contributionBytes ?? 0;
      await this.runtime.setContribution(bytes, !currentlyPaused);
    } catch {
      // The next refresh reflects the real state; nothing to report here.
    }
    await this.refresh();
  }

  private openApp(): void {
    this.windows.send('ev', { type: 'navigate', route: 'dashboard' });
    this.windows.showMainWindow();
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** index;
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}
