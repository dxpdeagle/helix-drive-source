import React, { useCallback, useEffect, useState } from 'react';
import type { ConflictView } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, dateTimeText } from '../format';
import { store, useStore } from '../state';
import { Badge, Button, EmptyState, Notice, Spinner } from '../components/ui';
import { IconConflict, IconRefresh } from '../components/icons';

/**
 * Two members edited the same file and the node kept both versions. The gang
 * decides which one the drive keeps ("choose", discarding the other at the
 * next garbage collection) or keeps both as separate files.
 */
export function Conflicts(): React.ReactElement {
  const canWrite = useStore((s) => s.snapshot?.self.capabilities.includes('write') ?? false);
  const conflictCount = useStore((s) => s.snapshot?.counts.conflictCount ?? 0);
  const [items, setItems] = useState<ConflictView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const list = await expect(api().conflictList());
      setItems(list);
      setError(null);
    } catch (err) {
      setItems([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, conflictCount]);

  if (items === null) {
    return (
      <div className="view">
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 300 }}>
          <Spinner />
        </div>
      </div>
    );
  }

  return (
    <div className="view">
      {!canWrite ? (
        <Notice tone="warn">
          You need edit rights to resolve conflicts; you can see what is waiting below.
        </Notice>
      ) : null}
      {error ? (
        <div className="card" style={{ marginTop: 12 }}>
          <Notice tone="bad">Could not load conflicts: {error}</Notice>
          <Button small style={{ marginTop: 10 }} onClick={() => void load()}>
            <IconRefresh size={13} /> Try again
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState icon={<IconConflict size={24} />} title="No conflicts">
            When two members change the same file without seeing each other's copy, both versions
            are kept here until someone picks one.
          </EmptyState>
        </div>
      ) : (
        <>
          <Notice>
            {items.length} conflicted file{items.length === 1 ? '' : 's'} waiting. Pick which version
            the drive keeps - the other copy is cleaned up afterwards - or keep both as separate files.
          </Notice>
          {items.map((conflict) => (
            <ConflictCard
              key={conflict.nodeId}
              conflict={conflict}
              canWrite={canWrite}
              busy={busy}
              setBusy={setBusy}
              choose={choices[conflict.nodeId] ?? conflict.versions[0]?.id ?? ''}
              onChoose={(id) => setChoices((prev) => ({ ...prev, [conflict.nodeId]: id }))}
              onResolved={async () => {
                setChoices((prev) => {
                  const next = { ...prev };
                  delete next[conflict.nodeId];
                  return next;
                });
                await store.refresh();
              }}
            />
          ))}
        </>
      )}
    </div>
  );
}

function ConflictCard({
  conflict,
  canWrite,
  busy,
  setBusy,
  choose,
  onChoose,
  onResolved,
}: {
  conflict: ConflictView;
  canWrite: boolean;
  busy: boolean;
  setBusy: (b: boolean) => void;
  choose: string;
  onChoose: (id: string) => void;
  onResolved: () => Promise<void>;
}): React.ReactElement {
  const name = conflict.path.split('/').pop() ?? conflict.path;

  const resolve = async (mode: 'choose' | 'keepBoth') => {
    setBusy(true);
    try {
      await expect(api().resolveConflict(conflict.nodeId, choose, mode));
      store.toast('success', mode === 'keepBoth' ? 'Both copies now exist as separate files.' : `"${name}" resolved.`);
      await onResolved();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" style={{ marginTop: 14 }}>
      <h3 className="card-title">
        <IconConflict size={15} /> {name}
        <span className="aux" style={{ userSelect: 'text' }}>{conflict.path}</span>
      </h3>
      <div style={{ display: 'grid', gap: 6 }}>
        {conflict.versions.map((version, i) => (
          <label
            key={version.id}
            style={{
              display: 'flex',
              gap: 10,
              alignItems: 'center',
              padding: '8px 10px',
              border: '1px solid var(--border)',
              borderRadius: 9,
              cursor: 'pointer',
              background: choose === version.id ? 'var(--bg-subtle)' : undefined,
            }}
          >
            <input
              type="radio"
              name={`conflict-${conflict.nodeId}`}
              checked={choose === version.id}
              onChange={() => onChoose(version.id)}
              style={{ accentColor: 'var(--accent)' }}
            />
            <span style={{ fontWeight: 500 }}>{bytesText(version.size)}</span>
            <span className="muted">by {version.authorName}</span>
            <span style={{ flex: 1 }} />
            {i === 0 ? <Badge tone="accent">first seen</Badge> : null}
            <span className="muted">{dateTimeText(version.createdAt)}</span>
          </label>
        ))}
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <Button variant="primary" disabled={!canWrite || busy} busy={busy} onClick={() => void resolve('choose')}>
          Keep the selected version
        </Button>
        <Button disabled={!canWrite || busy} busy={busy} onClick={() => void resolve('keepBoth')}>
          Keep both copies
        </Button>
      </div>
    </section>
  );
}
