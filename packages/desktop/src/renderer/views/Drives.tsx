import React, { useEffect, useState } from 'react';
import { api, expect } from '../api';
import { store } from '../state';
import { Button, ConfirmModal, Field, Notice } from '../components/ui';
import { IconSearch } from '../components/icons';
import helixMark from '../assets/helix-mark.png';

type DriveItem = { groupId: string; name: string; active: boolean; role: string };
type DriveMenu = { drive: DriveItem; x: number; y: number };

export function Drives(): React.ReactElement {
  const [drives, setDrives] = useState<DriveItem[]>([]);
  const [name, setName] = useState('');
  const [volumes, setVolumes] = useState<Array<{ root: string }>>([]);
  const [root, setRoot] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [invite, setInvite] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [contextMenu, setContextMenu] = useState<DriveMenu | null>(null);
  const [removeTarget, setRemoveTarget] = useState<DriveItem | null>(null);
  const refresh = () => void expect(api().listDrives()).then(setDrives).catch((e) => setError(String(e)));
  const visibleDrives = drives.filter((drive) => drive.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  useEffect(() => {
    refresh();
    void expect(api().listStorageVolumes()).then((items) => { setVolumes(items); if (items[0]) setRoot(items[0].root); }).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!contextMenu) return;
    const close = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.drive-context-menu')) setContextMenu(null);
    };
    const keys = (event: KeyboardEvent) => { if (event.key === 'Escape') setContextMenu(null); };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', keys);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', keys); };
  }, [contextMenu]);
  const openDrive = async (drive: DriveItem) => {
    setBusy(true);
    try { await expect(api().selectDrive(drive.groupId)); await store.refresh(); store.navigate('dashboard'); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); refresh(); }
  };
  const create = async () => {
    if (!root) { setError('Select a local storage volume.'); return; }
    setBusy(true); setError('');
    try {
      const info = await expect(api().info());
      await expect(api().createGroup({ groupName: name, displayName: displayName || info.deviceName || 'My PC', storageRoot: root, contributionBytes: 0 }));
      await store.refresh(); refresh(); setName(''); store.toast('success', 'Empty drive created. You can invite members later.');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <div className="view drives-page">
    <header className="drives-heading"><div><div className="eyebrow">HELIX CROWD</div><h2>Your drives</h2><p>Pick a drive, create one, or join with an invite.</p></div>
      <label className="drives-search"><IconSearch size={15} /><input className="input" aria-label="Search drives" placeholder="Search drives…" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
    </header>
    {drives.length === 0 ? <Notice>You do not have any drives yet. Create one or join using an invite.</Notice> : null}
    <div className="drive-list">
      {visibleDrives.map((drive) => <div className={`card drive-card${drive.active ? ' is-active' : ''}`} key={drive.groupId} onContextMenu={(event) => { event.preventDefault(); setContextMenu({ drive, x: Math.max(8, Math.min(event.clientX, window.innerWidth - 228)), y: Math.max(8, Math.min(event.clientY, window.innerHeight - 150)) }); }}>
        <div className="drive-card-main"><span className="drive-card-mark"><img src={helixMark} alt="" /></span><div className="drive-card-name"><strong>{drive.name}</strong><span>{drive.active ? 'Selected' : 'Shared drive'}</span></div></div>
        <div className="drive-card-actions">
        <Button small onClick={() => { const next = window.prompt('Drive name', drive.name); if (next?.trim()) void expect(api().renameDrive(drive.groupId, next)).then(refresh).catch((e) => setError(String(e))); }}>Rename</Button>
        <Button variant={drive.active ? 'default' : 'primary'} disabled={busy} onClick={() => void openDrive(drive)}>{drive.active ? 'Open drive' : 'Switch to drive'}</Button>
        </div>
      </div>)}
      {drives.length > 0 && visibleDrives.length === 0 ? <Notice>No drives match “{query.trim()}”.</Notice> : null}
    </div>
    <div className="drive-action-grid">
    <div className="card drive-action-card">
      <h3>Join a drive</h3>
      <Field label="Invite code" hint="Joining adds another independent drive to this list."><textarea className="input" rows={3} value={invite} onChange={(e) => setInvite(e.target.value)} placeholder="helix://invite/…" /></Field>
      <Button disabled={!invite.trim() || !root || busy} busy={busy} onClick={async () => {
        setBusy(true); setError('');
        try { const info = await expect(api().info()); const result = await expect(api().joinGroup({ invite: invite.trim(), displayName: displayName || info.deviceName || 'My PC', storageRoot: root, contributionBytes: 0 })); await store.refresh(); refresh(); if (result.status === 'joined') store.navigate('dashboard'); }
        catch (e) { setError(e instanceof Error ? e.message : String(e)); }
        finally { setBusy(false); }
      }}>Join with invite</Button>
    </div>
    <div className="card drive-action-card">
      <h3>Create an empty drive</h3>
      <Field label="Drive name"><input className="input" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} placeholder="e.g. Family" /></Field>
      <Field label="This PC name"><input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="My PC" /></Field>
      <Field label="Local data volume" hint="This selects where later contributions can be stored. Creating an empty drive does not reserve space.">
        <select className="input" value={root} onChange={(e) => setRoot(e.target.value)}>{volumes.map((v) => <option key={v.root} value={v.root}>{v.root}</option>)}</select>
      </Field>
      {error ? <div className="form-error">{error}</div> : null}
      <Button variant="primary" busy={busy} disabled={!name.trim()} onClick={() => void create()}>Create drive</Button>
    </div>
    </div>
    {contextMenu ? <div className="drive-context-menu" role="menu" style={{ left: contextMenu.x, top: contextMenu.y }}>
      <button role="menuitem" onClick={() => { const target = contextMenu.drive; setContextMenu(null); void openDrive(target); }}>{contextMenu.drive.active ? 'Open drive' : 'Switch to drive'}</button>
      <button role="menuitem" onClick={() => { const target = contextMenu.drive; setContextMenu(null); const next = window.prompt('Drive name', target.name); if (next?.trim()) void expect(api().renameDrive(target.groupId, next)).then(refresh).catch((e) => setError(String(e))); }}>Rename…</button>
      <hr />
      <button className="danger" role="menuitem" disabled={busy} onClick={() => { setRemoveTarget(contextMenu.drive); setContextMenu(null); }}>Delete from this PC…</button>
    </div> : null}
    {removeTarget ? <ConfirmModal
      title={`Remove “${removeTarget.name}” from this PC?`}
      sub="This PC leaves the shared drive and removes it from your Drives list. The group stays available to other members. Encrypted Helix data already stored on this PC is kept."
      confirmLabel="Remove drive"
      danger
      busy={busy}
      onClose={() => { if (!busy) setRemoveTarget(null); }}
      onConfirm={() => void (async () => {
        setBusy(true); setError('');
        try {
          await expect(api().removeDrive(removeTarget.groupId));
          setRemoveTarget(null);
          await store.refresh();
          refresh();
          store.toast('success', `“${removeTarget.name}” was removed from this PC. Its group remains for other members.`);
        } catch (e) { store.toast('error', e instanceof Error ? e.message : String(e)); }
        finally { setBusy(false); }
      })()}
    /> : null}
  </div>;
}
