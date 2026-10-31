import React, { useCallback, useEffect, useRef, useState } from 'react';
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

type FileViewMode = 'grid' | 'list';
type FileSortMode = 'name' | 'modified' | 'size' | 'type';
type FileGroupMode = 'none' | 'type' | 'availability';
type FileClipboard = { entry: FileEntry; action: 'copy' | 'cut' };
type FileContextTarget = { entry?: FileEntry; x: number; y: number };
type NewFileTemplate = { title: string; extension: string; content: string };

const NEW_FILE_TEMPLATES: NewFileTemplate[] = [
  { title: 'Text document', extension: '.txt', content: '' },
  { title: 'Python source file', extension: '.py', content: '# New Python source file\n' },
  { title: 'Rich text document', extension: '.rtf', content: '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Segoe UI;}}\\f0\\fs22 }' },
];

export function Files({ snapshot }: { snapshot: GroupSnapshot }): React.ReactElement {
  const path = useStore((s) => s.path);
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [folderParent, setFolderParent] = useState<string | null>(null);
  const [contextTarget, setContextTarget] = useState<FileContextTarget | null>(null);
  const [moveTarget, setMoveTarget] = useState<FileEntry | null>(null);
  const [copyTarget, setCopyTarget] = useState<FileEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [historyTarget, setHistoryTarget] = useState<FileEntry | null>(null);
  const [propertiesTarget, setPropertiesTarget] = useState<{ entry?: FileEntry; path: string; itemCount: number } | null>(null);
  const [newFileTarget, setNewFileTarget] = useState<{ parent: string; template: NewFileTemplate } | null>(null);
  const [fileClipboard, setFileClipboard] = useState<FileClipboard | null>(null);
  const [viewMode, setViewMode] = useState<FileViewMode>('grid');
  const [sortMode, setSortMode] = useState<FileSortMode>('name');
  const [groupMode, setGroupMode] = useState<FileGroupMode>('none');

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
    if (sortMode === 'modified') return b.modifiedAt - a.modifiedAt;
    if (sortMode === 'size') return b.size - a.size || a.name.localeCompare(b.name, undefined, { numeric: true });
    if (sortMode === 'type') {
      const typeOrder = a.kind.localeCompare(b.kind);
      if (typeOrder) return typeOrder;
      const extensionOrder = fileExtension(a.name).localeCompare(fileExtension(b.name));
      if (extensionOrder) return extensionOrder;
    }
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });
  const grouped = groupEntries(sorted, groupMode);

  const showContextMenu = (event: React.MouseEvent, entry?: FileEntry) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    setContextTarget({ entry, x: event.clientX, y: event.clientY });
  };

  const pasteEntry = async (destination = path) => {
    if (!fileClipboard) return;
    const source = fileClipboard.entry;
    if (fileClipboard.action === 'cut' && parentOf(source.path) === destination) return;
    try {
      if (fileClipboard.action === 'cut') {
        await expect(api().move(source.path, destination));
        setFileClipboard(null);
        store.toast('success', `Moved "${source.name}" here.`);
      } else {
        const destinationEntries = expectSync(await api().listFiles(destination));
        const name = copiedName(source.name, destinationEntries);
        await expect(api().copyEntry(source.path, destination, name));
        store.toast('success', `Copied "${source.name}" as "${name}".`);
      }
      reload();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="view file-manager-page">
      <Notice tone="warn">Opening a file downloads a temporary copy. Edits to that copy do not sync back automatically; import the edited file again or use the mounted Explorer drive when it works.</Notice>
      {snapshot.group ? <DriveStorage snapshot={snapshot} /> : null}
      <div className="file-manager-shell">
        <aside className="file-manager-sidebar">
          <div className="file-nav-heading">Folder tree</div>
          <FolderTree
            currentPath={path}
            refreshToken={reloadTick}
            onNavigate={(folder) => { setQuery(''); store.setPath(folder); }}
          />
        </aside>

        <main className="file-manager-main">
          <div className="file-manager-toolbar">
            <div className="file-manager-location">
              {searching ? (
                <div>
                  <strong>Search results</strong>
                  <span className="muted"> for “{query.trim()}” across the drive · <button className="file-inline-link" onClick={() => setQuery('')}>Back to folder</button></span>
                </div>
              ) : <CrumbBar path={path} />}
            </div>
            <div className="file-manager-actions">
              <Button small variant="primary" disabled={!canWrite} onClick={() => setFolderParent(path)}>
                <IconFolderPlus size={14} /> New folder
              </Button>
              <AddFilesButton disabled={!canWrite} dir={path} onAdded={reload} />
              <Button small variant="subtle" onClick={reload} aria-label="Refresh folder" title="Refresh">
                <IconRefresh size={14} />
              </Button>
            </div>
            <span className="bar-chip file-manager-search">
              <IconSearch size={14} />
              <input className="input search-input" value={query} placeholder="Search this drive" onChange={(e) => setQuery(e.target.value)} />
            </span>
          </div>

          {!canWrite ? <Notice tone="warn">You have read-only access. Ask an admin to invite you as an editor to add or change files.</Notice> : null}

          <div className="file-list-surface" onContextMenu={(event) => showContextMenu(event)}>
            {error ? (
              <div className="card file-empty-panel">
                <Notice tone="bad">Could not read this folder: {error}</Notice>
                <Button small style={{ marginTop: 10 }} onClick={reload}>Try again</Button>
              </div>
            ) : entries === null ? (
              <div className="card file-empty-panel"><Spinner /></div>
            ) : sorted.length === 0 ? (
              <div className="card file-empty-panel">
                {searching ? <EmptyState icon={<IconSearch size={24} />} title="No matches">Nothing in the drive matches “{query.trim()}”.</EmptyState> : (
                  <EmptyState icon={<IconFolder size={24} />} title={path === '/' ? 'The shared drive is empty' : 'This folder is empty'} action={canWrite ? <Button variant="primary" onClick={() => setFolderParent(path)}><IconPlus size={14} /> Create a folder</Button> : undefined}>
                    {canWrite ? 'Add folders and files, or wait for other members to share them.' : 'Nothing has been shared here yet.'}
                  </EmptyState>
                )}
              </div>
            ) : (
              <div className="file-groups">
                {grouped.map((group) => (
                  <section className="file-group" key={group.label || 'all'}>
                    {group.label ? <h3 className="file-group-heading">{group.label}<span>{group.entries.length}</span></h3> : null}
                    {viewMode === 'grid' ? (
                      <div className="file-grid">
                        {group.entries.map((entry) => <FileCard key={entry.nodeId} entry={entry} onOpen={() => { if (entry.kind === 'dir') { if (!searching) store.setPath(entry.path); } else void open(entry); }} onContextMenu={(event) => showContextMenu(event, entry)} />)}
                      </div>
                    ) : (
                      <section className="card file-list-card">
                        <table className="table">
                          <thead><tr><th>Name</th><th className="file-size-column">Size</th><th className="file-date-column">Modified</th><th className="file-status-column">Status</th><th style={{ width: 46 }} aria-label="actions" /></tr></thead>
                          <tbody>{group.entries.map((entry) => (
                            <FileRow key={entry.nodeId} entry={entry} snapshot={snapshot} canDelete={canDelete} canWrite={canWrite}
                              onOpen={entry.kind === 'file' ? () => void open(entry) : undefined}
                              onEnter={entry.kind === 'dir' && !searching ? () => store.setPath(entry.path) : undefined}
                              onMove={() => setMoveTarget(entry)} onCopy={() => setCopyTarget(entry)} onRename={() => setRenameTarget(entry)}
                              onDelete={() => setDeleteTarget(entry)} onHistory={() => setHistoryTarget(entry)}
                              onContextMenu={(event) => showContextMenu(event, entry)} />
                          ))}</tbody>
                        </table>
                      </section>
                    )}
                  </section>
                ))}
              </div>
            )}
          </div>
          <div className="file-manager-footer"><span>{sorted.length} item{sorted.length === 1 ? '' : 's'}</span><span>{viewMode === 'grid' ? 'Icons' : 'Details'} view · Right-click for actions</span></div>
        </main>
      </div>

      {contextTarget ? (
        <FileContextMenu
          entry={contextTarget.entry} x={contextTarget.x} y={contextTarget.y}
          canWrite={canWrite} canDelete={canDelete} hasClipboard={!!fileClipboard}
          viewMode={viewMode} sortMode={sortMode} groupMode={groupMode}
          onClose={() => setContextTarget(null)}
          onOpen={contextTarget.entry ? () => { const entry = contextTarget.entry!; if (entry.kind === 'dir') { setQuery(''); store.setPath(entry.path); } else void open(entry); } : undefined}
          onNewFolder={() => setFolderParent(contextTarget.entry?.kind === 'dir' ? contextTarget.entry.path : path)}
          onNewFile={(template) => setNewFileTarget({ parent: contextTarget.entry?.kind === 'dir' ? contextTarget.entry.path : path, template })}
          onAddFiles={() => { const destination = contextTarget.entry?.kind === 'dir' ? contextTarget.entry.path : path; setContextTarget(null); void pickAndAddFiles(destination, canWrite, reload); }}
          onMove={contextTarget.entry ? () => setMoveTarget(contextTarget.entry!) : undefined}
          onCopy={contextTarget.entry ? () => setCopyTarget(contextTarget.entry!) : undefined}
          onRename={contextTarget.entry ? () => setRenameTarget(contextTarget.entry!) : undefined}
          onDelete={contextTarget.entry ? () => setDeleteTarget(contextTarget.entry!) : undefined}
          onHistory={contextTarget.entry ? () => setHistoryTarget(contextTarget.entry!) : undefined}
          onCopyToClipboard={contextTarget.entry ? () => { setFileClipboard({ entry: contextTarget.entry!, action: 'copy' }); store.toast('info', `"${contextTarget.entry!.name}" copied. Right-click a folder and choose Paste.`); } : undefined}
          onCut={contextTarget.entry ? () => { setFileClipboard({ entry: contextTarget.entry!, action: 'cut' }); store.toast('info', `"${contextTarget.entry!.name}" ready to move. Right-click a folder and choose Paste.`); } : undefined}
          onPaste={() => { const destination = contextTarget.entry?.kind === 'dir' ? contextTarget.entry.path : path; setContextTarget(null); void pasteEntry(destination); }}
          onRefresh={() => { setContextTarget(null); reload(); }}
          onView={setViewMode} onSort={setSortMode} onGroup={setGroupMode}
          onProperties={() => setPropertiesTarget({ entry: contextTarget.entry, path: contextTarget.entry?.path ?? path, itemCount: contextTarget.entry?.childCount ?? sorted.length })}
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
      {newFileTarget ? (
        <NewFileModal
          parentPath={newFileTarget.parent}
          template={newFileTarget.template}
          canWrite={canWrite}
          onClose={() => setNewFileTarget(null)}
          onCreated={() => { setNewFileTarget(null); reload(); }}
        />
      ) : null}
      {propertiesTarget ? <FilePropertiesModal {...propertiesTarget} onClose={() => setPropertiesTarget(null)} /> : null}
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

function FolderTree({
  currentPath,
  refreshToken,
  onNavigate,
}: {
  currentPath: string;
  refreshToken: number;
  onNavigate: (folder: string) => void;
}): React.ReactElement {
  const [folders, setFolders] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['/']));
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const cache = useRef(new Map<string, FileEntry[]>());
  const pending = useRef(new Map<string, Promise<FileEntry[]>>());

  const loadChildren = useCallback(async (folder: string): Promise<FileEntry[]> => {
    const cached = cache.current.get(folder);
    if (cached) return cached;
    const inFlight = pending.current.get(folder);
    if (inFlight) return inFlight;

    setLoading((previous) => new Set(previous).add(folder));
    const request = (async () => {
      try {
        const children = expectSync(await api().listFiles(folder))
          .filter((entry) => entry.kind === 'dir')
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        cache.current.set(folder, children);
        setFolders((previous) => ({ ...previous, [folder]: children }));
        setErrors((previous) => {
          const next = { ...previous };
          delete next[folder];
          return next;
        });
        return children;
      } catch (error) {
        setErrors((previous) => ({ ...previous, [folder]: error instanceof Error ? error.message : String(error) }));
        return [];
      } finally {
        pending.current.delete(folder);
        setLoading((previous) => {
          const next = new Set(previous);
          next.delete(folder);
          return next;
        });
      }
    })();
    pending.current.set(folder, request);
    return request;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const expandedPath = new Set(['/']);
      let parent = '/';
      await loadChildren(parent);
      for (const part of currentPath.split('/').filter(Boolean)) {
        const siblings = cache.current.get(parent) ?? await loadChildren(parent);
        const match = siblings.find((entry) => entry.name === part && entry.kind === 'dir');
        if (!match) break;
        parent = match.path;
        expandedPath.add(parent);
        await loadChildren(parent);
      }
      if (!cancelled) setExpanded(expandedPath);
    })();
    return () => { cancelled = true; };
  }, [currentPath, loadChildren]);

  useEffect(() => {
    cache.current.clear();
    setFolders({});
    setErrors({});
    for (const folder of expanded) void loadChildren(folder);
    // Refresh the currently open branches after folder operations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken, loadChildren]);

  const toggle = (folder: string) => {
    const opening = !expanded.has(folder);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (opening) next.add(folder);
      else {
        for (const branch of next) {
          if (branch === folder || (folder !== '/' && branch.startsWith(`${folder}/`))) next.delete(branch);
        }
      }
      return next;
    });
    if (opening) void loadChildren(folder);
  };

  const retryRow = (folder: string, depth: number) => errors[folder] ? (
    <button className="file-tree-retry" style={{ marginLeft: 26 + depth * 18 }} onClick={() => void loadChildren(folder)} title={errors[folder]}>
      Couldn't load folders · Retry
    </button>
  ) : null;

  const renderFolders = (parent: string, depth: number): React.ReactNode => {
    const children = folders[parent];
    if (!children) return loading.has(parent) ? <div className="file-tree-hint" style={{ paddingLeft: 28 + depth * 18 }}>Loading folders…</div> : retryRow(parent, depth);
    if (children.length === 0) return depth === 0 ? <div className="file-tree-hint" style={{ paddingLeft: 28 }}>No folders yet</div> : null;
    return children.map((folder) => {
      const isExpanded = expanded.has(folder.path);
      const canExpand = folder.childCount === undefined || folder.childCount > 0;
      return (
        <React.Fragment key={folder.nodeId}>
          <div className="file-tree-row" style={{ paddingLeft: depth * 18 }}>
            <button
              className="file-tree-toggle"
              aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${folder.name}`}
              aria-expanded={isExpanded}
              disabled={!canExpand}
              onClick={() => toggle(folder.path)}
            >
              {loading.has(folder.path) ? '·' : canExpand ? isExpanded ? '⌄' : '›' : ' '}
            </button>
            <button
              className={`file-tree-node${currentPath === folder.path ? ' active' : ''}`}
              onClick={() => onNavigate(folder.path)}
              title={folder.path}
            >
              <IconFolder size={17} /><span>{folder.name}</span>
            </button>
          </div>
          {isExpanded ? renderFolders(folder.path, depth + 1) : null}
          {isExpanded ? retryRow(folder.path, depth + 1) : null}
        </React.Fragment>
      );
    });
  };

  const rootExpanded = expanded.has('/');
  return (
    <div className="file-tree" aria-label="Shared drive folders">
      <div className="file-tree-row">
        <button className="file-tree-toggle" aria-label={`${rootExpanded ? 'Collapse' : 'Expand'} shared drive`} aria-expanded={rootExpanded} onClick={() => toggle('/')}>
          {loading.has('/') ? '·' : rootExpanded ? '⌄' : '›'}
        </button>
        <button className={`file-tree-node file-tree-root${currentPath === '/' ? ' active' : ''}`} onClick={() => onNavigate('/')}>
          <IconDrive size={17} /><span>Shared drive</span>
        </button>
      </div>
      {rootExpanded ? renderFolders('/', 0) : null}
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

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

function groupEntries(entries: FileEntry[], mode: FileGroupMode): Array<{ label: string; entries: FileEntry[] }> {
  if (mode === 'none') return [{ label: '', entries }];
  const buckets = new Map<string, FileEntry[]>();
  for (const entry of entries) {
    const label = mode === 'type'
      ? entry.kind === 'dir' ? 'Folders' : fileExtension(entry.name) || 'Files without an extension'
      : AVAIL[entry.availability].label;
    const bucket = buckets.get(label) ?? [];
    bucket.push(entry);
    buckets.set(label, bucket);
  }
  return [...buckets].sort(([a], [b]) => a === 'Folders' ? -1 : b === 'Folders' ? 1 : a.localeCompare(b)).map(([label, items]) => ({ label, entries: items }));
}

function copiedName(name: string, entries: FileEntry[]): string {
  const names = new Set(entries.map((entry) => entry.name.toLocaleLowerCase()));
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let next = `${base} (copy)${extension}`;
  let count = 2;
  while (names.has(next.toLocaleLowerCase())) next = `${base} (copy ${count++})${extension}`;
  return next;
}

/* --- rows ------------------------------------------------------------------ */

function FileContextMenu({
  entry, x, y, canWrite, canDelete, hasClipboard, viewMode, sortMode, groupMode, onClose, onOpen,
  onNewFolder, onNewFile, onAddFiles, onMove, onCopy, onRename, onDelete, onHistory,
  onCopyToClipboard, onCut, onPaste, onRefresh, onView, onSort, onGroup, onProperties,
}: {
  entry?: FileEntry; x: number; y: number; canWrite: boolean; canDelete: boolean; hasClipboard: boolean;
  viewMode: FileViewMode; sortMode: FileSortMode; groupMode: FileGroupMode; onClose: () => void;
  onOpen?: () => void; onNewFolder: () => void; onNewFile: (template: NewFileTemplate) => void; onAddFiles: () => void;
  onMove?: () => void; onCopy?: () => void; onRename?: () => void; onDelete?: () => void; onHistory?: () => void;
  onCopyToClipboard?: () => void; onCut?: () => void; onPaste: () => void; onRefresh: () => void;
  onView: (mode: FileViewMode) => void; onSort: (mode: FileSortMode) => void; onGroup: (mode: FileGroupMode) => void;
  onProperties: () => void;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const outside = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    const keys = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', outside);
    window.addEventListener('keydown', keys);
    return () => { window.removeEventListener('mousedown', outside); window.removeEventListener('keydown', keys); };
  }, [onClose]);
  const run = (action?: () => void) => { onClose(); action?.(); };
  const parentLabel = entry?.kind === 'dir' ? `New item in ${entry.name}` : 'New item here';
  return createPortal(
    <div ref={ref} className={`file-context-menu${x > window.innerWidth - 500 ? ' opens-left' : ''}`} role="menu" style={{ top: Math.max(8, Math.min(y, window.innerHeight - 390)), left: Math.max(8, Math.min(x, window.innerWidth - 238)) }}>
      {entry ? <button role="menuitem" onClick={() => run(onOpen)}>{entry.kind === 'dir' ? 'Open folder' : 'Open'}</button> : null}
      <MenuSubmenu label="View">
        <button role="menuitemradio" aria-checked={viewMode === 'grid'} onClick={() => run(() => onView('grid'))}>Icons{viewMode === 'grid' ? '  ✓' : ''}</button>
        <button role="menuitemradio" aria-checked={viewMode === 'list'} onClick={() => run(() => onView('list'))}>Details{viewMode === 'list' ? '  ✓' : ''}</button>
      </MenuSubmenu>
      <MenuSubmenu label="Sort by">
        {([['name', 'Name'], ['modified', 'Date modified'], ['size', 'Size'], ['type', 'Type']] as const).map(([value, label]) => <button key={value} role="menuitemradio" aria-checked={sortMode === value} onClick={() => run(() => onSort(value))}>{label}{sortMode === value ? '  ✓' : ''}</button>)}
      </MenuSubmenu>
      <MenuSubmenu label="Group by">
        {([['none', 'None'], ['type', 'Type'], ['availability', 'Availability']] as const).map(([value, label]) => <button key={value} role="menuitemradio" aria-checked={groupMode === value} onClick={() => run(() => onGroup(value))}>{label}{groupMode === value ? '  ✓' : ''}</button>)}
      </MenuSubmenu>
      <button role="menuitem" onClick={() => run(onRefresh)}>Refresh</button>
      <hr />
      <MenuSubmenu label="New" disabled={!canWrite} hint={parentLabel}>
        <button role="menuitem" disabled={!canWrite} onClick={() => run(onNewFolder)}>Folder</button>
        {NEW_FILE_TEMPLATES.map((template) => <button key={template.extension} role="menuitem" disabled={!canWrite} onClick={() => run(() => onNewFile(template))}>{template.title}</button>)}
        <hr />
        <button role="menuitem" disabled={!canWrite} onClick={() => run(onAddFiles)}>Add files from this PC…</button>
        <div className="file-menu-note">Office/WPS templates are not generated yet. Add an existing document with Add files.</div>
      </MenuSubmenu>
      <button role="menuitem" disabled title="HELIX shared folders do not have Explorer-only appearance settings">Customize this folder…</button>
      {entry ? <>
        <hr />
        <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onCut)}>Cut</button>
        <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onCopyToClipboard)}>Copy</button>
      </> : null}
      <button role="menuitem" disabled={!canWrite || !hasClipboard} onClick={() => run(onPaste)}>Paste</button>
      <button role="menuitem" disabled title="Shortcuts are not supported in the shared drive VFS">Paste shortcut</button>
      {entry ? <>
        <hr />
        {entry.kind === 'file' ? <button role="menuitem" onClick={() => run(onHistory)}>Version history…</button> : null}
        <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onMove)}>Move to…</button>
        <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onCopy)}>Copy to…</button>
        <button role="menuitem" disabled={!canWrite || entry.hasConflict} onClick={() => run(onRename)}>Rename…</button>
        <hr />
        <button role="menuitem" onClick={() => run(onProperties)}>Properties</button>
        <button className="danger" role="menuitem" disabled={!canDelete || entry.hasConflict} onClick={() => run(onDelete)}>Delete · move to trash</button>
      </> : <button role="menuitem" onClick={() => run(onProperties)}>Properties</button>}
    </div>,
    document.body,
  );
}

function MenuSubmenu({ label, children, disabled = false, hint }: { label: string; children: React.ReactNode; disabled?: boolean; hint?: string }): React.ReactElement {
  return (
    <div className="file-menu-submenu">
      <button role="menuitem" aria-haspopup="true" disabled={disabled}><span>{label}</span><span className="file-menu-arrow">›</span></button>
      <div className="file-menu-submenu-items" role="menu" aria-label={label}>
        {hint ? <div className="file-menu-hint">{hint}</div> : null}
        {children}
      </div>
    </div>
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

function FileCard({ entry, onOpen, onContextMenu }: { entry: FileEntry; onOpen: () => void; onContextMenu: (event: React.MouseEvent) => void }): React.ReactElement {
  const extension = fileExtension(entry.name);
  return (
    <button className={`file-card${entry.kind === 'dir' ? ' is-folder' : ''}`} onDoubleClick={onOpen} onKeyDown={(event) => { if (event.key === 'Enter') onOpen(); }} onContextMenu={onContextMenu} title={`${entry.name} · ${entry.kind === 'dir' ? `${entry.childCount ?? 0} items` : bytesText(entry.size)}`}>
      <span className={`file-card-icon ${entry.kind}`}>
        {entry.kind === 'dir' ? <IconFolder size={34} /> : <IconFile size={30} />}
      </span>
      <span className="file-card-name">{entry.name}</span>
      <span className="file-card-meta">{entry.kind === 'dir' ? `${entry.childCount ?? 0} items` : `${extension ? `${extension.slice(1).toUpperCase()} · ` : ''}${bytesText(entry.size)}`}</span>
      <span className="file-card-status">{AVAIL[entry.availability].label}</span>
    </button>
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

async function pickAndAddFiles(dir: string, canWrite: boolean, onAdded: () => void): Promise<void> {
  if (!canWrite) return;
  try {
    const files = await expect(api().pickFiles());
    if (files.length === 0) return;
    await expect(api().addFiles(dir, files));
    store.toast('info', `Adding ${files.length} file${files.length === 1 ? '' : 's'}… progress is on the Transfers page.`);
    onAdded();
  } catch (err) {
    store.toast('error', err instanceof Error ? err.message : String(err));
  }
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

function NewFileModal({ parentPath, template, canWrite, onClose, onCreated }: {
  parentPath: string; template: NewFileTemplate; canWrite: boolean; onClose: () => void; onCreated: () => void;
}): React.ReactElement {
  const [name, setName] = useState(`New ${template.title}${template.extension}`);
  const [busy, setBusy] = useState(false);
  const invalid = validName(name);
  const create = async () => {
    if (!canWrite || invalid || busy) return;
    setBusy(true);
    try {
      const entry = await expect(api().createFile(parentPath, name.trim(), template.content));
      store.toast('success', `Created "${entry.name}".`);
      onCreated();
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return (
    <Modal title={`New ${template.title}`} sub={`Inside ${parentPath === '/' ? 'the shared drive' : parentPath}`} onClose={onClose}>
      <Field label="File name" error={invalid ?? undefined}>
        <input className="input" value={name} autoFocus onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void create(); }} />
      </Field>
      <p className="settings-note">This creates a real shared-drive file using the supported {template.extension} format.</p>
      <div className="actions"><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!canWrite || !!invalid} busy={busy} onClick={() => void create()}>Create file</Button></div>
    </Modal>
  );
}

function FilePropertiesModal({ entry, path, itemCount, onClose }: {
  entry?: FileEntry; path: string; itemCount: number; onClose: () => void;
}): React.ReactElement {
  return (
    <Modal title="Properties" sub={entry?.name ?? (path === '/' ? 'Shared drive root' : path)} onClose={onClose}>
      <dl className="file-properties">
        <dt>Type</dt><dd>{entry ? entry.kind === 'dir' ? 'Folder' : `${fileExtension(entry.name).slice(1).toUpperCase() || 'File'}` : 'Folder'}</dd>
        <dt>Location</dt><dd>{entry ? parentOf(entry.path) : path}</dd>
        <dt>Size</dt><dd>{entry?.kind === 'file' ? bytesText(entry.size) : '—'}</dd>
        <dt>Items</dt><dd>{entry?.kind === 'dir' ? `${entry.childCount ?? 0}` : entry ? '—' : itemCount}</dd>
        <dt>Modified</dt><dd>{entry ? dateText(entry.modifiedAt) : '—'}</dd>
        <dt>Availability</dt><dd>{entry ? AVAIL[entry.availability].label : 'Shared drive'}</dd>
        <dt>Created by</dt><dd>{entry?.createdByName ?? '—'}</dd>
      </dl>
      <div className="actions"><Button variant="primary" onClick={onClose}>Done</Button></div>
    </Modal>
  );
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
  const used = snapshot.counts.bytes;
  const logicalTotal = used + snapshot.capacity.usable;
  const percent = logicalTotal > 0 ? Math.min(100, used / logicalTotal * 100) : 0;
  return (
    <section className="card file-drive-summary" title="These capacity figures come from the HELIX group, not the local disk.">
      <div className="file-drive-summary-title"><IconDrive size={17} /><div><span className="eyebrow">HELIX SHARED DRIVE</span><strong>{snapshot.group?.groupName ?? 'Shared drive'}</strong></div></div>
      <div className="file-drive-capacity"><div className="file-drive-capacity-label"><span>{bytesText(used)} used</span><span>{bytesText(logicalTotal)} logical capacity</span></div><div className="progress"><div style={{ width: `${percent}%` }} /></div><div className="file-drive-summary-meta">{bytesText(offered)} offered{volume ? ` from ${volume}` : ''} · {bytesText(stored)} stored on this PC · {bytesText(snapshot.capacity.usable)} free for the group</div></div>
    </section>
  );
}
