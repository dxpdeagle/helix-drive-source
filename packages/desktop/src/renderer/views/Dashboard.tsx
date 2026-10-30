import React, { useEffect, useRef, useState } from 'react';
import { QRCodeCanvas } from 'qrcode.react';
import type { GroupSnapshot, InvitePreview, MemberView, StorageVolume } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, parseSizeText, relativeText, dateTimeText } from '../format';
import { store } from '../state';
import {
  ActionMenu,
  Avatar,
  Badge,
  Button,
  ConfirmModal,
  Dot,
  EmptyState,
  Modal,
  Notice,
  UsageMeter,
  Field,
} from '../components/ui';
import {
  IconAlert,
  IconCheck,
  IconDrive,
  IconOpen,
  IconPlus,
  IconUsers,
} from '../components/icons';

const PRESET_BYTES = [10, 25, 50, 100, 250].map((gb) => gb * 1024 ** 3);

export function Dashboard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const manageMembers = snapshot.self.capabilities.includes('manage_members');
  return (
    <div className="view">
      <StorageNetwork snapshot={snapshot} />
      <TopCards snapshot={snapshot} />
      <MyContribution snapshot={snapshot} />
      <MembersCard snapshot={snapshot} manageMembers={manageMembers} />
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
        <HealthCard snapshot={snapshot} />
        <ActivityCard snapshot={snapshot} />
      </div>
    </div>
  );
}

function StorageNetwork({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const { capacity, group, members } = snapshot;
  const percent = capacity.contributed > 0 ? Math.min(100, Math.max(0, capacity.used / capacity.contributed * 100)) : 0;
  const people = [...members].sort((a, b) => Number(b.contributionBytes > 0) - Number(a.contributionBytes > 0) || a.displayName.localeCompare(b.displayName));
  return (
    <section className="card storage-network">
      <div className="storage-network-head">
        <div><div className="eyebrow">SPACE IN THIS DRIVE</div><h2>{group?.groupName ?? 'Your shared drive'}</h2><p>See who shares space and how much is in use.</p></div>
        <span className="storage-copy-badge">{capacity.replicationFactor} copies for safety</span>
      </div>
      <div className="storage-tree">
        <div className="storage-root-node" style={{ '--used-angle': `${percent * 3.6}deg` } as React.CSSProperties}>
          <div className="storage-ring-core"><span className="storage-ring-kicker">SHARED SPACE</span><strong>{bytesText(capacity.contributed)}</strong><span className="storage-ring-meta">{members.length} {members.length === 1 ? 'person' : 'people'}</span></div>
        </div>
        <div className="storage-root-caption"><strong>{bytesText(capacity.usable)}</strong> room for new files <span>based on {capacity.replicationFactor} copies</span></div>
        <div className="storage-tree-trunk" aria-hidden="true" />
        {people.length ? <div className="storage-tree-people">{people.map((member, index) => (
          <article className="storage-person" key={member.deviceId} style={{ '--tree-order': index } as React.CSSProperties}>
            <div className="storage-person-top"><span className="storage-avatar">{member.displayName.slice(0, 1).toUpperCase()}</span><span className={`storage-person-status ${member.online ? 'is-online' : ''}`} /><div className="storage-person-name"><strong>{member.isSelf ? 'You' : member.displayName}</strong><span>{member.online ? 'Online' : 'Offline'}</span></div></div>
            <div className="storage-person-stats"><div><span>Shares</span><strong>{member.contributionBytes > 0 ? bytesText(member.contributionBytes) : 'No space yet'}</strong></div><div><span>Stores</span><strong>{bytesText(member.storedBytes)}</strong></div></div>
            <div className="storage-person-bar"><span style={{ width: `${member.contributionBytes > 0 ? Math.min(100, member.storedBytes / member.contributionBytes * 100) : 0}%` }} /></div>
          </article>
        ))}</div> : <div className="storage-tree-empty">No members yet. Invite someone to share this drive.</div>}
      </div>
      <div className="storage-network-legend"><span><i className="legend-used" />{bytesText(capacity.used)} stored</span><span><i className="legend-free" />{bytesText(capacity.contributed)} shared across PCs</span><small>Files may be unavailable while their PCs are offline.</small></div>
    </section>
  );
}

/* --- top row ----------------------------------------------------------- */

function TopCards({ snapshot }: { snapshot: GroupSnapshot }) {
  const { peers, group, counts, settings } = snapshot;
  const connection = peers.onlineCount > 1 ? 'good' : peers.onlineCount === 1 ? 'good' : 'warn';
  return (
    <div className="dashboard-summary-grid">
      <section className="card">
        <h3 className="card-title">
          <IconUsers size={15} /> People
          <span className="aux">{group?.groupName}</span>
        </h3>
        <div className="row">
          <Dot tone={connection} pulse={peers.onlineCount <= 1} />
          <span style={{ fontWeight: 600 }}>{peers.onlineCount}</span>
          <span style={{ color: 'var(--text-soft)' }}>
            online out of {peers.totalMembers}
          </span>
        </div>
        <ul className="list-flush" style={{ marginTop: 10 }}>
          <li>
            <span className="muted" style={{ minWidth: 110 }}>
              Nearby PCs
            </span>
            {peers.lan > 0 ? `${peers.lan} member${peers.lan === 1 ? '' : 's'}` : 'nobody found yet'}
          </li>
          <li>
            <span className="muted" style={{ minWidth: 110 }}>
              Other links
            </span>
            {peers.direct > 0 || peers.relay > 0 ? `${peers.direct} direct · ${peers.relay} relay` : 'none'}
          </li>
          <li>
            <span className="muted" style={{ minWidth: 110 }}>
              Link service
            </span>
            {peers.rendezvousConfigured ? 'configured' : 'not set (LAN only)'}
          </li>
        </ul>
      </section>

      <section className="card">
        <h3 className="card-title">
          <IconDrive size={15} /> Your files
        </h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <Metric label="Files" value={counts.files.toLocaleString()} />
          <Metric label="Folders" value={(counts.dirs - 1 >= 0 ? counts.dirs : 0).toLocaleString()} />
          <Metric label="In trash" value={counts.trashedCount.toLocaleString()} />
          <Metric
            label="Needs a look"
            value={counts.conflictCount.toLocaleString()}
            tone={counts.conflictCount > 0 ? 'warn' : ''}
          />
        </div>
        <div className="summary-footer">{bytesText(counts.bytes)} in files · {settings?.replicationFactor ?? 2} copies</div>
        <Button small style={{ marginTop: 14 }} onClick={() => store.navigate('files')}>
          Open the drive
        </Button>
      </section>

    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: '' | 'warn' }) {
  return (
    <div
      style={{
        background: 'var(--bg-subtle)',
        border: '1px solid var(--border)',
        borderRadius: 10,
        padding: '10px 12px',
      }}
    >
      <div className="muted" style={{ fontSize: 11 }}>
        {label}
      </div>
      <div style={{ fontSize: 17, fontWeight: 600, color: tone === 'warn' ? 'var(--warn)' : undefined }}>
        {value}
      </div>
    </div>
  );
}

/* --- my storage contribution ------------------------------------------- */

type StorageMode = 'idle' | 'withdrawing' | 'done';

function MyContribution({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const storage = snapshot.storage;
  const group = snapshot.group;
  if (!group) return <></>;
  const self = snapshot.members.find((m) => m.isSelf);
  const offered = group.contributionBytes;
  const used = storage?.pinnedBytes ?? self?.storedBytes ?? 0;
  const paused = group.contributionPaused;
  const withdrawing = !!self?.withdrawing;

  const [busy, setBusy] = useState(false);
  const [showChange, setShowChange] = useState(false);
  const [showWithdraw, setShowWithdraw] = useState(false);
  const [withdrawResult, setWithdrawResult] = useState<{ moved: number; stillHere: number } | null>(null);
  const [mode, setMode] = useState<StorageMode>(withdrawResult ? 'done' : 'idle');

  const setPaused = async (next: boolean) => {
    setBusy(true);
    try {
      await expect(api().setContribution(offered, next));
      await store.refresh();
      store.toast('info', next ? 'Storage contribution paused. Existing data keeps serving.' : 'Storage contribution resumed.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    setBusy(true);
    try {
      const result = await expect(api().withdraw());
      setWithdrawResult(result);
      setMode('done');
      await store.refresh();
      store.toast('info', 'Withdrawal started. Files are moved to other members before this PC frees them.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setShowWithdraw(false);
    }
  };

  const fullDrive = offered > 0 && storage && storage.freeContributionBytes <= 0;

  return (
    <section className="card">
      <h3 className="card-title">
        <IconDrive size={15} /> Your storage contribution
        <span className="aux">{thisPcLabel(snapshot)}</span>
      </h3>
      {withdrawing || mode === 'done' ? (
        <Notice tone="warn">
          <div>
            <strong>You withdrew your storage.</strong>
            <div style={{ marginTop: 2 }}>
              {withdrawResult
                ? `Moved or copied to other members: ${withdrawResult.moved} piece(s). Still stored here because no member is online to take them: ${withdrawResult.stillHere}.`
                : 'Data is being moved to other members; nothing is deleted until a copy exists elsewhere.'}
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <Button
                small
                busy={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const again = await expect(api().drainAgain());
                    if (again) {
                      setWithdrawResult(again);
                      await store.refresh();
                    }
                    store.toast('info', 'Checked again for members who can take the data.');
                  } catch (err) {
                    store.toast('error', err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Try moving again
              </Button>
              <Button
                small
                onClick={async () => {
                  setBusy(true);
                  try {
                    await expect(api().setContribution(offered, false));
                    setMode('idle');
                    setWithdrawResult(null);
                    await store.refresh();
                  } catch (err) {
                    store.toast('error', err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Resume contributing instead
              </Button>
            </div>
          </div>
        </Notice>
      ) : (
        <>
          <UsageMeter offered={offered} used={used} caption="Stored for the group" />
          <div className="row wrap" style={{ marginTop: 14 }}>
            <Button small variant="subtle" onClick={() => store.navigate('files')}>
              Open Files to add data
            </Button>
            {paused ? (
              <Badge tone="warn">Paused — serving existing data only</Badge>
            ) : fullDrive ? (
              <Badge tone="warn">Contribution full</Badge>
            ) : (
              <Badge tone="good">Accepting new data</Badge>
            )}
            <span style={{ width: 8 }} />
            <Button small busy={busy} onClick={() => setPaused(!paused)}>
              {paused ? 'Resume' : 'Pause'}
            </Button>
            <Button small onClick={() => setShowChange(true)}>
              {offered > 0 ? 'Raise or lower' : 'Contribute space'}
            </Button>
            <Button small onClick={() => setShowWithdraw(true)} disabled={offered <= 0}>
              Withdraw
            </Button>
            <Button
              small
              variant="subtle"
              onClick={async () => {
                try {
                  await expect(api().openStorageFolder());
                } catch (err) {
                  store.toast('error', err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <IconOpen size={13} /> My storage folder
            </Button>
          </div>
          <p className="muted" style={{ marginTop: 10 }}>
            Pause keeps everything you already store online for the group but stops accepting new
            pieces. Withdraw moves data to other members and stops your PC offering space.
          </p>
          <p className="muted" style={{ marginTop: 6 }}>
            This is reserved capacity, not pre-filled data. To use it, add files from the Files page
            or receive files from a member. An empty folder such as RR stores 0 B of file content.
          </p>
        </>
      )}

      {showChange ? (
        <ChangeContributionModal
          snapshot={snapshot}
          offered={offered}
          used={used}
          onClose={() => setShowChange(false)}
        />
      ) : null}
      {showWithdraw ? (
        <ConfirmModal
          title="Withdraw this PC's storage?"
          sub="Existing group data is moved to other members first. If none are online, pieces stay here until they are."
          confirmLabel="Withdraw storage"
          busy={busy}
          onClose={() => setShowWithdraw(false)}
          onConfirm={() => void withdraw()}
        />
      ) : null}
    </section>
  );
}

function thisPcLabel(snapshot: GroupSnapshot): string {
  const self = snapshot.members.find((m) => m.isSelf);
  return self?.displayName ?? snapshot.self.displayName;
}

function ChangeContributionModal({
  snapshot,
  offered,
  used,
  onClose,
}: {
  snapshot: GroupSnapshot;
  offered: number;
  used: number;
  onClose: () => void;
}) {
  const [text, setText] = useState(offered > 0 ? `${Math.round(offered / 1024 ** 3)} GB` : '50 GB');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setText(offered > 0 ? `${Math.round(offered / 1024 ** 3)} GB` : '50 GB');
  }, [offered]);
  const parsed = parseSizeText(text);
  const lowered = parsed !== null && parsed < used;
  const reduced = parsed !== null && parsed < offered;
  const unchanged = parsed === offered;
  const diskFree = snapshot.storage?.diskFreeBytes;
  const reservation = snapshot.storage?.reservedBytes ?? 0;
  const pinnedBytes = snapshot.storage?.pinnedBytes ?? 0;
  const availableForContribution = diskFree === undefined
    ? undefined
    : Math.max(0, diskFree + reservation + pinnedBytes - 64 * 1024 ** 2);
  const overDisk = parsed !== null && availableForContribution !== undefined && parsed > availableForContribution;

  const submit = async () => {
    if (parsed === null) {
      store.toast('error', 'Enter an amount like 100 GB.');
      return;
    }
    if (overDisk) {
      store.toast('error', `That exceeds the selected volume's available contribution capacity (${bytesText(availableForContribution ?? 0)}).`);
      return;
    }
    setBusy(true);
    try {
      await expect(api().setContribution(parsed));
      const updated = await expect(api().snapshot());
      if (updated.group?.contributionBytes !== parsed) {
        throw new Error(`Storage was not updated. Current contribution is ${bytesText(updated.group?.contributionBytes ?? 0)}.`);
      }
      await store.refresh();
      store.toast(
        'success',
        reduced
          ? 'Contribution lowered. Extra data will move to other members when available.'
          : unchanged
            ? 'Contribution is already set to this amount.'
            : `Contribution increased to ${bytesText(parsed)}.`,
      );
      onClose();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Storage contribution" sub={`Current contribution: ${bytesText(offered)}. Choose how much space this PC may offer. Type a custom amount in B, KB, MB, GB, or TB.`} onClose={onClose}>
      <p className="muted" style={{ margin: '0 0 12px' }}>
        Helix reserves this space physically inside your selected Helix storage folder. The reservation reduces that volume's free space, then incoming files take over the reserved space. Empty folders and the limit itself count as 0 B of stored files.
      </p>
      <div className="preset-row" style={{ marginBottom: 10 }}>
        {PRESET_BYTES.map((preset) => (
          <button
            type="button"
            key={preset}
            className={`preset${parsed === preset ? ' active' : ''}`}
            onClick={() => setText(`${preset / 1024 ** 3} GB`)}
          >
            {preset / 1024 ** 3} GB
          </button>
        ))}
      </div>
      <Field
        label="Contribution"
        error={lowered ? `This PC already stores ${bytesText(used)} for the group. Lowering means that extra data drains to other members before it is freed.` : overDisk ? `That exceeds the selected volume's available contribution capacity (${bytesText(availableForContribution ?? 0)}).` : undefined}
      >
        <input className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. 100 GB" />
      </Field>
      {diskFree !== undefined ? (
        <p className="muted">Volume free space now: {bytesText(diskFree)}{reservation > 0 ? ` · Helix reserved ${bytesText(reservation)}` : ''}</p>
      ) : null}
      {snapshot.group?.storageRoot ? (
        <p className="muted" style={{ overflowWrap: 'anywhere' }}>Storage folder: {snapshot.group.storageRoot}</p>
      ) : null}
      <div className="actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" busy={busy} onClick={() => void submit()}>
          Save
        </Button>
      </div>
    </Modal>
  );
}

/* --- members ----------------------------------------------------------- */

function MembersCard({
  snapshot,
  manageMembers,
}: {
  snapshot: GroupSnapshot;
  manageMembers: boolean;
}): React.ReactElement {
  const [inviteOpen, setInviteOpen] = useState(false);
  const [removing, setRemoving] = useState<MemberView | null>(null);
  const joinRequests = snapshot.joinRequests;

  return (
    <section className="card">
      <h3 className="card-title">
        <IconUsers size={15} /> Members
        <span className="aux">{snapshot.members.length} in the group</span>
        {manageMembers ? (
          <>
            <span style={{ flex: 1 }} />
            {joinRequests.length > 0 ? (
              <Badge tone="accent">{joinRequests.length} waiting to join</Badge>
            ) : null}
            <Button small variant="primary" onClick={() => setInviteOpen(true)}>
              <IconPlus size={13} /> Invite
            </Button>
          </>
        ) : null}
      </h3>

      {joinRequests.length > 0 && manageMembers ? (
        <div style={{ marginBottom: 12 }}>
          {joinRequests.map((request) => (
            <JoinRequestRow key={request.deviceId} request={request} />
          ))}
        </div>
      ) : null}

      <table className="table">
        <thead>
          <tr>
            <th>Member</th>
            <th>Role</th>
            <th>Storage</th>
            <th>Status</th>
            <th aria-label="actions" />
          </tr>
        </thead>
        <tbody>
          {snapshot.members.map((member) => (
            <MemberRow
              key={member.deviceId}
              member={member}
              manageMembers={manageMembers}
              onRemove={() => setRemoving(member)}
            />
          ))}
        </tbody>
      </table>

      {inviteOpen ? <InviteModal onClose={() => setInviteOpen(false)} /> : null}
      {removing ? (
        <RemoveMemberModal
          member={removing}
          onClose={() => setRemoving(null)}
          onDone={async () => {
            setRemoving(null);
            await store.refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function JoinRequestRow({
  request,
}: {
  request: GroupSnapshot['joinRequests'][number];
}): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const act = async (approve: boolean) => {
    setBusy(true);
    try {
      if (approve) await expect(api().approveJoin(request.deviceId));
      else await expect(api().declineJoin(request.deviceId));
      await store.refresh();
      store.toast('success', approve ? `${request.displayName} joined the group.` : 'Request declined.');
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="notice" style={{ marginBottom: 8 }}>
      <IconAlert size={15} />
      <strong>{request.displayName}</strong>
      <span className="muted">
        wants to join as {request.role} · requested {relativeText(request.requestedAt)}
      </span>
      <span style={{ flex: 1 }} />
      <Button small busy={busy} onClick={() => void act(true)}>
        Approve
      </Button>
      <Button small variant="danger" busy={busy} onClick={() => void act(false)}>
        Decline
      </Button>
    </div>
  );
}

const ROLE_TONE: Record<string, 'accent' | undefined> = { admin: 'accent' };

function MemberRow({
  member,
  manageMembers,
  onRemove,
}: {
  member: MemberView;
  manageMembers: boolean;
  onRemove: () => void;
}): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const canEdit = manageMembers && !member.isSelf;
  const offered = member.contributionBytes;
  const pct = offered > 0 ? Math.min(100, (member.storedBytes / offered) * 100) : 0;

  const setRole = async (role: string) => {
    if (role === member.role) return;
    setBusy(true);
    try {
      await expect(api().setRole(member.deviceId, role as never));
      await store.refresh();
      store.toast('success', `${member.displayName} is now ${role}.`);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr>
      <td>
        <div className="row">
          <Avatar name={member.displayName} online={member.online} />
          <div className="fname">
            {member.displayName}
            {member.isSelf ? ' (this PC)' : ''}
            <span className="sub">
              {member.isFounder ? 'founder · ' : ''}
              {member.withdrawing ? 'withdrawing storage' : 'joined ' + dateOf(member.joinedAt)}
            </span>
          </div>
        </div>
      </td>
      <td>
        {canEdit ? (
          <select
            className="input"
            style={{ width: 110 }}
            value={member.role}
            disabled={busy}
            onChange={(e) => void setRole(e.target.value)}
          >
            <option value="admin">admin</option>
            <option value="editor">editor</option>
            <option value="viewer">viewer</option>
          </select>
        ) : (
          <Badge tone={ROLE_TONE[member.role]}>{member.role}</Badge>
        )}
      </td>
      <td>
        <div className="bar-chip" style={{ minWidth: 170 }}>
          <span className="progress" style={{ width: 80, height: 6 }}>
            <div style={{ width: `${pct}%` }} />
          </span>
          <span className="muted">
            {bytesText(member.storedBytes)}
            {offered > 0 ? ` of ${bytesText(offered)}` : ' stored'}
          </span>
        </div>
        {member.contributionPaused && !member.withdrawing ? (
          <span className="muted"> · paused</span>
        ) : null}
      </td>
      <td>
        {member.isSelf ? (
          <Badge tone="good">this PC</Badge>
        ) : member.online ? (
          <Badge tone="good">
            online {member.via ? `· ${member.via}` : ''} {member.rttMs !== undefined ? `· ${member.rttMs} ms` : ''}
          </Badge>
        ) : (
          <Badge>offline · {relativeText(member.lastSeenAt)}</Badge>
        )}
      </td>
      <td style={{ textAlign: 'right' }}>
        {canEdit ? (
          <span style={{ display: 'inline-flex' }}>
            <ActionMenu
              items={[
                { label: 'Remove member…', danger: true, disabled: busy, onClick: onRemove },
              ]}
            />
          </span>
        ) : null}
      </td>
    </tr>
  );
}

function dateOf(ms: number): string {
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.getFullYear()}`;
}

export function InvitePage({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const canManage = snapshot.self.capabilities.includes('manage_members');
  const [invite, setInvite] = useState('');
  const [volumes, setVolumes] = useState<StorageVolume[]>([]);
  const [storageRoot, setStorageRoot] = useState('');
  const [deviceName, setDeviceName] = useState(snapshot.self.displayName);
  const [loadingSetup, setLoadingSetup] = useState(true);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinMessage, setJoinMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.all([expect(api().listStorageVolumes()), expect(api().info())])
      .then(([items, info]) => {
        if (!active) return;
        setVolumes(items);
        if (items.length === 0) setJoinError('No local storage volume is available for this drive yet.');
        const currentRoot = snapshot.group?.storageRoot?.match(/^[A-Za-z]:\\/)?.[0];
        setStorageRoot(items.find((item) => item.root.toLowerCase() === currentRoot?.toLowerCase())?.root ?? items[0]?.root ?? '');
        setDeviceName(info.deviceName || snapshot.self.displayName || 'My PC');
      })
      .catch((error) => {
        if (active) setJoinError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (active) setLoadingSetup(false); });
    return () => { active = false; };
  }, [snapshot.group?.storageRoot, snapshot.self.displayName]);

  useEffect(() => {
    const code = invite.trim();
    if (code.length < 36) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void expect(api().previewInvite(code)).then((result) => {
        if (!active) return;
        setPreview(result);
        setPreviewError(null);
      }).catch((error) => {
        if (!active) return;
        setPreview(null);
        setPreviewError(error instanceof Error ? error.message : String(error));
      });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [invite]);

  const joinWithCode = async () => {
    const code = invite.trim();
    if (code.length < 8) { setJoinError('Paste a valid invite code first.'); return; }
    if (!storageRoot) { setJoinError('Choose a local storage volume before joining.'); return; }
    if (preview?.expired) { setJoinError('This invite has expired. Ask for a new code.'); return; }
    setBusy(true);
    setJoinError(null);
    setJoinMessage(null);
    try {
      const result = await expect(api().joinGroup({
        invite: code,
        displayName: deviceName.trim() || snapshot.self.displayName || 'My PC',
        storageRoot,
        contributionBytes: 0,
      }));
      setJoinMessage(result.message);
      await store.refresh();
      if (result.status === 'joined') {
        store.toast('success', result.message);
        store.navigate('drives');
      } else {
        store.toast('info', result.message);
      }
    } catch (error) {
      setJoinError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="view invite-page">
      <section className="card invite-join-card">
        <div className="invite-section-heading">
          <div><h2>Join any drive</h2><p>Paste an invite code to preview the drive and request access.</p></div>
          {preview ? <Badge tone={preview.expired ? 'warn' : 'accent'}>{preview.expired ? 'Expired invite' : 'Invite found'}</Badge> : null}
        </div>
        <div className="invite-code-row">
          <input
            className="input"
            value={invite}
            onChange={(event) => { setInvite(event.target.value); setJoinError(null); setJoinMessage(null); }}
            onKeyDown={(event) => { if (event.key === 'Enter') void joinWithCode(); }}
            placeholder="Paste the invite code for any HELIX drive"
            aria-label="Drive invite code"
            spellCheck={false}
          />
          <Button variant="primary" busy={busy} disabled={loadingSetup || !storageRoot || !!preview?.expired} onClick={() => void joinWithCode()}>
            Join with code
          </Button>
        </div>
        <div className="invite-join-options">
          <Field label="Save this drive's local data on" hint="No space is contributed automatically. You can set a contribution after joining.">
            <select className="input" value={storageRoot} onChange={(event) => setStorageRoot(event.target.value)} disabled={loadingSetup || volumes.length === 0}>
              {volumes.map((volume) => <option key={volume.root} value={volume.root}>{volume.root} · {bytesText(volume.freeBytes)} free</option>)}
            </select>
          </Field>
          {preview ? <div className="invite-preview"><strong>{preview.driveName}</strong><span>Invited by {preview.pcName} · {preview.role} access</span><span>{preview.expired ? 'This code has expired.' : `Expires ${new Date(preview.expiresAt).toLocaleString()}`}</span></div> : null}
        </div>
        {loadingSetup ? <p className="muted invite-inline-state">Checking local storage volumes…</p> : null}
        {previewError ? <Notice tone="bad">Invite code: {previewError}</Notice> : null}
        {joinError ? <Notice tone="bad">{joinError}</Notice> : null}
        {joinMessage ? <Notice>{joinMessage}</Notice> : null}
      </section>

      <div className="invite-lower-grid">
        <section className="card invite-approval-card">
          <h3 className="card-title"><IconUsers size={15} /> Approval requests <span className="aux">{snapshot.joinRequests.length} waiting</span></h3>
          {!canManage ? (
            <Notice tone="warn">Only a drive admin can approve or decline requests for “{snapshot.group?.groupName ?? 'this drive'}”.</Notice>
          ) : snapshot.joinRequests.length > 0 ? (
            <div className="invite-request-list">
              {snapshot.joinRequests.map((request) => <JoinRequestRow key={request.deviceId} request={request} />)}
            </div>
          ) : (
            <EmptyState icon={<IconCheck size={22} />} title="No requests waiting">
              New join requests for {snapshot.group?.groupName ?? 'this drive'} will appear here for approval.
            </EmptyState>
          )}
        </section>
        <InviteQrPanel snapshot={snapshot} canManage={canManage} />
      </div>
    </div>
  );
}

function InviteQrPanel({ snapshot, canManage }: { snapshot: GroupSnapshot; canManage: boolean }): React.ReactElement {
  const [role, setRole] = useState<'admin' | 'editor' | 'viewer'>('editor');
  const [ttl, setTtl] = useState(24 * 7);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const qrRef = useRef<HTMLCanvasElement>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try { setCode(await expect(api().createInvite(role, ttl))); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      store.toast('success', 'Invite code copied.');
    } catch { store.toast('error', 'Copy failed. Select the code and copy it manually.'); }
  };
  const saveQr = () => {
    if (!qrRef.current) return;
    const link = document.createElement('a');
    link.download = 'helix-invite.png';
    link.href = qrRef.current.toDataURL('image/png');
    link.click();
  };

  return (
    <section className="card invite-qr-panel">
      <h3 className="card-title">QR invite <span className="aux">{snapshot.group?.groupName ?? 'Current drive'}</span></h3>
      {!canManage ? (
        <Notice tone="warn">You need admin permission to create an invite for this drive.</Notice>
      ) : code ? (
        <>
          <div className="invite-qr-box"><QRCodeCanvas ref={qrRef} value={code} size={176} level="M" marginSize={3} title={`Invite to ${snapshot.group?.groupName ?? 'shared drive'}`} bgColor="#ffffff" fgColor="#111827" /></div>
          <p className="muted invite-qr-caption">Scan this code to request access to “{snapshot.group?.groupName ?? 'this drive'}”.</p>
          <div className="code-line invite-code-display">{code}</div>
          <div className="row wrap invite-qr-actions">
            <Button small onClick={() => void copy()}>{copied ? 'Copied' : 'Copy code'}</Button>
            <Button small onClick={saveQr}>Save QR</Button>
          </div>
        </>
      ) : (
        <>
          <div className="invite-qr-placeholder"><span>QR</span><small>Generated invite appears here</small></div>
          <div className="invite-qr-options">
            <Field label="New member role">
              <select className="input" value={role} onChange={(event) => setRole(event.target.value as typeof role)}>
                <option value="editor">Editor</option><option value="viewer">Viewer</option><option value="admin">Admin</option>
              </select>
            </Field>
            <Field label="Code expires after">
              <select className="input" value={ttl} onChange={(event) => setTtl(Number(event.target.value))}>
                <option value={24}>24 hours</option><option value={24 * 3}>3 days</option><option value={24 * 7}>7 days</option><option value={24 * 30}>30 days</option>
              </select>
            </Field>
          </div>
          {error ? <Notice tone="bad">{error}</Notice> : null}
          <Button variant="primary" busy={busy} disabled={!canManage} onClick={() => void create()}>Create QR invite</Button>
        </>
      )}
      {canManage && code ? <Button small variant="subtle" className="invite-new-code" onClick={() => setCode(null)}>Create another code</Button> : null}
      <p className="muted invite-network-note">Friends outside your LAN need a reachable peer or the same relay address configured in this drive's settings.</p>
    </section>
  );
}

function InviteModal({ onClose }: { onClose: () => void }): React.ReactElement {
  const [role, setRole] = useState<'admin' | 'editor' | 'viewer'>('editor');
  const [ttl, setTtl] = useState(24 * 7);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qrRef = useRef<HTMLCanvasElement>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const token = await expect(api().createInvite(role, ttl));
      setCode(token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      store.toast('success', 'Invite code copied.');
    } catch {
      store.toast('error', 'Copy failed. Select the code and copy manually.');
    }
  };

  const saveQr = () => {
    const canvas = qrRef.current;
    if (!canvas) return;
    const link = document.createElement('a');
    link.download = 'helix-invite.png';
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  return (
    <Modal
      title="Invite a member"
      sub="Share the QR or pasteable code privately. The recipient can request membership; you approve before they join."
      onClose={onClose}
      wide
    >
      {code ? (
        <>
          <div className="invite-share">
            <div className="invite-qr-card">
              <QRCodeCanvas
                ref={qrRef}
                value={code}
                size={220}
                level="M"
                marginSize={4}
                title="Scan to get the Helix invite code"
                bgColor="#ffffff"
                fgColor="#111827"
              />
              <span>Scan with a phone camera</span>
            </div>
            <div className="invite-share-details">
              <Notice tone="warn">Treat this like a password: anyone holding it can request access to your drive.</Notice>
              <Field label="Invite code — paste this in Helix on the friend's PC">
                <div className="code-line">{code}</div>
              </Field>
              <p className="muted">Friend's steps: install Helix → Join with an invite → paste this code → choose their own storage. You will see their request on Dashboard.</p>
            </div>
          </div>
          <div className="actions">
            <Button onClick={() => void copy()}>
              {copied ? <IconCheck size={13} /> : null}
              {copied ? 'Copied' : 'Copy code'}
            </Button>
            <Button onClick={saveQr}>Save QR image</Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </>
      ) : (
        <>
          <Field label="Role the new member gets">
            <select className="input" value={role} onChange={(e) => setRole(e.target.value as never)}>
              <option value="admin">admin - members, settings and files</option>
              <option value="editor">editor - read and edit files</option>
              <option value="viewer">viewer - read only</option>
            </select>
          </Field>
          <Field label="Valid for" hint="Invites expire and can each be used once.">
            <select
              className="input"
              value={ttl}
              onChange={(e) => setTtl(Number(e.target.value))}
            >
              <option value={24}>24 hours</option>
              <option value={24 * 3}>3 days</option>
              <option value={24 * 7}>7 days</option>
              <option value={24 * 30}>30 days</option>
            </select>
          </Field>
          {error ? <Notice tone="bad">{error}</Notice> : null}
          <div className="actions">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={busy} onClick={() => void create()}>
              Create invite
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}

function RemoveMemberModal({
  member,
  onClose,
  onDone,
}: {
  member: MemberView;
  onClose: () => void;
  onDone: () => Promise<void>;
}): React.ReactElement {
  const [impact, setImpact] = useState<{ chunks: number; bytes: number; files: string[] } | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  React.useEffect(() => {
    void (async () => {
      try {
        setImpact(await expect(api().memberImpact(member.deviceId)));
      } catch (err) {
        store.toast('error', err instanceof Error ? err.message : String(err));
      }
    })();
  }, [member.deviceId]);

  const remove = async () => {
    setBusy(true);
    try {
      await expect(api().removeMember(member.deviceId, reason));
      onDone();
      store.toast('success', `${member.displayName} was removed from the group.`);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <ConfirmModal
      title={`Remove ${member.displayName}?`}
      sub="They immediately lose access. Data they alone held becomes unrecoverable unless other members still have it."
      confirmLabel="Remove member"
      danger
      busy={busy}
      onClose={onClose}
      onConfirm={() => void remove()}
    >
      {impact === null ? (
        <span className="muted">Checking what this puts at risk…</span>
      ) : (
        <div className="kv" style={{ marginBottom: 10 }}>
          <dt>Pieces only this PC holds</dt>
          <dd>
            {impact.chunks} ({bytesText(impact.bytes)})
          </dd>
          <dt>Files affected</dt>
          <dd>
            {impact.files.length > 0 ? (
              <ul className="list-flush">
                {impact.files.slice(0, 5).map((file) => (
                  <li key={file} style={{ userSelect: 'text' }}>
                    {file}
                  </li>
                ))}
                {impact.files.length > 5 ? <li>and {impact.files.length - 5} more</li> : null}
              </ul>
            ) : (
              'none — other members hold full copies'
            )}
          </dd>
        </div>
      )}
      <Field label="Reason (optional, shown to them)">
        <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {impact && impact.chunks > 0 ? (
        <Notice tone="warn">
          This makes {bytesText(impact.bytes)} temporarily unavailable. Increase replication or
          wait for other members to be online before removing.
        </Notice>
      ) : null}
    </ConfirmModal>
  );
}

/* --- health & activity -------------------------------------------------- */

function HealthCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const h = snapshot.health;
  const rows = [
    { label: 'Healthy pieces', value: Math.max(0, h.totalChunks - h.underReplicated), tone: 'good' as const },
    { label: 'Below replication target', value: h.underReplicated, tone: h.underReplicated > 0 ? 'warn' : '' },
    { label: 'Single-copy only', value: h.singleCopy, tone: h.singleCopy > 0 ? 'warn' : '' },
    { label: 'Reachable only when hosts return', value: h.unreachable, tone: h.unreachable > 0 ? 'bad' : '' },
  ];
  return (
    <section className="card">
      <h3 className="card-title">
        Replication health
        <span className="aux">{h.totalChunks} pieces tracked</span>
      </h3>
      {snapshot.counts.bytes === 0 ? (
        <EmptyState icon={<IconDrive size={22} />} title="Nothing stored yet">
          Add the first file and replication status will show up here.
        </EmptyState>
      ) : (
        <ul className="list-flush">
          {rows.map((row) => (
            <li key={row.label}>
              <span className="muted">{row.label}</span>
              <span style={{ flex: 1 }} />
              <Badge tone={row.tone === 'warn' ? 'warn' : row.tone === 'bad' ? 'bad' : row.tone === 'good' ? 'good' : undefined}>
                {row.value}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ActivityCard({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  return (
    <section className="card">
      <h3 className="card-title">
        Recent group activity
        <span className="aux">signed operations, all members see these</span>
      </h3>
      {snapshot.activity.length === 0 ? (
        <EmptyState icon={<IconCheck size={22} />} title="No activity yet">
          Creating folders, adding files and changing members will appear here in order.
        </EmptyState>
      ) : (
        <ul className="list-flush">
          {snapshot.activity.slice(0, 12).map((item) => (
            <li key={item.id}>
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                {dateTimeText(item.at)}
              </span>
              <span style={{ userSelect: 'text' }}>{item.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
