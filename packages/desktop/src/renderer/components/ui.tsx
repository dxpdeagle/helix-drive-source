import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Toast } from '../state';
import { store, useStore } from '../state';
import { bytesText } from '../format';
import { IconCheck, IconClose } from './icons';

/* --- buttons, fields --------------------------------------------------- */

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'danger' | 'subtle';
  small?: boolean;
  busy?: boolean;
};

export function Button({ variant, small, busy, className, disabled, children, ...rest }: ButtonProps) {
  const cls = [
    'btn',
    variant === 'primary' ? 'primary' : '',
    variant === 'danger' ? 'danger' : '',
    variant === 'subtle' ? 'subtle' : '',
    small ? 'small' : '',
    busy ? 'locked' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button className={cls} disabled={disabled || !!busy} {...rest}>
      {busy ? <Spinner small /> : null}
      {children}
    </button>
  );
}

export function Spinner({ small = false }: { small?: boolean }) {
  return <span className={`spinner${small ? ' sm' : ''}`} />;
}

export function Field(props: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="field">
      <label>{props.label}</label>
      {props.children}
      {props.hint ? <span className="hint">{props.hint}</span> : null}
      {props.error ? <span className="error">{props.error}</span> : null}
    </div>
  );
}

export function Badge({
  tone,
  children,
}: {
  tone?: 'good' | 'warn' | 'bad' | 'accent';
  children: React.ReactNode;
}) {
  const cls = tone && tone !== 'good' ? `badge ${tone}` : tone ? 'badge good' : 'badge';
  return <span className={cls}>{children}</span>;
}

export function Dot({ tone, pulse }: { tone: 'good' | 'warn' | 'bad' | 'off'; pulse?: boolean }) {
  return <span className={`dot${tone !== 'off' ? ` ${tone}` : ''}${pulse ? ' pulse' : ''}`} />;
}

export function Toggle({
  on,
  onChange,
  disabled,
  label,
}: {
  on: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`toggle${on ? ' on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!on)}
    />
  );
}

/* --- states ------------------------------------------------------------ */

export function ProgressMeter({
  done,
  total,
  indeterminate,
  tone,
}: {
  done: number;
  total: number;
  indeterminate?: boolean;
  tone?: '' | 'warn' | 'good';
}) {
  const pct = total > 0 ? Math.min(100, Math.max(0, (done / total) * 100)) : 0;
  return (
    <div
      className={`progress${indeterminate ? ' indeterminate' : ''}${tone ? ` ${tone}` : ''}`}
      role="progressbar"
      aria-valuenow={indeterminate ? undefined : Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

export function UsageMeter({
  offered,
  used,
  caption,
}: {
  offered: number;
  used: number;
  caption: string;
}) {
  const pct = offered > 0 ? Math.min(100, (used / offered) * 100) : 0;
  const tone = offered <= 0 ? '' : pct >= 90 ? 'warn' : '';
  return (
    <div className="meter">
      <div className="labels">
        <span>
          {caption} <strong>{bytesText(used)}</strong>
        </span>
        <span>
          of <strong>{offered > 0 ? bytesText(offered) : 'not set'}</strong>
        </span>
      </div>
      <div className={`progress${tone ? ` ${tone}` : ''}`} role="progressbar">
        <div style={{ width: `${pct}%` }} />
      </div>
      <span className="muted">
        {offered > 0 ? `${bytesText(Math.max(0, offered - used))} remaining` : 'Set a contribution below'}
      </span>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty">
      <span className="icon">{icon}</span>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

export function Notice({
  tone,
  children,
}: {
  tone?: 'warn' | 'bad';
  children: React.ReactNode;
}) {
  const cls = tone ? `notice ${tone}` : 'notice';
  return <div className={cls}>{children}</div>;
}

/* --- surfaces ---------------------------------------------------------- */

export function Modal({
  title,
  sub,
  onClose,
  children,
  wide,
}: {
  title: string;
  sub?: string;
  onClose?: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onClose) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className="modal" style={wide ? { width: 'min(620px, calc(100vw - 48px))' } : undefined}>
        <h2>{title}</h2>
        {sub ? <p className="sub">{sub}</p> : null}
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmModal({
  title,
  sub,
  confirmLabel = 'Confirm',
  danger,
  busy,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  sub?: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  return (
    <Modal title={title} sub={sub} onClose={onClose}>
      {children}
      <div className="actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant={danger ? 'danger' : 'primary'} busy={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((t: Toast) => (
        <ToastRow key={t.id} toast={t} />
      ))}
    </div>
  );
}

function ToastRow({ toast }: { toast: Toast }) {
  const cls = toast.kind === 'info' ? 'toast' : `toast ${toast.kind}`;
  return (
    <div className={cls} role="status">
      <span style={{ color: toast.kind === 'error' ? 'var(--bad)' : undefined }}>
        {toast.kind === 'success' ? <IconCheck size={15} /> : <span>•</span>}
      </span>
      <span style={{ userSelect: 'text' }}>{toast.text}</span>
      <button className="close" onClick={() => store.dismissToast(toast.id)} aria-label="Dismiss">
        <IconClose size={13} />
      </button>
    </div>
  );
}

/* --- pop-over menu ------------------------------------------------------ */

export function ActionMenu({
  items,
  compact,
}: {
  items: Array<{ label: string; icon?: React.ReactNode; danger?: boolean; disabled?: boolean; onClick?: () => void }>;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const [flip, setFlip] = useState(false);

  useLayoutEffect(() => {
    if (open && ref.current) {
      const rect = ref.current.getBoundingClientRect();
      setFlip(window.innerHeight - rect.bottom < 220);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <Button small variant="subtle" aria-label="More actions" onClick={() => setOpen((v) => !v)}>
        ⋯
      </Button>
      {open ? (
        <div className="action-menu" style={flip ? { bottom: 30, top: 'auto' } : { top: 30 }} onClick={() => setOpen(false)}>
          {items.map((item, i) =>
            item.label === '-' ? (
              <hr className="divider" key={i} />
            ) : (
              <button
                key={i}
                className={item.danger ? 'danger' : ''}
                disabled={item.disabled}
                onClick={item.onClick}
                title={compact ? '' : undefined}
              >
                {item.icon}
                {item.label}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

export function Avatar({ name, online }: { name: string; online: boolean }) {
  const initials = name
    .split(/\s+/)
    .map((part) => part[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return <span className={`member-avatar${online ? ' online' : ''}`}>{initials || '?'}</span>;
}
