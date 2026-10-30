import React, { useEffect, useState } from 'react';
import { api, expect } from '../api';
import { store } from '../state';
import { Button, Field, Notice } from '../components/ui';
import helixMark from '../assets/helix-mark.png';

type DriveItem = { groupId: string; name: string; active: boolean; role: string };

export function Drives(): React.ReactElement {
  const [drives, setDrives] = useState<DriveItem[]>([]);
  const [name, setName] = useState('');
  const [volumes, setVolumes] = useState<Array<{ root: string }>>([]);
  const [root, setRoot] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [invite, setInvite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refresh = () => void expect(api().listDrives()).then(setDrives).catch((e) => setError(String(e)));
  useEffect(() => {
    refresh();
    void expect(api().listStorageVolumes()).then((items) => { setVolumes(items); if (items[0]) setRoot(items[0].root); }).catch(() => undefined);
  }, []);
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
    <header className="drives-heading"><div><div className="eyebrow">HELIX CROWD</div><h2>Your drives</h2><p>Pick a drive, create one, or join with an invite.</p></div></header>
    {drives.length === 0 ? <Notice>You do not have any drives yet. Create one or join using an invite.</Notice> : null}
    <div className="drive-list">
      {drives.map((drive) => <div className={`card drive-card${drive.active ? ' is-active' : ''}`} key={drive.groupId}>
        <div className="drive-card-main"><span className="drive-card-mark"><img src={helixMark} alt="" /></span><div className="drive-card-name"><strong>{drive.name}</strong><span>{drive.active ? 'Selected' : 'Shared drive'}</span></div></div>
        <div className="drive-card-actions">
        <Button small onClick={() => { const next = window.prompt('Drive name', drive.name); if (next?.trim()) void expect(api().renameDrive(drive.groupId, next)).then(refresh).catch((e) => setError(String(e))); }}>Rename</Button>
        <Button variant={drive.active ? 'default' : 'primary'} disabled={busy} onClick={() => void openDrive(drive)}>{drive.active ? 'Open drive' : 'Switch to drive'}</Button>
        </div>
      </div>)}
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
  </div>;
}
