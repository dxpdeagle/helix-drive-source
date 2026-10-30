import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FileEntry, GroupSnapshot, VersionView } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, dateText } from '../format';
import { store, useStore } from '../state';
import {
  ActionMenu,
  Badge,
  Button,
  ConfirmModal,
  EmptyState,
  Field,
  Modal,
  Notice,
  Spinner,
} from '../components/ui';
import {
  IconConflict,
  IconDrive,
  IconFile,
  IconFolder,
  IconFolderPlus,
  IconHistory,
  IconMove,
  IconOpen,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
} from '../components/icons';

/**
 * The shared drive browser. Everything here talks to the node's virtual file
 * system through IPC; "opening" a file streams it to a temp folder and hands
 * it to Windows, which appears as a normal app transfer on the Transfers page.
 */

const AVAIL: Record<FileEntry['availability'], { label: string; tone?: 'good' | 'warn' }> = {
  available: { label: 'Synced', tone: 'good' },
  local: { label: 'On this PC' },
  syncing: { label: 'Syncing' },
  pending: { label: 'Replicating' },
  unavailable: { label: 'Hosts offline', tone: 'warn' },
};

export function Files({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const path = useStore((s) => s.path);
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [folderParent, setFolderParent] = useState<string | null>(null);
  const [contextTarget, setContextTarget] = useState<{ entry: FileEntry; x: number; y: number } | null>(null);
  const [moveTarget, setMoveTarget] = useState<FileEntry | null>(null);
  const [copyTarget, setCopyTarget] = useState<FileEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [historyTarget, setHistoryTarget] = useState<FileEntry | null>(null);

  const canWrite = snapshot.self.capabilities.includes('write');
  const canDelete = snapshot.self.capabilities.includes('delete');
  const searching = query.trim().length > 0;

  const reload = () => setReloadTick((n) => n + 1);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      const run = searching ? api().searchFiles(query.trim()) : api().listFiles(path);
      run
        .then((list) => {
          if (alive) {
            setEntries(expectSync(list));
            setError(null);
          }
        })
        .catch((err) => {
          if (alive) {
            setEntries([]);
            setError(err instanceof Error ? err.message : String(err));
          }
        });
    }, searching ? 250 : 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, query, reloadTick]);

  const open = async (entry: FileEntry) => {
    try {
      await expect(api().openFile(entry.path));
      store.toast('info', `Preparing "${entry.name}" - it opens in its default app when finished.`);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const shown = entries ?? [];
  const sorted = [...shown].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });

  return (
    <div className="view">
      <Notice tone="warn">Open downloads a temporary copy; edits to that copy do not sync back automatically. Use the mounted Explorer drive for direct saves when Windows enumeration works, or add the edited copy again here.</Notice>
      {snapshot.group ? <DriveStorage snapshot={snapshot} /> : null}
      <div className="row wrap" style={{ marginBottom: 12 }}>
        <Button small variant="primary" disabled={!canWrite} onClick={() => setFolderParent(path)}>
          <IconFolderPlus size={14} /> New folder
        </Button>
        <AddFilesButton disabled={!canWrite} dir={path} onAdded={reload} />
        <span style={{ flex: 1 }} />
        <Button small variant="subtle" onClick={reload} aria-label="Refresh folder">
          <IconRefresh size={14} />
        </Button>
        <span className="bar-chip">
          <IconSearch size={14} />
          <input
            className="input search-input"
            value={query}
            placeholder="Search the whole drive"
            onChange={(e) => setQuery(e.target.value)}
          />
        </span>
      </div>

      {searching ? (
        <div className="row" style={{ marginBottom: 10 }}>
          <span className="muted">
            Results for "{query.trim()}" across every folder.{' '}
            <button
              style={{ padding: 0, background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: 'inherit' }}
              onClick={() => setQuery('')}
            >
              Back to {path === '/' ? 'the drive root' : 'the folder'}
            </button>
          </span>
        </div>
      ) : (
        <CrumbBar path={path} />
      )}

      {!canWrite ? (
        <Notice tone="warn" >You have read-only access. Ask an admin to invite you as an editor to add or change files.</Notice>
      ) : null}

      {error ? (
        <div className="card" style={{ marginTop: 12 }}>
          <Notice tone="bad">Could not read this folder: {error}</Notice>
          <Button small style={{ marginTop: 10 }} onClick={reload}>
            Try again
          </Button>
        </div>
      ) : entries === null ? (
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 300 }}>
          <Spinner />
        </div>
      ) : sorted.length === 0 ? (
        <div className="card" style={{ marginTop: 12 }}>
          {searching ? (
            <EmptyState icon={<IconSearch size={24} />} title="No matches">
              Nothing in the drive matches "{query.trim()}".
            </EmptyState>
          ) : path === '/' ? (
            <EmptyState
              icon={<IconFolder size={24} />}
              title="The shared drive is empty"
              action={
                canWrite ? (
                  <Button variant="primary" onClick={() => setFolderParent(path)}>
                    <IconPlus size={14} /> Create the first folder
                  </Button>
                ) : undefined
              }
            >
              {canWrite
                ? 'Add folders and files, or wait for other members to fill it.'
                : 'Nothing has been shared yet. Editors and admins can add files.'}
            </EmptyState>
          ) : (
            <EmptyState icon={<IconFolder size={24} />} title="This folder is empty">
              {canWrite ? 'Drag files in with "Add files" above.' : 'Nothing shared in here yet.'}
            </EmptyState>
          )}
        </div>
      ) : (
        <section className="card" style={{ padding: '4px 8px 8px' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th style={{ width: 90 }}>Size</th>
                <th style={{ width: 150 }}>Modified</th>
                <th style={{ width: 140 }}>Status</th>
                <th style={{ width: 46 }} aria-label="actions" />
              </tr>
            </thead>
            <tbody>
              {sorted.map((entry) => (
                <FileRow
                  key={entry.nodeId}
                  entry={entry}
                  snapshot={snapshot}
                  canDelete={canDelete}
                  canWrite={canWrite}
                  onOpen={entry.kind === 'file' ? () => void open(entry) : undefined}
                  onEnter={entry.kind === 'dir' && !searching ? () => store.setPath(entry.path) : undefined}
                  onMove={() => setMoveTarget(entry)}
                  onCopy={() => setCopyTarget(entry)}
                  onRename={() => setRenameTarget(entry)}
                  onDelete={() => setDeleteTarget(entry)}
                  onHistory={() => setHistoryTarget(entry)}
                  onContextMenu={(event) => { event.preventDefault(); setContextTarget({ entry, x: event.clientX, y: event.clientY }); }}
                />
              ))}
            </tbody>
          </table>
        </section>
      )}

      {contextTarget ? (
        <FileContextMenu
          entry={contextTarget.entry} x={contextTarget.x} y={contextTarget.y}
          canWrite={canWrite} canDelete={canDelete}
          onClose={() => setContextTarget(null)}
          onOpen={() => { const entry = contextTarget.entry; if (entry.kind === 'dir') store.setPath(entry.path); else void open(entry); }}
          onNewFolder={() => setFolderParent(contextTarget.entry.path)}
          onMove={() => setMoveTarget(contextTarget.entry)}
          onCopy={() => setCopyTarget(contextTarget.entry)}
          onRename={() => setRenameTarget(contextTarget.entry)}
          onDelete={() => setDeleteTarget(contextTarget.entry)}
          onHistory={() => setHistoryTarget(contextTarget.entry)}
        />
      ) : null}
      {folderParent !== null ? (
        <NewFolderModal
          parentPath={folderParent}
          canWrite={canWrite}
          onClose={() => setFolderParent(null)}
          onCreated={() => {
            setFolderParent(null);
            reload();
          }}
        />
      ) : null}
      {renameTarget ? (
        <RenameModal
          entry={renameTarget}
          onClose={() => setRenameTarget(null)}
          onDone={(next) => {
            setRenameTarget(null);
            if (next) retargetStorePath(path, renameTarget.path, next);
            reload();
          }}
        />
      ) : null}
      {moveTarget ? (
        <MoveModal
          entry={moveTarget}
          searching={searching}
          onClose={() => setMoveTarget(null)}
          onDone={() => {
            setMoveTarget(null);
            reload();
          }}
        />
      ) : null}
      {copyTarget ? (
        <MoveModal
          entry={copyTarget}
          searching={searching}
          mode="copy"
          onClose={() => setCopyTarget(null)}
          onDone={() => { setCopyTarget(null); reload(); }}
        />
      ) : null}
      {deleteTarget ? (
        <ConfirmModal
          title={`Delete "${deleteTarget.name}"?`}
          sub={
            deleteTarget.kind === 'dir'
              ? 'The folder and everything in it moves to the group trash. Members can restore it for as long as the group keeps trash.'
              : 'The file moves to the group trash and can be restored while it stays there.'
          }
          confirmLabel="Move to trash"
          busy={false}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => {
            const target = deleteTarget;
            setDeleteTarget(null);
            void (async () => {
              try {
                await expect(api().deleteEntry(target.path));
                store.toast('success', `"${target.name}" moved to trash.`);
                reload();
              } catch (err) {
                store.toast('error', err instanceof Error ? err.message : String(err));
              }
            })();
          }}
        />
      ) : null}
      {historyTarget ? (
        <HistoryModal
          entry={historyTarget}
          canWrite={canWrite}
          onClose={() => setHistoryTarget(null)}
        />
      ) : null}
    </div>
  );
}

/** Unwrap IpcResult array responses inline (keeps load effects compact). */
function expectSync(result: { ok: boolean; data?: FileEntry[]; error?: string }): FileEntry[] {
  if (!result.ok) throw new Error(result.error || 'The drive could not be read.');
  return result.data ?? [];
}

/* --- breadcrumbs ---------------------------------------------------------- */

function CrumbBar({ path }: { path: string }): React.ReactElement {
  const parts = path === '/' ? [] : path.split('/').filter(Boolean);
  return (
    <div className="crumbs" style={{ marginBottom: 10 }}>
      <button onClick={() => store.setPath('/')}>Drive</button>
      {parts.map((part, i) => {
        const target = '/' + parts.slice(0, i + 1).join('/');
        const last = i === parts.length - 1;
        return (
          <React.Fragment key={target}>
            <span className="sep">›</span>
            {last ? (
              <span className="current">{part}</span>
            ) : (
              <button onClick={() => store.setPath(target)}>{part}</button>
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

/** After a rename, keep the open folder stable if it sat under the old path. */
function retargetStorePath(current: string, oldPath: string, nextEntry: FileEntry): void {
  if (current === oldPath) {
    store.setPath(nextEntry.kind === 'dir' ? nextEntry.path : parentOf(nextEntry.path));
  } else if (current.startsWith(oldPath + '/')) {
    const rest = current.slice(oldPath.length);
    if (nextEntry.kind === 'dir') store.setPath(nextEntry.path + rest);
    else store.setPath('/');
  }
}

function parentOf(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

/* --- rows ------------------------------------------------------------------ */

function FileContextMenu({
  entry, x, y, canWrite, canDelete, onClose, onOpen, onNewFolder, onMove, onCopy, onRename, onDelete, onHistory,
}: {
  entry: FileEntry; x: number; y: number; canWrite: boolean; canDelete: boolean; onClose: () => void;
  onOpen: () => void; onNewFolder: () => void; onMove: () => void; onCopy: () => void;
  onRename: () => void; onDelete: () => void; onHistory: () => void;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const outside = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    const keys = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', outside);
    window.addEventListener('keydown', keys);
    return () => { window.removeEventListener('mousedown', outside); window.removeEventListener('keydown', keys); };
  }, [onClose]);
  const run = (action: () => void) => { onClose(); action(); };
  return createPortal(
    <div ref={ref} className="file-context-menu" role="menu" style={{ top: Math.max(8, Math.min(y, window.innerHeight - 300)), left: Math.max(8, Math.min(x, window.innerWidth - 230)) }}>
      <button role="menuitem" onClick={() => run(onOpen)}>{entry.kind === 'dir' ? 'Open folder' : 'Open'}</button>
      {entry.kind === 'dir' ? <button role="menuitem" disabled={!canWrite} onClick={() => run(onNewFolder)}>New folder</button> : null}
      <hr />
      {entry.kind === 'file' ? <button role="menuitem" onClick={() => run(onHistory)}>Version history…</button> : null}
      <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onMove)}>Move to…</button>
      <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onCopy)}>Copy to…</button>
      <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onRename)}>Rename…</button>
      <hr />
      <button className="danger" role="menuitem" disabled={!canDelete || entry.hasConflict} onClick={() => run(onDelete)}>Move to trash</button>
    </div>,
    document.body,
  );
}
function FileRow({
  entry,
  snapshot,
  canDelete,
  canWrite,
  onOpen,
  onEnter,
  onMove,
  onCopy,
  onRename,
  onDelete,
  onHistory,
  onContextMenu,
}: {
  entry: FileEntry;
  snapshot: GroupSnapshot;
  canDelete: boolean;
  canWrite: boolean;
  onOpen?: () => void;
  onEnter?: () => void;
  onMove: () => void;
  onCopy: () => void;
  onRename: () => void;
  onDelete: () => void;
  onHistory: () => void;
  onContextMenu: (event: React.MouseEvent<HTMLTableRowElement>) => void;
}): React.ReactElement {
  const avail = AVAIL[entry.availability];
  const locker = entry.lockedBy
    ? snapshot.members.find((m) => m.deviceId === entry.lockedBy)
    : undefined;
  return (
    <tr className={onEnter ? 'rowlink' : undefined} onContextMenu={onContextMenu}>
      <td>
        <div
          className="row"
          style={{ cursor: onEnter || onOpen ? (onEnter ? 'pointer' : 'default') : 'default' }}
          onClick={onEnter}
          onDoubleClick={() => {
            if (onOpen) onOpen();
            else if (onEnter) onEnter();
          }}
        >
          <span className={`file-icon ${entry.kind}`}>
            {entry.kind === 'dir' ? <IconFolder size={16} /> : <IconFile size={16} />}
          </span>
          <div className="fname">
            {entry.name}
            <span className="sub">
              {searchingSub(entry, snapshot)}
              {locker ? ` · open by ${locker.displayName}` : ''}
            </span>
          </div>
          {entry.hasConflict ? (
            <span style={{ color: 'var(--warn)' }} title="Two edits collided. Open the Conflicts page to resolve.">
              <IconConflict size={15} />
            </span>
          ) : null}
        </div>
      </td>
      <td className="muted">{entry.kind === 'dir' ? '—' : bytesText(entry.size)}</td>
      <td className="muted" title={entry.modifiedByName}>
        {dateText(entry.modifiedAt)}
      </td>
      <td>
        <div className="row wrap" style={{ gap: 4 }}>
          <Badge tone={avail.tone}>{avail.label}</Badge>
          {entry.kind === 'file' ? (
            <span className="muted">
              ×{entry.copies} copy · v{entry.versionCount}
            </span>
          ) : null}
        </div>
      </td>
      <td style={{ textAlign: 'right' }}>
        <ActionMenu
          compact
          items={[
            ...(entry.kind === 'file'
              ? [{ label: 'Open', icon: <IconOpen size={14} />, onClick: onOpen }]
              : [{ label: 'Open folder', icon: <IconFolder size={14} />, onClick: onEnter }]),
            { label: 'Version history…', icon: <IconHistory size={14} />, disabled: entry.kind !== 'file', onClick: onHistory },
            { label: 'Move to…', icon: <IconMove size={14} />, disabled: entry.hasConflict || !onMove, onClick: onMove },
            { label: 'Copy to…', icon: <IconMove size={14} />, disabled: !canWrite || entry.hasConflict, onClick: onCopy },
            { label: 'Rename…', icon: <IconPencil size={14} />, disabled: entry.hasConflict, onClick: onRename },
            { label: '-' },
            {
              label: 'Delete',
              icon: <IconTrash size={14} />,
              danger: true,
              disabled: !canDelete || entry.hasConflict,
              onClick: onDelete,
            },
          ]}
        />
      </td>
    </tr>
  );
}

function searchingSub(entry: FileEntry, snapshot: GroupSnapshot): string {
  const base =
    entry.kind === 'dir'
      ? `${entry.childCount ?? 0} item${(entry.childCount ?? 0) === 1 ? '' : 's'}`
      : `added by ${entry.createdByName || 'a member'}`;
  const parent = parentOf(entry.path);
  return `${base} · in ${parent === '/' ? 'the drive root' : parent}`;
}

/* --- toolbar: add files --------------------------------------------------- */

function AddFilesButton({
  disabled,
  dir,
  onAdded,
}: {
  disabled: boolean;
  dir: string;
  onAdded: () => void;
}): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const pick = async () => {
    setBusy(true);
    try {
      const files = await expect(api().pickFiles());
      if (!disabled && files.length > 0) {
        await expect(api().addFiles(dir, files));
        store.toast('info', `Adding ${files.length} file${files.length === 1 ? '' : 's'}… progress is on the Transfers page.`);
        onAdded();
      }
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button small disabled={disabled} busy={busy} onClick={() => void pick()}>
      <IconPlus size={14} /> Add files
    </Button>
  );
}

/* --- modals ---------------------------------------------------------------- */

const NAME_BAD = ['/', '\\'];

function validName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Enter a name.';
  if (NAME_BAD.some((c) => trimmed.includes(c))) return 'A name cannot contain / or \\.';
  if (trimmed === '.' || trimmed === '..') return 'Enter a different name.';
  return null;
}

function NewFolderModal({
  parentPath,
  canWrite,
  onClose,
  onCreated,
}: {
  parentPath: string;
  canWrite: boolean;
  onClose: () => void;
  onCreated: () => void;
}): React.ReactElement {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const invalid = validName(name);

  const create = async () => {
    setBusy(true);
    try {
      const entry = await expect(api().mkdir(parentPath, name.trim()));
      store.toast('success', `Folder "${entry.name}" created.`);
      onCreated();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="New folder" sub={`Inside ${parentPath === '/' ? 'the drive root' : parentPath}`} onClose={onClose}>
      <Field label="Folder name" error={invalid ?? undefined}>
        <input
          className="input"
          value={name}
          autoFocus
          placeholder="e.g. Invoices"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !invalid && !busy) void create();
          }}
        />
      </Field>
      {!canWrite ? <Notice tone="bad">You do not have write access.</Notice> : null}
      <div className="actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!!invalid} busy={busy} onClick={() => void create()}>
          Create
        </Button>
      </div>
    </Modal>
  );
}

function RenameModal({
  entry,
  onClose,
  onDone,
}: {
  entry: FileEntry;
  onClose: () => void;
  onDone: (nextEntry: FileEntry) => void;
}): React.ReactElement {
  const [name, setName] = useState(entry.name);
  const [busy, setBusy] = useState(false);
  const invalid = validName(name);
  const unchanged = name.trim() === entry.name;

  const rename = async () => {
    setBusy(true);
    try {
      const next = await expect(api().rename(entry.path, name.trim()));
      store.toast('success', `Renamed to "${next.name}".`);
      onDone(next);
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="Rename" sub={entry.path} onClose={onClose}>
      <Field label="New name" error={invalid ?? undefined}>
        <input
          className="input"
          value={name}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !invalid && !unchanged && !busy) void rename();
          }}
        />
      </Field>
      <div className="actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!!invalid || unchanged} busy={busy} onClick={() => void rename()}>
          Rename
        </Button>
      </div>
    </Modal>
  );
}

/** Browse-for-destination dialog over the virtual directories. */
function MoveModal({
  entry,
  searching,
  mode = 'move',
  onClose,
  onDone,
}: {
  entry: FileEntry;
  searching: boolean;
  mode?: 'move' | 'copy';
  onClose: () => void;
  onDone: () => void;
}): React.ReactElement {
  const [dir, setDir] = useState(parentOf(entry.path));
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copyName, setCopyName] = useState(entry.name);

  useEffect(() => {
    let alive = true;
    api()
      .listFiles(dir)
      .then((result) => {
        if (!alive) return;
        if (result.ok) {
          setEntries(result.data);
          setError(null);
        } else {
          setEntries([]);
          setError(result.error ?? 'Could not list that folder.');
        }
      })
      .catch((err) => {
        if (alive) {
          setEntries([]);
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      alive = false;
    };
  }, [dir]);

  const dirs = (entries ?? []).filter((e) => e.kind === 'dir' && e.path !== entry.path);
  const targetName = mode === 'copy' ? copyName.trim() : entry.name;
  const nameTaken = (entries ?? []).some((e) => e.name === targetName && e.path !== entry.path);
  const insideSelf = entry.kind === 'dir' && (dir === entry.path || dir.startsWith(entry.path + '/'));
  const targetPath = dir === '/' ? '/' + targetName : `${dir}/${targetName}`;
  const samePath = targetPath === entry.path;
  const blocked = insideSelf || nameTaken || samePath || (mode === 'copy' && !targetName);

  const move = async () => {
    setBusy(true);
    try {
      if (mode === 'copy') {
        await expect(api().copyEntry(entry.path, dir, targetName));
        store.toast('success', `"${entry.name}" copied.`);
      } else {
        await expect(api().move(entry.path, dir));
        store.toast('success', `"${entry.name}" moved.`);
      }
      onDone();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={`${mode === 'copy' ? 'Copy' : 'Move'} "${entry.name}"`} sub={mode === 'copy' ? 'Pick where to put a copy.' : 'Pick the folder it should live in.'} onClose={onClose} wide>
      <div className="crumbs" style={{ marginBottom: 8 }}>
        <button
          onClick={() => setDir(parentOf(dir))}
          disabled={dir === '/'}
          style={{ opacity: dir === '/' ? 0.4 : undefined }}
        >
          ↑ Up
        </button>
        <span className="sep">·</span>
        <span className="current" style={{ userSelect: 'text' }}>
          {dir === '/' ? 'Drive root' : dir}
        </span>
      </div>
      {entries === null ? (
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 140 }}>
          <Spinner />
        </div>
      ) : (
        <div style={{ border: '1px solid var(--border)', borderRadius: 10, maxHeight: 260, overflow: 'auto' }}>
          <ul className="list-flush">
            {dirs.map((d) => (
              <li key={d.nodeId} style={{ gap: 8 }}>
                <IconFolder size={15} />
                <span style={{ fontWeight: 500 }}>{d.name}</span>
                <span style={{ flex: 1 }} />
                <Button small variant="subtle" onClick={() => setDir(d.path)}>
                  Enter
                </Button>
              </li>
            ))}
            {dirs.length === 0 ? (
              <li style={{ color: 'var(--text-faint)' }}>No sub-folders here.</li>
            ) : null}
          </ul>
        </div>
      )}
      {mode === 'copy' ? (
        <label className="field" style={{ marginTop: 10 }}>
          <span className="muted">Name for the copy</span>
          <input className="input" value={copyName} onChange={(e) => setCopyName(e.target.value)} />
        </label>
      ) : null}
      {blocked ? (
        <Notice tone="warn">
          {insideSelf
            ? 'A folder cannot be copied or moved inside itself.'
            : nameTaken
              ? 'Something with that name already exists in the destination.'
              : samePath
                ? 'Choose a new name for a copy in the same folder.'
                : 'Enter a name for the copy.'}
        </Notice>
      ) : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
      {searching ? <p className="muted">Tip: clear the search to see the item leave the list.</p> : null}
      <div className="actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={blocked || entries === null} busy={busy} onClick={() => void move()}>
          {mode === 'copy' ? 'Copy here' : 'Move here'}
        </Button>
      </div>
    </Modal>
  );
}

function HistoryModal({
  entry,
  canWrite,
  onClose,
}: {
  entry: FileEntry;
  canWrite: boolean;
  onClose: () => void;
}): React.ReactElement {
  const [versions, setVersions] = useState<VersionView[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    api()
      .history(entry.nodeId)
      .then((result) => {
        if (!mounted.current) return;
        if (result.ok) {
          setVersions([...result.data].sort((a, b) => b.createdAt - a.createdAt));
          if (result.data.length > 0) setSelected(result.data[0].id);
        } else {
          setError(result.error ?? 'History is not available.');
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    return () => {
      mounted.current = false;
    };
  }, [entry.nodeId]);

  const revert = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      await expect(api().revert(entry.nodeId, selected));
      store.toast('success', `"${entry.name}" restored to the chosen version as the newest change.`);
      onClose();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={`Version history - "${entry.name}"`} sub="Older copies stay recoverable. Restoring adds the picked version as the newest one." onClose={onClose}>
      {versions === null ? (
        error ? (
          <Notice tone="bad">{error}</Notice>
        ) : (
          <div style={{ display: 'grid', placeItems: 'center', minHeight: 120 }}>
            <Spinner />
          </div>
        )
      ) : (
        <div style={{ border: '1px solid var(--border)', borderRadius: 10, maxHeight: 280, overflow: 'auto' }}>
          <ul className="list-flush">
            {versions.map((v, i) => (
              <li key={v.id} style={{ cursor: 'pointer' }} onClick={() => setSelected(v.id)} title={v.contentHash}>
                <input type="radio" checked={selected === v.id} readOnly style={{ accentColor: 'var(--accent)' }} />
                <span style={{ fontWeight: 500 }}>
                  {i === 0 ? 'Current' : `${dateText(v.createdAt)}`}{' '}
                  <span className="muted">· {bytesText(v.size)} · by {v.authorName}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!canWrite ? <Notice tone="warn">You need edit rights to restore an old version.</Notice> : null}
      <div className="actions">
        <Button onClick={onClose}>Close</Button>
        <Button variant="primary" disabled={!canWrite || !selected} busy={busy} onClick={() => void revert()}>
          Restore selected version
        </Button>
      </div>
    </Modal>
  );
}

/**
 * The drive's real figures, shown where files are browsed. The driver-backed
 * mount reports the same numbers to Explorer; the WebDAV fallback repeats this
 * PC's disk instead, so these are the numbers to trust.
 */
function DriveStorage({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const offered = snapshot.group?.contributionBytes ?? 0;
  const stored = snapshot.storage?.pinnedBytes ?? snapshot.members.find((m) => m.isSelf)?.storedBytes ?? 0;
  const volume = /^[A-Za-z]:/.exec(snapshot.group?.storageRoot ?? '')?.[0].toUpperCase() ?? '';
  return (
    <div
      className="row wrap"
      style={{ marginBottom: 10 }}
      title="These numbers come from Helix. The bundled driver shows them in Explorer; the WebDAV fallback copies this PC's disk instead."
    >
      <IconDrive size={14} />
      <span className="muted">
        <strong>{bytesText(offered)}</strong> offered{volume ? ` from ${volume}` : ''} ·{' '}
        <strong>{bytesText(stored)}</strong> stored here · <strong>{bytesText(snapshot.capacity.usable)}</strong> free for
        the group
      </span>
    </div>
  );
}
