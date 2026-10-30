import { useSyncExternalStore } from 'react';
import type { GroupSnapshot, HelixEvent, LocalTransfer } from '../shared/types';
import { api, expect } from './api';

export type Route = 'dashboard' | 'files' | 'transfers' | 'conflicts' | 'trash' | 'invite' | 'settings';

export interface Toast {
  id: number;
  kind: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

export type Phase = 'booting' | 'onboarding' | 'ready' | 'fatal';

interface HelixState {
  phase: Phase;
  /** Set when the node itself could not start (disk, permissions, ...). */
  fatalError: string | null;
  snapshot: GroupSnapshot | null;
  transfers: Map<string, LocalTransfer>;
  route: Route;
  path: string;
  toasts: Toast[];
}

/**
 * The renderer's one store: a snapshot mirror fed by IPC responses plus the
 * single event channel. Deriving phase from the snapshot means startup,
 * pending-join and ready states cannot drift apart.
 */
class HelixStore {
  private state: HelixState = {
    phase: 'booting',
    fatalError: null,
    snapshot: null,
    transfers: new Map(),
    route: 'dashboard',
    path: '/',
    toasts: [],
  };
  private listeners = new Set<() => void>();
  private toastSeq = 1;
  private unplug?: () => void;
  private started = false;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.wire();
    return () => {
      this.listeners.delete(listener);
      this.unshift();
    };
  };

  getSnapshot = (): HelixState => this.state;

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private set(patch: Partial<HelixState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  /** Re-derive phase from the latest snapshot facts. */
  private reconcile(snapshot: GroupSnapshot): void {
    const ready = snapshot.configured && snapshot.self.role !== 'none';
    let phase: HelixState['phase'];
    if (snapshot.configured && snapshot.self.role === 'pending') phase = 'onboarding';
    else if (snapshot.configured) phase = 'ready';
    else phase = 'onboarding';
    void ready;
    this.set({ snapshot, phase, fatalError: null });
  }

  async boot(): Promise<void> {
    try {
      const snapshot = await expect(api().snapshot());
      this.reconcile(snapshot);
    } catch (err) {
      this.set({ phase: 'fatal', fatalError: err instanceof Error ? err.message : String(err) });
    }
  }

  async refresh(): Promise<void> {
    if (this.state.phase === 'fatal') return;
    try {
      const snapshot = await expect(api().snapshot());
      this.reconcile(snapshot);
    } catch (err) {
      // A one-off failure (node busy) keeps the current UI; toasts explain.
      this.toast('error', err instanceof Error ? err.message : String(err));
    }
    try {
      const list = await expect(api().transferList());
      const next = new Map<string, LocalTransfer>(this.state.transfers);
      for (const item of list) next.set(item.id, item);
      this.set({ transfers: next });
    } catch {
      // Transfer list is best-effort; the event stream keeps it fresh.
    }
  }

  navigate(route: Route): void {
    this.set({ route });
  }

  setPath(path: string): void {
    this.set({ path });
  }

  toast(kind: Toast['kind'], text: string): void {
    const id = this.toastSeq++;
    const next = [...this.state.toasts, { id, kind, text }].slice(-4);
    this.set({ toasts: next });
    setTimeout(() => this.dismissToast(id), kind === 'error' ? 9_000 : 5_500);
  }

  dismissToast(id: number): void {
    this.set({ toasts: this.state.toasts.filter((t) => t.id !== id) });
  }

  markTransfer(item: LocalTransfer): void {
    const next = new Map(this.state.transfers);
    next.set(item.id, item);
    const now = Date.now();
    for (const [id, old] of next) {
      if ((old.state === 'done' && now - old.updatedAt > 20_000) || (old.state === 'failed' && now - old.updatedAt > 70_000)) {
        next.delete(id);
      }
    }
    this.set({ transfers: next });
  }

  private wire(): void {
    if (this.started) return;
    this.started = true;
    const off = api().onEvent((event) => this.onEvent(event));
    this.unplug = off;
    void this.boot();
    setInterval(() => void this.refresh(), 8_000);
  }

  private unshift(): void {
    this.unplug?.();
    this.unplug = undefined;
    this.started = false;
  }

  private onEvent(event: HelixEvent): void {
    switch (event.type) {
      case 'state':
      case 'peers':
      case 'conflict':
      case 'ready':
        void this.refresh();
        break;
      case 'joinRequest':
        this.toast('info', `${event.data.displayName} asked to join. Review the request on Dashboard.`);
        void this.refresh();
        break;
      case 'transfer':
        this.markTransfer(event.data);
        break;
      case 'notice': {
        const kind = event.data.level === 'warn' ? 'warn' : 'info';
        this.toast(kind, event.data.message);
        break;
      }
      case 'alert':
        this.toast('error', event.data.message);
        break;
      case 'navigate': {
        const route = event.route as Route;
        if (['dashboard', 'files', 'transfers', 'conflicts', 'trash', 'invite', 'settings'].includes(route)) {
          this.navigate(route);
        }
        break;
      }
      default:
        break;
    }
  }
}

export const store = new HelixStore();

export function useStore<T>(selector: (state: HelixState) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()), () =>
    selector(store.getSnapshot()),
  );
}

export function connectionLabel(snapshot: GroupSnapshot | null): { label: string; tone: 'good' | 'warn' | 'off' } {
  if (!snapshot || !snapshot.configured) return { label: 'Not connected', tone: 'off' };
  const { peers, group } = snapshot;
  if (peers.onlineCount <= 1) {
    return {
      label: group?.rendezvous ? 'Others offline' : 'LAN searches ongoing',
      tone: peers.totalMembers <= 1 ? 'warn' : 'warn',
    };
  }
  const via =
    peers.lan > 0 ? `LAN x${peers.lan}` : peers.direct > 0 ? `Direct x${peers.direct}` : `Relay x${peers.relay}`;
  return { label: `${peers.onlineCount} online - ${via}`, tone: 'good' };
}
