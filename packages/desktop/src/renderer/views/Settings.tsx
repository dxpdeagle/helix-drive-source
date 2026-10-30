import React, { useEffect, useState } from 'react';
import type { GroupSnapshot, StorageVolume } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, parseSizeText } from '../format';
import { store } from '../state';
import { Button, Field, Modal, Notice, Toggle } from '../components/ui';

/**
 * Everything local to this PC plus the few group-wide knobs admins get.
 * Anything the current Helix build does not act on yet is labelled clearly,
 * saved anyway (it stays in the profile) and shown disabled - no dead looks.
 */
export function Settings({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const ui = snapshot.ui;
  const canManage = snapshot.self.capabilities.includes('manage_settings');
  const [leaveOpen, setLeaveOpen] = useState(false);

  return (
    <div className="view">
      <ProfileCard snapshot={snapshot} />
      <StorageCard snapshot={snapshot} />
      <AppearanceCard snapshot={snapshot} />
      <DriveCard snapshot={snapshot} />
      <ConnectionCard snapshot={snapshot} />
      {canManage ? <GroupCard snapshot={snapshot} /> : null}
      <section className="card">
        <h3 className="card-title">This app</h3>
        <div className="settings-row" style={{ borderBottom: 'none' }}>
          <div>
            <div className="name">Quit Helix</div>
            <div className="desc">Closes the window and stops the node. Group members can no longer fetch pieces this PC stores.</div>
          </div>
          <Button onClick={async () => {
            try {
              await expect(api().quit());
            } catch (err) {
              store.toast('error', err instanceof Error ? err.message : String(err));
            }
          }}>
            Quit
          </Button>
        </div>
      </section>
      <section className="card">
        <h3 className="card-title">Leaving the group</h3>
        {!canManage ? null : (
          <Notice tone="warn">
            You are an admin. Leaving can leave the group without admin access if other admins are
            absent; other admins can recover through signed endorsements.
          </Notice>
        )}
        <div className="row" style={{ marginTop: 10 }}>
          <Button variant="danger" onClick={() => setLeaveOpen(true)}>
            Leave group…
          </Button>
          <span className="muted">Helix {snapshot.appVersion} · {snapshot.platform} · keys in {snapshot.vaultDescription}</span>
        </div>
      </section>

      {leaveOpen ? <LeaveModal onClose={() => setLeaveOpen(false)} /> : null}
    </div>
  );
}

/* --- profile -------------------------------------------------------------- */

function ProfileCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const [name, setName] = useState(snapshot.self.displayName);
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();
  const changed = trimmed !== snapshot.self.displayName && trimmed.length > 0;

  const save = async () => {
    setBusy(true);
    try {
      await expect(api().renameSelf(trimmed));
      await store.refresh();
      store.toast('success', 'This PC now shows up as "' + trimmed + '".');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <h3 className="card-title">This PC</h3>
      <div className="row" style={{ alignItems: 'flex-end', gap: 10 }}>
        <Field label="Shown name" hint="Other members see this name next to every file change.">
          <input
            className="input"
            style={{ width: 280 }}
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Button variant="primary" disabled={!changed} busy={busy} onClick={() => void save()}>
          Save name
        </Button>
      </div>
      <p className="muted" style={{ marginTop: 8 }}>
        Private keys are protected with {snapshot.vaultDescription}. The storage folder itself only
        ever moves through the group settings decided at onboarding.
      </p>
    </section>
  );
}

/* --- storage -------------------------------------------------------------- */

function StorageCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const ui = snapshot.ui;
  const [cacheText, setCacheText] = useState(`${Math.round((snapshot.group?.cacheBytes ?? 0) / 1024 ** 3)}`);
  const [busy, setBusy] = useState(false);
  const [volumes, setVolumes] = useState<StorageVolume[]>([]);
  const activeRoot = volumeRoot(snapshot.group?.storageRoot ?? '');
  const [selectedVolume, setSelectedVolume] = useState(activeRoot);
  const cacheBytes = parseSizeText(cacheText);
  const expectedReservation = Math.max(0, (snapshot.group?.contributionBytes ?? 0) - (snapshot.storage?.pinnedBytes ?? 0));
  const reservationMissing = !snapshot.group?.contributionPaused && (snapshot.storage?.reservedBytes ?? 0) + 1024 ** 2 < expectedReservation;

  useEffect(() => {
    let mounted = true;
    void expect(api().listStorageVolumes()).then((items) => {
      if (!mounted) return;
      setVolumes(items);
      setSelectedVolume((current) => current || activeRoot || items[0]?.root || '');
    }).catch((err) => store.toast('error', err instanceof Error ? err.message : String(err)));
    return () => { mounted = false; };
  }, [activeRoot]);

  const saveCache = async () => {
    if (cacheBytes === null || cacheBytes < 0) {
      store.toast('error', 'Enter the cache size like 5 GB, or 0 for none.');
      return;
    }
    setBusy(true);
    try {
      await expect(api().setCacheLimit(cacheBytes));
      await store.refresh();
      store.toast('success', cacheBytes === 0 ? 'Copies of other members\u2019 files are no longer cached here.' : 'Cache limit saved.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const setParallel = async (value: number) => {
    try {
      await expect(api().updateUiSettings({ maxParallelTransfers: value }));
      await store.refresh();
      store.toast('success', `Up to ${value} transfers run in parallel.`);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const setStorageVolume = async () => {
    if (!selectedVolume) return;
    setBusy(true);
    try {
      await expect(api().setStorageVolume(selectedVolume));
      await store.refresh();
      store.toast('success', `Helix storage is now on ${selectedVolume}.`);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <h3 className="card-title">Storage on this PC</h3>
      <div className="row wrap" style={{ alignItems: 'flex-end', gap: 10 }}>
        <Field label="Storage volume" hint="Helix creates and manages its own folder on this drive. Moving is available only before this PC stores files or has active transfers.">
          <select className="input" style={{ minWidth: 220 }} value={selectedVolume} onChange={(e) => setSelectedVolume(e.target.value)}>
            {volumes.map((volume) => <option key={volume.root} value={volume.root}>{volume.root} · {bytesText(volume.freeBytes)} free</option>)}
          </select>
        </Field>
        <Button disabled={busy || !selectedVolume || selectedVolume === activeRoot} busy={busy} onClick={() => void setStorageVolume()}>
          Save storage volume
        </Button>
      </div>
      <p className="muted" style={{ marginTop: 6 }}>
        Current folder: {snapshot.group?.storageRoot ?? 'not set'}. This version supports one storage volume per Helix drive; selecting multiple local volumes is not available.
      </p>
      <p className="muted" style={{ marginTop: 0 }}>
        Physically reserved for this contribution: {bytesText(snapshot.storage?.reservedBytes ?? 0)}.
      </p>
      {reservationMissing ? (
        <Notice tone="warn">This app process has not reserved the full contribution on disk. Quit Helix completely and launch the updated app again before relying on the offered capacity.</Notice>
      ) : null}
      <div className="settings-row" style={{ borderBottom: '1px solid var(--line)', marginBottom: 12 }}>
        <div>
          <div className="name">Additional Helix drives</div>
          <div className="desc">Unavailable in this version: the local profile and core node currently manage one group per app.</div>
        </div>
        <Button disabled title="Multi-group support is not implemented in the core yet.">Not available</Button>
      </div>
      <div className="row" style={{ alignItems: 'flex-end', gap: 10 }}>
        <Field
          label="Cache for other members' files"
          hint="Extra space, beyond your contribution, used to keep copies of files you read. 0 turns caching off."
        >
          <input
            className="input"
            style={{ width: 130 }}
            value={cacheText}
            onChange={(e) => setCacheText(e.target.value)}
            placeholder="e.g. 5"
          />{' '}
          <span className="muted">GB</span>
        </Field>
        <Button disabled={busy} busy={busy} onClick={() => void saveCache()}>
          Save cache limit
        </Button>
      </div>
      <div className="settings-row" style={{ marginTop: 12 }}>
        <div>
          <div className="name">Parallel transfers</div>
          <div className="desc">How many chunk transfers with other PCs run at the same time.</div>
        </div>
        <select
          className="input"
          style={{ width: 90 }}
          value={ui.maxParallelTransfers}
          onChange={(e) => void setParallel(Number(e.target.value))}
        >
          {[1, 2, 3, 4, 6, 8].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </div>
      <BandwidthRows ui={snapshot.ui} />
    </section>
  );
}

function volumeRoot(storageRoot: string): string {
  return /^[A-Za-z]:\\/.test(storageRoot) ? storageRoot.slice(0, 3).toUpperCase() : '';
}

/** Saved-to-profile but not yet enforced by the core; shown as such. */
function BandwidthRows({ ui }: { ui: GroupSnapshot['ui'] }): React.ReactElement {
  const [up, setUp] = useState('');
  const [down, setDown] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const patch: { uploadLimitBytesPerSec?: number; downloadLimitBytesPerSec?: number } = {};
      if (up.trim().length > 0) {
        const parsed = parseRate(up);
        if (parsed === null) throw new Error('Write a speed like 2 MB/s, or clear the field for unlimited.');
        patch.uploadLimitBytesPerSec = parsed;
      }
      if (down.trim().length > 0) {
        const parsed = parseRate(down);
        if (parsed === null) throw new Error('Write a speed like 2 MB/s, or clear the field for unlimited.');
        patch.downloadLimitBytesPerSec = parsed;
      }
      if (Object.keys(patch).length === 0) {
        store.toast('info', 'Nothing to save. Clear a field to mean unlimited.');
        setBusy(false);
        return;
      }
      await expect(api().updateUiSettings(patch));
      await store.refresh();
      store.toast('info', 'Bandwidth limits saved to the profile. See the note below.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="settings-row" style={{ marginTop: 12 }}>
        <div>
          <div className="name">Upload / download speed limits</div>
          <div className="desc">Leave empty for unlimited. Example: 2 MB/s</div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <input
            className="input"
            style={{ width: 100 }}
            value={up}
            placeholder="Upload"
            onChange={(e) => setUp(e.target.value)}
          />
          <input
            className="input"
            style={{ width: 100 }}
            value={down}
            placeholder="Download"
            onChange={(e) => setDown(e.target.value)}
          />
          <Button small disabled={busy} busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
      <Notice tone="warn">
        Placeholder: speed limits are stored in the profile, but this build of Helix does not
        enforce them on transfers yet. Settings shown greyed-out elsewhere follow the same rule.
      </Notice>
      {ui.uploadLimitBytesPerSec > 0 || ui.downloadLimitBytesPerSec > 0 ? (
        <p className="muted" style={{ marginTop: 6 }}>
          Saved limits: upload {ui.uploadLimitBytesPerSec > 0 ? rateText(ui.uploadLimitBytesPerSec) : 'unlimited'} · download{' '}
          {ui.downloadLimitBytesPerSec > 0 ? rateText(ui.downloadLimitBytesPerSec) : 'unlimited'}
        </p>
      ) : null}
    </>
  );
}

function parseRate(text: string): number | null {
  const match = /^\s*([0-9]*\.?[0-9]+)\s*(b|kb|mb|gb)?\s*(?:\/\s*s(ec(?:ond)?)?)?\s*$/i.exec(text);
  if (!match) return null;
  const scale: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
  return Math.round(Number(match[1]) * (scale[(match[2] ?? 'kb').toLowerCase()] ?? 1024));
}

function rateText(bytesPerSec: number): string {
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let value = bytesPerSec;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

/* --- appearance & notifications ------------------------------------------- */

function AppearanceCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const ui = snapshot.ui;
  const patchUi = async (patch: { theme?: 'system' | 'light' | 'dark'; minimiseToTray?: boolean; launchAtLogin?: boolean }) => {
    try {
      await expect(api().updateUiSettings(patch));
      await store.refresh();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const patchNotify = async (key: keyof typeof ui.notifications, value: boolean) => {
    try {
      await expect(api().updateUiSettings({ notifications: { ...ui.notifications, [key]: value } }));
      await store.refresh();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="card">
      <h3 className="card-title">Look and behaviour</h3>
      <div className="settings-row">
        <div>
          <div className="name">Theme</div>
          <div className="desc">Light, dark, or follow Windows.</div>
        </div>
        <select
          className="input"
          style={{ width: 130 }}
          value={ui.theme}
          onChange={(e) => void patchUi({ theme: e.target.value as typeof ui.theme })}
        >
          <option value="system">Follow Windows</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </div>
      <RowToggle
        name="Close button hides to the tray"
        desc="Closing the window keeps Helix running in the notification area; use the tray icon or Quit to exit."
        on={ui.minimiseToTray}
        onChange={(v) => void patchUi({ minimiseToTray: v })}
      />
      <RowToggle
        name="Start Helix when Windows starts"
        desc="Uses the Windows startup list; turning it off removes the entry again."
        on={ui.launchAtLogin}
        onChange={(v) => void patchUi({ launchAtLogin: v })}
      />
      <h3 className="card-title" style={{ marginTop: 16 }}>
        Notifications
      </h3>
      <RowToggle name="File transfers" desc="Balloon when transfers finish or fail." on={ui.notifications.transfers} onChange={(v) => void patchNotify('transfers', v)} />
      <RowToggle name="Conflicts" desc="Balloon when two edits collide." on={ui.notifications.conflicts} onChange={(v) => void patchNotify('conflicts', v)} />
      <RowToggle name="Members go offline" desc="Balloon when a PC holding pieces goes offline." on={ui.notifications.offlineHosts} onChange={(v) => void patchNotify('offlineHosts', v)} />
      <RowToggle name="Storage almost full" desc="Balloon when the drive runs low on contributed capacity." on={ui.notifications.lowStorage} onChange={(v) => void patchNotify('lowStorage', v)} />
      <RowToggle name="Sync problems" desc="Balloon when background syncing fails." on={ui.notifications.syncFailures} onChange={(v) => void patchNotify('syncFailures', v)} />
    </section>
  );
}

function RowToggle({
  name,
  desc,
  on,
  onChange,
}: {
  name: string;
  desc: string;
  on: boolean;
  onChange: (v: boolean) => void;
}): React.ReactElement {
  return (
    <div className="settings-row">
      <div>
        <div className="name">{name}</div>
        <div className="desc">{desc}</div>
      </div>
      <Toggle label={name} on={on} onChange={onChange} />
    </div>
  );
}

/* --- Windows drive mapping ----------------------------------------------- */

function DriveCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const ui = snapshot.ui;
  const [letter, setLetter] = useState(ui.driveLetter);
  const [mountOnStart, setMountOnStart] = useState(ui.mountOnStart);
  const [status, setStatus] = useState<{ mounted: boolean; letter: string; service: string; engine: 'driver' | 'webdav' } | null>(null);
  const [busy, setBusy] = useState(false);
  const offered = snapshot.group?.contributionBytes ?? 0;
  const storedHere = snapshot.storage?.pinnedBytes ?? snapshot.members.find((member) => member.isSelf)?.storedBytes ?? 0;
  const groupFree = snapshot.capacity.usable;

  const refreshStatus = async () => {
    try {
      setStatus(await expect(api().driveStatus()));
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refreshStatus();
  }, [ui.driveLetter]);

  const save = async () => {
    const normalized = letter.trim().toUpperCase().replace(/:?$/, ':');
    if (!/^[D-Z]:$/.test(normalized)) {
      store.toast('error', 'Choose an unused drive letter from D: to Z:.');
      return;
    }
    setBusy(true);
    try {
      await expect(api().updateUiSettings({ driveLetter: normalized, mountOnStart }));
      await store.refresh();
      setLetter(normalized);
      await refreshStatus();
      store.toast('success', 'Drive settings saved. Mount status is shown above.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const mount = async () => {
    setBusy(true);
    try {
      await expect(api().mountDrive());
      await refreshStatus();
      store.toast('success', `Helix is mounted as ${letter.trim().toUpperCase().replace(/:?$/, ':')}.`);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const unmount = async () => {
    setBusy(true);
    try {
      await expect(api().unmountDrive());
      await refreshStatus();
      store.toast('info', 'Helix drive disconnected from File Explorer.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <h3 className="card-title">
        Windows File Explorer drive
        <span className="aux">{status?.mounted ? `Mapped as ${status.letter}` : 'Not mounted'}</span>
      </h3>
      {snapshot.group ? (
        <div className="settings-row">
          <div>
            <div className="name">Storage behind this drive</div>
            <div className="desc">
              This PC offers <b>{bytesText(offered)}</b> to the group and stores <b>{bytesText(storedHere)}</b> for it
              right now; the group can accept <b>{bytesText(groupFree)}</b> more file content in total.{' '}
              {status?.engine === 'driver'
                ? "Explorer reads these numbers from Helix, so the drive's size and free space belong to the group."
                : "Windows draws this drive's capacity bar from this PC's local disk and ignores Helix's quota, so trust these numbers rather than that bar."}
            </div>
          </div>
        </div>
      ) : null}
      <div className="settings-row">
        <div>
          <div className="name">Mount on start</div>
          <div className="desc">
            Mount the shared group drive when Helix starts.
            {status?.engine === 'driver' ? ' Helix uses its bundled driver, so no Windows service is needed.' : ' The WebClient service must already be running.'}
          </div>
        </div>
        <Toggle label="Mount on start" on={mountOnStart} onChange={setMountOnStart} />
      </div>
      <div className="settings-row">
        <div>
          <div className="name">Drive letter</div>
          <div className="desc">Choose a free Windows drive letter.</div>
        </div>
        <input className="input" style={{ width: 90 }} value={letter} maxLength={2} onChange={(e) => setLetter(e.target.value.toUpperCase())} />
      </div>
      <div className="row wrap" style={{ marginTop: 12 }}>
        <Button variant="primary" busy={busy} onClick={() => void save()}>Save drive settings</Button>
        {status?.mounted ? (
          <Button disabled={busy} onClick={() => void unmount()}>Unmount</Button>
        ) : (
          <Button disabled={busy} onClick={() => void mount()}>Mount now</Button>
        )}
        <Button disabled={busy || !status?.mounted} onClick={() => void expect(api().openDrive()).catch((err) => store.toast('error', err instanceof Error ? err.message : String(err)))}>Open in Explorer</Button>
        <Button variant="subtle" onClick={() => store.navigate('files')}>Open in Helix Files</Button>
      </div>
      {!status?.mounted ? <Notice tone="warn">{status?.service ?? 'Checking the drive engine…'}</Notice> : null}
      {status?.mounted && status.engine === 'webdav' ? (
        <Notice tone="warn">
          Windows confirms the drive mapping, but its WebDAV redirector may still show an empty folder. If that happens, use <b>Open in Helix Files</b>; the app uses the same shared drive.
        </Notice>
      ) : null}
      {status?.mounted && status.engine === 'driver' ? (
        <Notice>{status.service}</Notice>
      ) : null}
      {status?.engine !== 'driver' ? (
        <p className="muted" style={{ marginTop: 8 }}>Windows may limit single-file WebDAV transfers to about 50 MB unless its system-wide limit is changed manually. Helix does not change that setting automatically.</p>
      ) : null}
    </section>
  );
}

/* --- connection ------------------------------------------------------------ */

function ConnectionCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const group = snapshot.group;
  const [lan, setLan] = useState(group?.lanDiscovery ?? true);
  const [port, setPort] = useState(String(group?.discoveryPort ?? 4001));
  const [rendezvous, setRendezvous] = useState(group?.rendezvous ?? '');
  const [busy, setBusy] = useState(false);
  const changed =
    group &&
    (lan !== group.lanDiscovery || port.trim() !== String(group.discoveryPort) || rendezvous.trim() !== (group.rendezvous ?? ''));

  const save = async () => {
    if (rendezvous.trim() && !validRendezvousAddress(rendezvous)) {
      store.toast('error', 'Enter host:port or a secure WebSocket URL ending in /relay.');
      return;
    }
    const portNumber = Number(port.trim() || 0);
    if (!Number.isFinite(portNumber) || (port.trim() && (portNumber < 1 || portNumber > 65535))) {
      store.toast('error', 'Discovery port must be a number between 1 and 65535.');
      return;
    }
    setBusy(true);
    try {
      await expect(
        api().updateConnection({
          lanDiscovery: lan,
          discoveryPort: portNumber || undefined,
          rendezvous: rendezvous.trim(),
        }),
      );
      await store.refresh();
      // The main process also pushes the "Restart Helix" notice.
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!group) return <></>;

  return (
    <section className="card">
      <h3 className="card-title">
        How this PC reaches members
        <span className="aux">changes apply after restarting Helix</span>
      </h3>
      <div className="settings-row">
        <div>
          <div className="name">LAN discovery</div>
          <div className="desc">Finding members on your local network automatically. Keep on unless your network forbids it.</div>
        </div>
        <Toggle label="LAN discovery" on={lan} onChange={(v) => setLan(v)} />
      </div>
      <div className="settings-row">
        <div>
          <div className="name">Discovery port</div>
          <div className="desc">UDP port for LAN discovery beacons.</div>
        </div>
        <input
          className="input"
          style={{ width: 110 }}
          value={port}
          inputMode="numeric"
          onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ''))}
        />
      </div>
      <div className="settings-row">
        <div style={{ maxWidth: 430 }}>
          <div className="name">Rendezvous/relay server (optional)</div>
          <div className="desc">Enter a TCP host:port or secure WebSocket URL ending in /relay. All group PCs need the same reachable relay.</div>
        </div>
        <input
          className="input"
          style={{ width: 240 }}
          value={rendezvous}
          placeholder="wss://helix-relay.onrender.com/relay"
          onChange={(e) => setRendezvous(e.target.value)}
        />
      </div>
      <p className="muted" style={{ marginTop: 8 }}>
        {changed
          ? 'Unsaved changes on this card.'
          : 'Saved: everything on this card lands in the local profile and is read when the node starts next.'}
      </p>
      <div className="row" style={{ marginTop: 8 }}>
        <Button variant="primary" disabled={!changed || busy} busy={busy} onClick={() => void save()}>
          Save connection settings
        </Button>
      </div>
    </section>
  );
}

/* --- group-wide (admins) --------------------------------------------------- */

function GroupCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const settings = snapshot.settings;
  const [replication, setReplication] = useState(String(settings?.replicationFactor ?? 2));
  const [retention, setRetention] = useState(String(settings?.trashRetentionDays ?? 30));
  const [busy, setBusy] = useState(false);
  if (!settings) return <></>;
  const permissions = settings.rolePermissions as unknown as Record<string, string[]>;

  const changed =
    Number(replication) !== settings.replicationFactor || Number(retention) !== settings.trashRetentionDays;

  const invalid =
    !Number.isFinite(Number(replication)) ||
    Number(replication) < 1 ||
    Number(replication) > 4 ||
    !Number.isInteger(Number(retention)) ||
    Number(retention) < 1 ||
    Number(retention) > 365;

  const save = async () => {
    setBusy(true);
    try {
      await expect(
        api().updateGroupSettings({
          replicationFactor: Number(replication),
          trashRetentionDays: Number(retention),
        }),
      );
      await store.refresh();
      store.toast('success', 'Group settings updated for every member.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <h3 className="card-title">
        Group-wide settings
        <span className="aux">admin</span>
      </h3>
      <div className="row" style={{ alignItems: 'flex-end', gap: 14 }}>
        <Field label="Copies of every file" hint="More copies survive more offline PCs; each copy takes space on member drives.">
          <select className="input" style={{ width: 90 }} value={replication} onChange={(e) => setReplication(e.target.value)}>
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                ×{n}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Trash kept for (days)" hint="After this long, deleted content is cleaned up at the next sweep.">
          <input
            className="input"
            style={{ width: 90 }}
            value={retention}
            inputMode="numeric"
            onChange={(e) => setRetention(e.target.value.replace(/[^0-9]/g, ''))}
          />
        </Field>
        <Button variant="primary" disabled={!changed || invalid || busy} busy={busy} onClick={() => void save()}>
          Save group settings
        </Button>
      </div>
      {invalid ? <p className="muted">Copies must be 1-4, retention 1-365 days.</p> : null}
      <h3 style={{ fontSize: 12.5, margin: '16px 0 4px' }}>What each role may do</h3>
      <ul className="list-flush">
        {['admin', 'editor', 'viewer'].map((role) =>
          permissions[role] ? (
            <li key={role}>
              <span style={{ fontWeight: 600, minWidth: 70 }}>{role}</span>
              <span className="muted" style={{ userSelect: 'text' }}>
                {permissions[role].join(' · ')}
              </span>
            </li>
          ) : null,
        )}
      </ul>
    </section>
  );
}

function validRendezvousAddress(value: string): boolean {
  const trimmed = value.trim();
  if (/^wss:\/\/[a-z0-9.-]+(?::\d{1,5})?\/relay$/i.test(trimmed)) return true;
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/i.exec(value.trim());
  if (!match) return false;
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/* --- leave group ------------------------------------------------------------ */

function LeaveModal({ onClose }: { onClose: () => void }): React.ReactElement {
  const [alsoDelete, setAlsoDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const leave = async () => {
    setBusy(true);
    try {
      await expect(api().leaveGroup(alsoDelete));
      store.toast('info', 'You left the group. Welcome back any time.');
      await store.refresh();
      onClose();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Leave the group?"
      sub="You keep your copy of the keys but stop storing or syncing. Your storage contribution stops immediately."
      onClose={onClose}
    >
      <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', padding: '8px 0' }}>
        <input
          type="checkbox"
          checked={alsoDelete}
          onChange={(e) => setAlsoDelete(e.target.checked)}
          style={{ accentColor: 'var(--accent)', marginTop: 2 }}
        />
        <span>
          <span style={{ fontWeight: 500 }}>Also erase this PC's group data</span>
          <span className="muted" style={{ display: 'block' }}>
            Deletes the local store and cache after telling the group. Choose this only once other members have copies of everything you want kept.
          </span>
        </span>
      </label>
      <Notice tone="warn">
        This cannot be undone from this PC. To join again later you will need a fresh invite.
      </Notice>
      <div className="actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="danger" busy={busy} onClick={() => void leave()}>
          {alsoDelete ? 'Leave and erase local data' : 'Leave group'}
        </Button>
      </div>
    </Modal>
  );
}
