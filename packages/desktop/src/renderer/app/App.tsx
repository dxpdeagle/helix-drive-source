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
import helixMark from '../assets/helix-mark.png';

const NAV: Array<{ route: Route; label: string }> = [
  { route: 'drives', label: 'Drives' },
  { route: 'dashboard', label: 'Dashboard' },
  { route: 'files', label: 'File Manager' },
  { route: 'transfers', label: 'Transfers' },
  { route: 'conflicts', label: 'Conflicts' },
  { route: 'trash', label: 'Trash' },
  { route: 'invite', label: 'Invite friends' },
  { route: 'settings', label: 'Settings' },
];

const TITLES: Record<Route, string> = {
  drives: 'Your drives',
  dashboard: 'Dashboard',
  files: 'File Manager',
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
  const [welcomeDismissed, setWelcomeDismissed] = useState(() => {
    try { return localStorage.getItem('helix-welcome-complete') === 'true'; }
    catch { return false; }
  });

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

  const pending = snapshot?.self.role === 'pending';
  if (phase === 'onboarding' && pending) {
    return (
      <>
        <Onboarding pending />
        <Toasts />
      </>
    );
  }

  if (phase === 'onboarding' && !welcomeDismissed) {
    const continueToDrives = () => {
      try { localStorage.setItem('helix-welcome-complete', 'true'); } catch { /* The in-memory choice still works. */ }
      setWelcomeDismissed(true);
      store.navigate('drives');
    };
    return (
      <>
        <Onboarding pending={false} onContinue={continueToDrives} />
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
      <div className="splash-mark-stage"><img className="splash-logo" src={helixMark} alt="HELIX" /></div>
      <div className="splash-loader"><span /><span /><span /></div>
      <span className="splash-caption">Starting Helix…</span>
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
  const visibleNav = snapshot?.configured ? NAV : NAV.filter((entry) => entry.route === 'drives');
  const [update, setUpdate] = useState<UpdateStatus>({ state: 'idle' });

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

  const cancelUpdate = async () => {
    try { await expect(api().cancelUpdateDownload()); }
    catch (error) { store.toast('error', error instanceof Error ? error.message : String(error)); }
  };

  const updateLabel = update.state === 'available'
    ? `Update ${update.version ?? 'available'}`
    : update.state === 'downloading'
      ? `Downloading ${Math.floor(update.percent ?? 0)}%`
      : update.state === 'downloaded'
        ? 'Restart to update'
        : update.state === 'checking'
          ? 'Checking updates…'
        : update.state === 'restarting'
          ? 'Restarting…'
          : update.state === 'error'
            ? 'Retry update check'
            : 'Check for updates';

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand" aria-label="HELIX">
          <img className="brand-mark brand-image" src={helixMark} alt="HELIX logo mark" />
        </div>
        <nav className="nav">
          {visibleNav.map((entry) => {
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
          <span className="topbar-brand">HELIX</span>
          <span className="topbar-brand-divider" aria-hidden="true" />
          <h1>{TITLES[route]}</h1>
          <div className="topbar-spacer" />
          {update.state !== 'unsupported' ? (
            <Button
              small
              variant={update.state === 'available' || update.state === 'downloaded' ? 'primary' : 'default'}
              busy={update.state === 'checking' || update.state === 'downloading' || update.state === 'restarting'}
              disabled={update.state === 'checking' || update.state === 'downloading' || update.state === 'restarting'}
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
          <UpdateStatusBanner update={update} onCancel={() => void cancelUpdate()} />
          <RouteView route={route} />
        </div>
      </div>
    </div>
  );
}

function UpdateStatusBanner({ update, onCancel }: { update: UpdateStatus; onCancel: () => void }): React.ReactElement | null {
  if (!['checking', 'available', 'downloading', 'downloaded', 'restarting', 'error'].includes(update.state)) return null;
  const percent = typeof update.percent === 'number' && Number.isFinite(update.percent)
    ? Math.min(100, Math.max(0, update.percent))
    : null;
  const label = update.state === 'checking'
    ? 'Checking for updates…'
    : update.state === 'available'
      ? update.message ?? `Helix ${update.version ? `${update.version} ` : ''}is ready to download.`
      : update.state === 'downloading'
        ? `Downloading Helix ${update.version ?? 'update'}${percent === null ? '…' : ` · ${Math.floor(percent)}%`}`
        : update.state === 'downloaded'
          ? `Helix ${update.version ? `${update.version} ` : ''}is downloaded and ready to restart.`
          : update.state === 'restarting'
            ? 'Restarting Helix to start the update installer…'
            : update.message ?? 'The update could not be completed. Try again.';
  const animated = ['checking', 'downloading', 'restarting'].includes(update.state);
  return (
    <section className={`update-banner${update.state === 'error' ? ' is-error' : ''}`} aria-live="polite" aria-atomic="true">
      <img className={`update-banner-mark${animated ? ' is-animated' : ''}`} src={helixMark} alt="" />
      <div className="update-banner-copy">
        <strong>{label}</strong>
        {update.state === 'available' ? <span>{update.message?.toLowerCase().includes('cancelled') ? 'You can try the download again whenever you are ready.' : 'Download begins when you choose Update.'}</span> : null}
        {update.state === 'downloaded' ? <span>The installer starts after Helix closes; Windows may show its own permission prompt.</span> : null}
        {update.state === 'downloading' && percent !== null ? (
          <div className="update-progress" role="progressbar" aria-label="Update download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(percent)}>
            <span style={{ width: `${percent}%` }} />
          </div>
        ) : null}
        {update.state === 'error' && /connection|network|reach the update service/i.test(update.message ?? '')
          ? <span>Updates need an internet connection. Your current Helix version will keep working.</span>
          : null}
      </div>
      {update.state === 'downloading' ? <Button small onClick={onCancel}>Cancel download</Button> : null}
    </section>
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
