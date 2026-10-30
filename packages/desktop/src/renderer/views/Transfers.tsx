import React, { useState } from 'react';
import type { LocalTransfer } from '../../shared/types';
import { api, expect } from '../api';
import { bytesText, relativeText } from '../format';
import { store, useStore } from '../state';
import { Badge, Button, EmptyState, Notice, ProgressMeter } from '../components/ui';
import { IconArrowDown, IconArrowUp, IconPause, IconPlay, IconX } from '../components/icons';

/**
 * Progress for two kinds of work: jobs the desktop app starts itself (import
 * of picked files, opening a file into temp) and chunk sync the Helix node
 * performs with other members. Only local jobs can be paused or cancelled;
 * chunk sync is scheduled by the core and shown for visibility.
 */
export function Transfers(): React.ReactElement {
  const map = useStore((s) => s.transfers);
  const items = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);

  if (items.length === 0) {
    return (
      <div className="view">
        <div className="card">
          <EmptyState icon={<IconArrowUp size={24} />} title="Nothing is transferring right now">
            Files you add or open appear here with live progress. Chunk sync between member PCs
            is listed while it runs.
          </EmptyState>
        </div>
      </div>
    );
  }

  return (
    <div className="view">
      <Notice tone="warn">
        Chunk-sync transfers (marked "core sync") are scheduled by the Helix node. Pausing and
        cancelling applies to this app's own imports and opens.
      </Notice>
      <section className="card" style={{ marginTop: 14 }}>
        <h3 className="card-title">
          Active and recent transfers
          <span className="aux">{items.filter((t) => t.state === 'active').length} running</span>
        </h3>
        <ul className="list-flush" style={{ gap: 0 }}>
          {items.map((item) => (
            <TransferRow key={item.id} item={item} />
          ))}
        </ul>
      </section>
    </div>
  );
}

function TransferRow({ item }: { item: LocalTransfer }): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const local = item.basis === 'local-import';
  const cancelled = item.state === 'failed' && item.error === 'cancelled' && local;
  const done = item.state === 'done';
  const unknown = item.bytesTotal <= 0 && !done;
  const pct = done ? 100 : item.bytesTotal > 0 ? Math.min(100, (item.bytesDone / item.bytesTotal) * 100) : 0;

  const act = async (action: 'pause' | 'resume' | 'cancel') => {
    setBusy(true);
    try {
      await expect(
        action === 'pause' ? api().pauseTransfer(item.id) : action === 'resume' ? api().resumeTransfer(item.id) : api().cancelTransfer(item.id),
      );
    } catch (err) {
      store.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const label = cancelled
    ? 'Cancelled'
    : done
      ? 'Done'
      : item.state === 'failed'
        ? 'Failed'
        : item.state === 'paused'
          ? 'Paused'
          : 'Running';

  const tone = cancelled ? undefined : done ? 'good' : item.state === 'failed' ? 'bad' : item.state === 'paused' ? 'warn' : 'accent';

  return (
    <li style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 6, padding: '12px 4px' }}>
      <div className="row wrap" style={{ width: '100%' }}>
        <span className={`file-icon ${item.kind === 'upload' ? 'dir' : 'file'}`}>
          {item.kind === 'upload' ? <IconArrowUp size={15} /> : <IconArrowDown size={15} />}
        </span>
        <span className="fname" style={{ userSelect: 'text', wordBreak: 'break-all' }}>
          {item.path}
          <span className="sub">
            {local ? 'app job' : 'core sync'} · started {relativeText(item.startedAt)}
          </span>
        </span>
        <span style={{ flex: 1 }} />
        <span className="muted">{done ? `${bytesText(item.bytesDone)}` : unknown ? 'size unknown' : `${bytesText(item.bytesDone)} of ${bytesText(item.bytesTotal)}`}</span>
        <Badge tone={tone as 'good' | 'warn' | 'bad' | undefined}>{label}</Badge>
        {local && (item.state === 'active' || item.state === 'paused') ? (
          <span style={{ display: 'inline-flex', gap: 4 }}>
            {item.state === 'active' ? (
              <Button small variant="subtle" busy={busy} onClick={() => void act('pause')} aria-label="Pause">
                <IconPause size={13} />
              </Button>
            ) : (
              <Button small variant="subtle" busy={busy} onClick={() => void act('resume')} aria-label="Resume">
                <IconPlay size={13} />
              </Button>
            )}
            <Button small variant="subtle" busy={busy} onClick={() => void act('cancel')} aria-label="Cancel">
              <IconX size={13} />
            </Button>
          </span>
        ) : null}
      </div>
      <ProgressMeter
        done={item.bytesDone}
        total={Math.max(item.bytesTotal, done ? item.bytesDone : 1)}
        indeterminate={unknown && !done && item.state === 'active'}
        tone={done ? 'good' : item.state === 'failed' ? 'warn' : ''}
      />
      {item.state === 'failed' && item.error ? (
        <span style={{ fontSize: 12, color: 'var(--bad)', userSelect: 'text' }}>
          {cancelled ? 'Cancelled by you.' : item.error}
        </span>
      ) : null}
    </li>
  );
}
