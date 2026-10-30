import * as path from 'node:path';
import { BrowserWindow, Menu, nativeImage, shell } from 'electron';
import type { HelixEvent } from '../shared/types';
import { windowIconPng } from './icons';

/**
 * Window ownership.
 *
 * One main window in practice, but the runtime never hard-codes "the" window:
 * it asks this manager, so tray re-opens, notifications and dialogs keep
 * working even if the window was closed to tray or recreated.
 */

export interface WindowTarget {
  /** Push a typed event to every alive renderer. */
  send(channel: string, event: HelixEvent): void;
  focusMainWindow(): void;
  firstWindow(): BrowserWindow;
  visibleWindows(): BrowserWindow[];
  isFocused(): boolean;
}

let cachedIcon: Electron.NativeImage | null = null;

export function iconImage(): Electron.NativeImage {
  if (!cachedIcon) {
    cachedIcon = nativeImage.createFromBuffer(windowIconPng(128), { scaleFactor: 1 });
  }
  return cachedIcon;
}

export class WindowManager implements WindowTarget {
  private windows: BrowserWindow[] = [];
  private quitting = false;

  /**
   * Decides whether a close on the X button turns into "hide to tray".
   * Injected by index.ts from the member's settings.
   */
  hideToTray: () => boolean = () => true;

  requestQuit(): void {
    this.quitting = true;
  }

  main(): BrowserWindow | undefined {
    return this.windows[this.windows.length - 1];
  }

  private createMain(): BrowserWindow {
    const win = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: 980,
      minHeight: 640,
      show: false,
      backgroundColor: '#f3f4f7',
      title: 'Helix',
      autoHideMenuBar: true,
      icon: iconImage(),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });

    win.once('ready-to-show', () => win.show());

    // Keep the app single-purpose: no in-app navigation to other origins.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.includes('//localhost') && !url.includes('//127.0.0.1')) {
        event.preventDefault();
      }
    });
    win.on('close', (event) => {
      if (!this.quitting && this.hideToTray()) {
        event.preventDefault();
        // Keeping the node alive is deliberate: this PC's storage contribution
        // keeps serving friends while the window is hidden.
        win.hide();
        return;
      }
      this.windows = this.windows.filter((w) => w !== win);
    });
    this.windows.push(win);
    return win;
  }

  /** Load the renderer (dev server or packaged file). */
  load(devServerUrl: string | undefined): void {
    const win = this.main() ?? this.createMain();
    if (devServerUrl) {
      void win.loadURL(devServerUrl);
    } else {
      void win.loadFile(path.join(__dirname, '../renderer/index.html'));
    }
  }

  showMainWindow(): void {
    const win = this.main();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  focusMainWindow(): void {
    this.showMainWindow();
  }

  send(channel: string, event: HelixEvent): void {
    for (const win of this.windows) {
      if (!win.isDestroyed()) win.webContents.send(channel, event);
    }
  }

  isFocused(): boolean {
    return this.windows.some((w) => !w.isDestroyed() && w.isFocused() && w.isVisible());
  }

  firstWindow(): BrowserWindow {
    return this.main() && !this.main()!.isDestroyed() ? this.main()! : this.createMain();
  }

  visibleWindows(): BrowserWindow[] {
    return [...this.windows];
  }
}
