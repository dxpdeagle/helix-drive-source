import React, { useEffect, useState } from 'react';
import type { GroupSnapshot, InvitePreview, StorageVolume } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, parseSizeText } from '../format';
import { store, useStore } from '../state';
import { Button, Field, Notice } from '../components/ui';
import { IconFolder, IconGroup, IconLink } from '../components/icons';
import helixMark from '../assets/helix-mark.png';

type Mode = 'welcome' | 'create' | 'join';

const PRESETS_GB = [25, 50, 100, 250];

/**
 * The front gate. Two flows: create a group (this PC founds it) or join with
 * an invite from an existing member. Both collect the same local facts: who
 * this PC is, where group data may live, and how much of the disk is offered.
 */
export function Onboarding({ pending, onContinue }: { pending: boolean; onContinue?: () => void }): React.ReactElement {
  if (pending) return <PendingJoin />;
  return <OnboardingFlow onContinue={onContinue} />;
}

function OnboardingFlow({ onContinue }: { onContinue?: () => void }): React.ReactElement {
  const [mode, setMode] = useState<Mode>('welcome');
  const [initialInvite, setInitialInvite] = useState('');
  const snapshot = useStore((s) => s.snapshot);
  useEffect(() => {
    let active = true;
    void expect(api().consumeInvite()).then((code) => {
      if (!active || !code) return;
      setInitialInvite(code);
      setMode('join');
    }).catch(() => undefined);
    const off = api().onEvent((event) => {
      if (event.type !== 'inviteReceived') return;
      setInitialInvite(event.data.code);
      setMode('join');
    });
    return () => { active = false; off(); };
  }, []);
  return (
    <div className="gate">
      <div className="gate-card">
        <div className="gate-head">
          <img className="brand-mark brand-image" src={helixMark} alt="" />
          <div>
            <h1>Welcome to Helix</h1>
            <p>
              A private drive you and your group run on your own PCs. Storage comes from members -
              your own disk is how this PC contributes.
            </p>
          </div>
        </div>

        {mode === 'welcome' ? (
          <Welcome
            onCreate={() => setMode('create')}
            onJoin={() => setMode('join')}
            onContinue={onContinue}
            vault={snapshot?.vaultDescription ?? ''}
          />
        ) : mode === 'create' ? (
          <CreateForm onBack={() => setMode('welcome')} />
        ) : (
          <JoinForm initialInvite={initialInvite} onBack={() => setMode('welcome')} />
        )}
      </div>
    </div>
  );
}

function Welcome({ onCreate, onJoin, onContinue, vault }: { onCreate: () => void; onJoin: () => void; onContinue?: () => void; vault: string }) {
  return (
    <>
      <div className="choice-grid">
        <button className="choice" onClick={onCreate}>
          <span className="icon">
            <IconGroup size={24} />
          </span>
          <h3>Create a group</h3>
          <p>
            Start a new shared drive and name it. You become the first admin and can invite your
            group with codes.
          </p>
        </button>
        <button className="choice" onClick={onJoin}>
          <span className="icon">
            <IconLink size={24} />
          </span>
          <h3>Join with an invite</h3>
          <p>Paste a Helix invite from a group member. An admin approves, then the drive appears.</p>
        </button>
      </div>
      {onContinue ? <Button variant="primary" onClick={onContinue}>Continue to your drives</Button> : null}
      <p className="muted" style={{ marginTop: 18, userSelect: 'text' }}>
        {vault}
      </p>
    </>
  );
}

/** Shared local facts for both flows. */
interface Basics {
  displayName: string;
  storageRoot: string;
  contributionText: string;
}

function BasicsFields(basics: Basics, setBasics: (next: Basics) => void) {
  return (
    <>
      <Field label="Your name">
        <input
          className="input"
          value={basics.displayName}
          placeholder="e.g. Ines' laptop"
          onChange={(e) => setBasics({ ...basics, displayName: e.target.value })}
        />
      </Field>
      <Field
        label="Drive for group storage"
        hint="Choose a local volume. Helix creates its own managed storage folder there; you do not need to create one."
      >
        <VolumePicker value={basics.storageRoot} onChange={(storageRoot) => setBasics({ ...basics, storageRoot })} />
      </Field>
      <Field
        label="Storage you offer the group"
        hint="You can lower or withdraw later - files move to other members before anything is freed here."
      >
        <div className="preset-row">
          {PRESETS_GB.map((gb) => (
            <button
              type="button"
              key={gb}
              className={`preset${basics.contributionText === `${gb} GB` ? ' active' : ''}`}
              onClick={() => setBasics({ ...basics, contributionText: `${gb} GB` })}
            >
              {gb} GB
            </button>
          ))}
        </div>
        <input
          className="input"
          style={{ marginTop: 8 }}
          value={basics.contributionText}
          placeholder="e.g. 100 GB"
          onChange={(e) => setBasics({ ...basics, contributionText: e.target.value })}
        />
      </Field>
    </>
  );
}

function VolumePicker({ value, onChange }: { value: string; onChange: (root: string) => void }): React.ReactElement {
  const [volumes, setVolumes] = useState<StorageVolume[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    void expect(api().listStorageVolumes()).then((items) => {
      if (!active) return;
      const sorted = [...items].sort((a, b) => b.freeBytes - a.freeBytes);
      setVolumes(sorted);
      if (!value && sorted[0]) onChange(sorted[0].root);
      setLoaded(true);
    }).catch((err) => {
      if (active) {
        setLoaded(true);
        store.toast('error', err instanceof Error ? err.message : String(err));
      }
    });
    return () => { active = false; };
  }, []);

  if (!loaded) return <p className="muted">Checking available Windows drives…</p>;
  if (!volumes.length) return <Notice tone="warn">No local Windows storage volumes are available to Helix right now.</Notice>;
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      {volumes.map((volume) => (
        <option key={volume.root} value={volume.root}>{volume.root} · {bytesText(volume.freeBytes)} free</option>
      ))}
    </select>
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

function validateBasics(b: Basics): string | null {
  if (b.displayName.trim().length < 2) return 'Give yourself a name for the member list.';
  if (!b.storageRoot.trim()) return 'Choose the folder that will hold group data.';
  const parsed = parseSizeText(b.contributionText);
  if (parsed === null || parsed <= 0) return 'Enter how much space you offer, e.g. 100 GB or 0.25 TB.';
  return null;
}

function CreateForm({ onBack }: { onBack: () => void }): React.ReactElement {
  const [groupName, setGroupName] = useState('');
  const [rendezvous, setRendezvous] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [basics, setBasics] = useState<Basics>({ displayName: '', storageRoot: '', contributionText: '50 GB' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const problem = groupName.trim().length < 2
      ? 'Name the group.'
      : validateBasics(basics) ?? (rendezvous.trim() && !validRendezvousAddress(rendezvous)
        ? 'Enter host:port or a secure WebSocket URL ending in /relay, for example wss://helix-relay.onrender.com/relay.'
        : null);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await expect(
        api().createGroup({
          groupName: groupName.trim(),
          displayName: basics.displayName.trim(),
          storageRoot: basics.storageRoot,
          contributionBytes: parseSizeText(basics.contributionText) ?? 0,
          rendezvous: rendezvous.trim() || undefined,
        }),
      );
      await store.refresh();
      store.toast('success', `Group "${groupName.trim()}" is ready. You are its first admin.`);
      store.navigate('drives');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Field label="Group name" hint="Members see this as the drive's title.">
        <input
          className="input"
          value={groupName}
          placeholder="e.g. Ramsey Family"
          onChange={(e) => setGroupName(e.target.value)}
        />
      </Field>
      {BasicsFields(basics, setBasics)}
      <div>
        <Button variant="subtle" small onClick={() => setShowAdvanced((v) => !v)}>
          {showAdvanced ? 'Hide' : 'Show'} advanced options
        </Button>
        {showAdvanced ? (
          <div style={{ marginTop: 8 }}>
            <Field
              label="Rendezvous server (optional)"
              hint="Enter a TCP host:port or hosted relay URL ending in /relay. The same relay must be set on all group PCs."
            >
              <input
                className="input"
                value={rendezvous}
                placeholder="wss://helix-relay.onrender.com/relay"
                onChange={(e) => setRendezvous(e.target.value)}
              />
            </Field>
          </div>
        ) : null}
      </div>
      {error ? <div className="form-error">{error}</div> : null}
      <div className="actions" style={{ display: 'flex', gap: 8, marginTop: 16 }}>
        <Button onClick={onBack} disabled={busy}>
          Back
        </Button>
        <Button variant="primary" busy={busy} onClick={submit}>
          {busy ? 'Creating…' : 'Create group'}
        </Button>
      </div>
    </>
  );
}

function JoinForm({ initialInvite, onBack }: { initialInvite: string; onBack: () => void }): React.ReactElement {
  const [invite, setInvite] = useState('');
  const [basics, setBasics] = useState<Basics>({ displayName: '', storageRoot: '', contributionText: '50 GB' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ status: 'pending' | 'joined'; message: string } | null>(null);
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const [invitePreviewError, setInvitePreviewError] = useState<string | null>(null);

  useEffect(() => {
    if (initialInvite) setInvite(initialInvite);
  }, [initialInvite]);

  useEffect(() => {
    const code = invite.trim();
    if (code.length < 36) { setInvitePreview(null); setInvitePreviewError(null); return; }
    let active = true;
    const timer = setTimeout(() => {
      void expect(api().previewInvite(code)).then((preview) => {
        if (!active) return;
        setInvitePreview(preview);
        setInvitePreviewError(null);
      }).catch((err) => {
        if (!active) return;
        setInvitePreview(null);
        setInvitePreviewError(err instanceof Error ? err.message : String(err));
      });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [invite]);

  const submit = async () => {
    const problem = invite.trim().length < 8 ? 'Paste the invite code.' : validateBasics(basics);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const outcome = await expect(
        api().joinGroup({
          invite: invite.trim(),
          displayName: basics.displayName.trim(),
          storageRoot: basics.storageRoot,
          contributionBytes: parseSizeText(basics.contributionText) ?? 0,
        }),
      );
      setResult(outcome);
      await store.refresh();
      if (outcome.status === 'joined') {
        store.toast('success', outcome.message);
        store.navigate('drives');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (String(err).includes('already part of a group')) {
      } else {
        setResult(null);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Field
        label="Invite code"
        hint="Starts with helix:// - copy it from the member who invited you."
      >
        <textarea
          className="input"
          rows={3}
          value={invite}
          placeholder="helix://invite/…"
          onChange={(e) => setInvite(e.target.value)}
          spellCheck={false}
        />
      </Field>
      {invitePreview ? (
        <Notice tone={invitePreview.expired ? 'bad' : undefined}>
          Drive: <strong>{invitePreview.driveName}</strong> · Inviting PC: <strong>{invitePreview.pcName}</strong><br />
          Role: {invitePreview.role} · {invitePreview.expired ? 'This invite has expired.' : `Invite expires ${new Date(invitePreview.expiresAt).toLocaleString()}.`}
        </Notice>
      ) : invitePreviewError ? <Notice tone="bad">Invite code: {invitePreviewError}</Notice> : null}      {BasicsFields(basics, setBasics)}
      {error ? <div className="form-error">{error}</div> : null}
      {result?.status === 'pending' ? (
        <WaitingNotice message={result.message} />
      ) : null}
      <div className="actions" style={{ display: 'flex', gap: 8, marginTop: 16 }}>
        <Button onClick={onBack} disabled={busy}>
          Back
        </Button>
        <Button variant="primary" busy={busy} onClick={submit}>
          {busy ? 'Contacting the group…' : 'Join group'}
        </Button>
      </div>
    </>
  );
}

function WaitingNotice({ message }: { message: string }) {
  return (
    <div className="waiting-visual">
      <Notice>{message}</Notice>
      <span className="muted">
        Once an admin approves, the drive appears. Keep this PC online.
      </span>
    </div>
  );
}

/** A PC that used an invite and waits for approval (or was declined). */
function PendingJoin(): React.ReactElement {
  const snapshot = useStore((s) => s.snapshot);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="gate">
      <div className="gate-card" style={{ maxWidth: 560 }}>
        <div className="gate-head">
          <img className="brand-mark brand-image" src={helixMark} alt="" />
          <div>
            <h1>Waiting for an admin to approve you</h1>
            <p>
              You asked to join “{snapshot?.group?.groupName ?? 'the group'}”. The drive appears
              here as soon as a member with admin rights accepts your request.
            </p>
          </div>
        </div>
        <div className="waiting-visual" style={{ padding: '10px 0 20px' }}>
          <span className="spinner" />
          <span style={{ userSelect: 'text' }}>
            This PC: {snapshot?.self.displayName} · {snapshot?.group?.groupName ?? ''}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {confirming ? (
            <>
              <Button
                variant="danger"
                busy={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await expect(api().leaveGroup(false));
                    await store.refresh();
                  } catch (err) {
                    store.toast('error', err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                    setConfirming(false);
                  }
                }}
              >
                Withdraw request
              </Button>
              <Button onClick={() => setConfirming(false)}>Keep waiting</Button>
            </>
          ) : (
            <>
              <Button onClick={() => void store.refresh()}>Check again</Button>
              <Button variant="danger" onClick={() => setConfirming(true)}>
                Withdraw this request
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
