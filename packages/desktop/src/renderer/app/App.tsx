import React, { useEffect, useState } from 'react';
import type { Route } from '../state';
import { store, useStore, connectionLabel } from '../state';
import { Button, Dot, EmptyState, Toasts } from '../components/ui';
import { IconGroup } from '../components/icons';
import { Onboarding } from '../views/Onboarding';
import { Dashboard, InvitePage } from '../views/Dashboard';
import { Files } from '../views/Files';
import { Transfers } from '../views/Transfers';
import { Conflicts } from '../views/Conflicts';
import { Trash } from '../views/Trash';
import { Settings } from '../views/Settings';
import { api, expect } from '../api';
import type { UpdateStatus } from '../../shared/types';
import { Drives } from '../views/Drives';

const NAV: Array<{ route: Route; label: string }> = [
  { route: 'drives', label: 'Drives' },
  { route: 'dashboard', label: 'Dashboard' },
  { route: 'files', label: 'Files' },
  { route: 'transfers', label: 'Transfers' },
  { route: 'conflicts', label: 'Conflicts' },
  { route: 'trash', label: 'Trash' },
  { route: 'invite', label: 'Invite friends' },
  { route: 'settings', label: 'Settings' },
];

const TITLES: Record<Route, string> = {
  drives: 'Your drives',
  dashboard: 'Dashboard',
  files: 'Shared drive',
  transfers: 'Transfers',
  conflicts: 'Conflicts',
  trash: 'Trash',
  invite: 'Invite friends',
  settings: 'Settings',
};

export function App(): React.ReactElement {
  const phase = useStore((s) => s.phase);
  const fatalError = useStore((s) => s.fatalError);
  const snapshot = useStore((s) => s.snapshot);

  useTheme(snapshot?.ui.theme ?? 'system');

  if (phase === 'booting') {
    return (
      <div className="center-screen splash-screen">
        <Splash />
      </div>
    );
  }

  if (phase === 'fatal') {
    return (
      <div className="center-screen">
        <div className="card" style={{ width: 460 }}>
          <h2 style={{ marginTop: 0 }}>Helix could not start</h2>
          <p style={{ color: 'var(--text-soft)', fontSize: 12.5 }}>{fatalError}</p>
          <Button variant="primary" onClick={() => location.reload()}>
            Try again
          </Button>
          <p style={{ color: 'var(--text-faint)', fontSize: 11.5 }}>
            If this keeps happening, check that the storage folder is reachable and not on a
            removed USB drive.
          </p>
        </div>
      </div>
    );
  }

  if (phase === 'onboarding') {
    const pending = snapshot?.self.role === 'pending';
    return (
      <>
        <Onboarding pending={pending} />
        <Toasts />
      </>
    );
  }

  return (
    <>
      <Shell />
      <Toasts />
    </>
  );
}

function Splash() {
  return (
    <div className="splash-content">
      <img className="splash-logo" src="/helix-logo.png" alt="HELIX" />
      <div className="splash-loader"><span /><span /><span /></div>
      <span className="splash-caption">Starting HELIX</span>
    </div>
  );
}

function Shell(): React.ReactElement {
  const route = useStore((s) => s.route);
  const snapshot = useStore((s) => s.snapshot);
  const transfers = useStore((s) => s.transfers);
  const counts = snapshot?.counts;
  const activeTransfers = [...transfers.values()].filter((t) => t.state === 'active' || t.state === 'paused').length;
  const conn = connectionLabel(snapshot);
  const joinCount = snapshot?.joinRequests.length ?? 0;
  const [update, setUpdate] = useState<UpdateStatus>({ state: 'checking' });

  useEffect(() => {
    const unsubscribe = api().onUpdateStatus(setUpdate);
    void api().updateStatus().then((result) => {
      if (result.ok && result.data) setUpdate(result.data);
    });
    return unsubscribe;
  }, []);

  const updateAction = async () => {
    try {
      if (update.state === 'available') await expect(api().downloadUpdate());
      else if (update.state === 'downloaded') await expect(api().installUpdate());
      else setUpdate(await expect(api().checkForUpdates()));
    } catch (error) {
      store.toast('error', error instanceof Error ? error.message : String(error));
    }
  };

  const updateLabel = update.state === 'available'
    ? `Update ${update.version ?? 'available'}`
    : update.state === 'downloading'
      ? `Downloading ${Math.floor(update.percent ?? 0)}%`
      : update.state === 'downloaded'
        ? 'Restart to update'
        : update.state === 'checking'
          ? 'Checking updates…'
          : update.state === 'error'
            ? 'Retry update check'
            : 'Check for updates';

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-mark brand-image" src="/helix-mark.png" alt="" />
          <span className="brand-name">Helix</span>
        </div>
        <nav className="nav">
          {NAV.map((entry) => {
            let badge: React.ReactNode;
            if (entry.route === 'transfers' && activeTransfers > 0) {
              badge = <span className="nav-badge neutral">{activeTransfers}</span>;
            } else if (entry.route === 'conflicts' && (counts?.conflictCount ?? 0) > 0) {
              badge = <span className="nav-badge">{counts!.conflictCount}</span>;
            } else if (entry.route === 'dashboard' && joinCount > 0) {
              badge = <span className="nav-badge neutral">{joinCount}</span>;
            } else {
              badge = null;
            }
            return (
              <button
                key={entry.route}
                className={`nav-item${route === entry.route ? ' active' : ''}`}
                onClick={() => store.navigate(entry.route)}
              >
                {entry.label}
                {badge}
              </button>
            );
          })}
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-group">{snapshot?.group?.groupName ?? 'Not in a group'}</div>
          <div className="sidebar-meta">
            {snapshot ? `Signed in as ${snapshot.self.displayName}` : ''}
            <br />
            Helix {snapshot?.appVersion ?? ''}
          </div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <h1>{TITLES[route]}</h1>
          <div className="topbar-spacer" />
          {update.state !== 'unsupported' ? (
            <Button
              small
              variant={update.state === 'available' || update.state === 'downloaded' ? 'primary' : 'default'}
              busy={update.state === 'checking' || update.state === 'downloading'}
              disabled={update.state === 'checking' || update.state === 'downloading'}
              title={update.message}
              onClick={() => void updateAction()}
            >
              {updateLabel}
            </Button>
          ) : null}
          <span className="bar-chip">
            <Dot tone={conn.tone} pulse={conn.tone === 'warn'} />
            {conn.label}
          </span>
        </header>
        <div className="content">
          <RouteView route={route} />
        </div>
      </div>
    </div>
  );
}

function RouteView({ route }: { route: Route }) {
  const snapshot = useStore((s) => s.snapshot);
  if (route === 'drives') return <Drives />;
  if (!snapshot) {
    return (
      <div className="view">
        <EmptyState icon={<IconGroup size={26} />} title="Waiting for the group snapshot" />
      </div>
    );
  }
  switch (route) {
    case 'dashboard':
      return <Dashboard snapshot={snapshot} />;
    case 'files':
      return <Files snapshot={snapshot} />;
    case 'transfers':
      return <Transfers />;
    case 'conflicts':
      return <Conflicts />;
    case 'trash':
      return <Trash snapshot={snapshot} />;
    case 'invite':
      return <InvitePage snapshot={snapshot} />;
    case 'settings':
      return <Settings snapshot={snapshot} />;
    default:
      return null;
  }
}

function useTheme(theme: 'system' | 'light' | 'dark') {
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const useDark = theme === 'dark' || (theme === 'system' && media.matches);
      document.documentElement.dataset.theme = useDark ? 'dark' : 'light';
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
}
