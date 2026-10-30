import React, { useCallback, useEffect, useState } from 'react';
import type { FileEntry, GroupSnapshot } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, relativeText } from '../format';
import { store } from '../state';
import {
  Button,
  ConfirmModal,
  EmptyState,
  Notice,
  Spinner,
} from '../components/ui';
import { IconFolder, IconRestore, IconTrash } from '../components/icons';

/**
 * Everything deleted from the drive, with who removed it and when. Restoring
 * puts the entry back; purging is permanent for the whole group and discards
 * the stored chunks at the next cleanup.
 */
export function Trash({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const canRestore = snapshot.self.capabilities.includes('restore');
  const retention = snapshot.settings?.trashRetentionDays ?? 30;
  const [items, setItems] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<FileEntry | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await expect(api().trashList());
      setItems(list);
      setError(null);
    } catch (err) {
      setItems([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (entry: FileEntry) => {
    setBusyId(entry.nodeId);
    try {
      const back = await expect(api().restore(entry.nodeId));
      store.toast('success', `"${back.name}" restored to the drive.`);
      await store.refresh();
      await load();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const purge = async (entry: FileEntry) => {
    setBusyId(entry.nodeId);
    setPurgeTarget(null);
    try {
      await expect(api().purge(entry.nodeId));
      store.toast('success', `"${entry.name}" deleted permanently.`);
      await store.refresh();
      await load();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="view">
      {!canRestore ? (
        <Notice tone="warn">
          Restoring and deleting forever needs editor or admin rights.
        </Notice>
      ) : null}
      {error ? (
        <div className="card" style={{ marginTop: 12 }}>
          <Notice tone="bad">Could not load the trash: {error}</Notice>
          <Button small style={{ marginTop: 10 }} onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : items === null ? (
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 300 }}>
          <Spinner />
        </div>
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState icon={<IconTrash size={24} />} title="The trash is empty">
            Deleted files and folders wait here for {retention} days before the group cleans them
            up. Nothing is currently discarded.
          </EmptyState>
        </div>
      ) : (
        <section className="card">
          <h3 className="card-title">
            <IconTrash size={15} /> Deleted items
            <span className="aux">
              kept for {retention} days · {items.length} item{items.length === 1 ? '' : 's'}
            </span>
          </h3>
          <Notice>
            Deleted entries are visible to the whole group. Anyone with edit rights can restore
            them; purging is permanent for everyone and frees the storage they were using.
          </Notice>
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th style={{ width: 110 }}>Size</th>
                <th style={{ width: 140 }}>Deleted</th>
                <th style={{ width: 190 }} aria-label="actions" />
              </tr>
            </thead>
            <tbody>
              {items.map((entry) => (
                <tr key={entry.nodeId}>
                  <td>
                    <div className="row">
                      <span className={`file-icon ${entry.kind}`}>
                        {entry.kind === 'dir' ? <IconFolder size={15} /> : <IconTrash size={15} />}
                      </span>
                      <div className="fname" style={{ userSelect: 'text' }}>
                        {entry.name}
                        <span className="sub">
                          from {parentText(entry.path)} · by {entry.deletedByName || 'a member'}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td className="muted">{entry.kind === 'dir' ? '—' : bytesText(entry.size)}</td>
                  <td className="muted" title={entry.deletedAt ? new Date(entry.deletedAt).toLocaleString() : undefined}>
                    {entry.deletedAt ? relativeText(entry.deletedAt) : '—'}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <span style={{ display: 'inline-flex', gap: 6 }}>
                      <Button small disabled={!canRestore} busy={busyId === entry.nodeId} onClick={() => void restore(entry)}>
                        <IconRestore size={13} /> Restore
                      </Button>
                      <Button
                        small
                        variant="danger"
                        disabled={!canRestore || busyId === entry.nodeId}
                        onClick={() => setPurgeTarget(entry)}
                      >
                        Delete forever
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {purgeTarget ? (
        <ConfirmModal
          title={`Delete "${purgeTarget.name}" forever?`}
          sub={
            purgeTarget.kind === 'dir'
              ? 'The folder and everything inside it is removed for every member. Chunks shared with other files are kept.'
              : 'This version history is removed for every member and the storage is reclaimed.'
          }
          confirmLabel="Delete forever"
          danger
          busy={busyId === purgeTarget.nodeId}
          onClose={() => setPurgeTarget(null)}
          onConfirm={() => void purge(purgeTarget)}
        />
      ) : null}
    </div>
  );
}

function parentText(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? 'the drive root' : path.slice(0, idx);
}
