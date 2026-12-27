import { useState, type FormEvent } from 'react';
import { api } from '../api/client.ts';
import { TrashIcon, XIcon } from './Icons.tsx';

export interface CustomEventColumn {
  id: string;
  organization_id: string | null;
  organization_name?: string | null;
  organization_domain_id?: string | null;
  source_name: string | null;
  event_type: string | null;
  column_key: string;
  label: string;
  payload_path: string;
  enabled: boolean;
  sort_order: number;
  default_width: number | null;
}

interface EventColumnsPopoverProps {
  columns: CustomEventColumn[];
  hiddenLocalIds: Set<string>;
  sources: Array<{ name: string }>;
  isSiteAdmin: boolean;
  activeOrganizationId?: string;
  onToggle: (col: CustomEventColumn, nextVisible: boolean) => void;
  onChanged: () => void;
  onOpenSettings?: () => void;
  onClose: () => void;
}

export function EventColumnsPopover({
  columns,
  hiddenLocalIds,
  sources,
  isSiteAdmin,
  activeOrganizationId,
  onToggle,
  onChanged,
  onOpenSettings,
  onClose,
}: EventColumnsPopoverProps) {
  const [showAdd, setShowAdd] = useState(false);
  const [label, setLabel] = useState('');
  const [payloadPath, setPayloadPath] = useState('');
  const [sourceName, setSourceName] = useState('');
  const [eventType, setEventType] = useState('');
  const [scopeGlobal, setScopeGlobal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canEditColumn = (col: CustomEventColumn) => {
    if (isSiteAdmin) return true;
    return col.organization_id !== null && col.organization_id === activeOrganizationId;
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!label.trim() || !payloadPath.trim()) return;
    try {
      setBusy(true);
      setError(null);
      await api.createEventColumn({
        label: label.trim(),
        payload_path: payloadPath.trim(),
        source_name: sourceName.trim() || null,
        event_type: eventType.trim() || null,
        organization_id: isSiteAdmin && scopeGlobal ? null : (activeOrganizationId ?? null),
        enabled: true,
      });
      setLabel('');
      setPayloadPath('');
      setSourceName('');
      setEventType('');
      setScopeGlobal(false);
      setShowAdd(false);
      onChanged();
    } catch (err: any) {
      setError(err.message || 'Failed to add column.');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (col: CustomEventColumn) => {
    try {
      setBusy(true);
      setError(null);
      await api.deleteEventColumn(col.id);
      onChanged();
    } catch (err: any) {
      setError(err.message || 'Failed to delete column.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Customize event table columns"
      style={{
        position: 'absolute',
        top: 'calc(100% + 6px)',
        right: 0,
        width: '360px',
        maxWidth: 'calc(100vw - 32px)',
        zIndex: 60,
        background: 'var(--card-bg)',
        border: '1px solid var(--border-color)',
        borderRadius: '10px',
        boxShadow: '0 14px 36px rgba(0,0,0,0.35)',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <strong style={{ fontSize: '13px' }}>Custom Columns</strong>
        <button type="button" className="btn btn-ghost btn-xs" onClick={onClose} aria-label="Close columns menu">
          <XIcon size={13} />
        </button>
      </div>

      {error && (
        <div style={{ fontSize: '11.5px', color: 'var(--error-text)' }}>{error}</div>
      )}

      {columns.length === 0 && !showAdd && (
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '6px 0' }}>
          No custom payload columns yet. Add one to display fields from event JSON payloads.
        </div>
      )}

      {columns.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '240px', overflowY: 'auto' }}>
          {columns.map((col) => {
            const visible = col.enabled && !hiddenLocalIds.has(col.id);
            const editable = canEditColumn(col);
            return (
              <div
                key={col.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: '8px',
                  padding: '6px 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--border-subtle)',
                  background: visible ? 'var(--hover-bg-muted)' : 'transparent',
                }}
              >
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: 1, minWidth: 0, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={visible}
                    disabled={busy}
                    onChange={(e) => onToggle(col, e.target.checked)}
                    style={{ marginTop: '3px', accentColor: 'var(--accent-color)' }}
                  />
                  <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <span style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--text-primary)' }}>
                      {col.label}
                    </span>
                    <code className="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {col.payload_path}
                    </code>
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '2px' }}>
                      <span className="badge badge-neutral" style={{ fontSize: '10px', padding: '0 5px' }}>
                        {col.organization_id ? (col.organization_domain_id || col.organization_name || 'org') : 'All Orgs'}
                      </span>
                      <span className="badge badge-neutral" style={{ fontSize: '10px', padding: '0 5px' }}>
                        {col.source_name || 'All Sources'}
                      </span>
                      <span className="badge badge-neutral" style={{ fontSize: '10px', padding: '0 5px' }}>
                        {col.event_type || 'All Events'}
                      </span>
                    </div>
                  </div>
                </label>
                {editable && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    title="Delete column"
                    aria-label={`Delete column ${col.label}`}
                    disabled={busy}
                    onClick={() => handleDelete(col)}
                  >
                    <TrashIcon size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showAdd ? (
        <form onSubmit={handleAdd} style={{ display: 'flex', flexDirection: 'column', gap: '8px', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
          <input
            type="text"
            className="input"
            placeholder="Column label (e.g. Customer Email)"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            required
          />
          <input
            type="text"
            className="input mono"
            placeholder="Payload path (e.g. data.customer.email)"
            value={payloadPath}
            onChange={(e) => setPayloadPath(e.target.value)}
            required
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
            <select
              className="input"
              aria-label="Source scope"
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
            >
              <option value="">All Sources</option>
              {sources.map((s) => (
                <option key={s.name} value={s.name}>{s.name}</option>
              ))}
            </select>
            <input
              type="text"
              className="input"
              placeholder="All Event Types"
              value={eventType}
              onChange={(e) => setEventType(e.target.value)}
            />
          </div>
          {isSiteAdmin && (
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={scopeGlobal}
                onChange={(e) => setScopeGlobal(e.target.checked)}
                style={{ accentColor: 'var(--accent-color)' }}
              />
              Apply to all organizations
            </label>
          )}
          <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-secondary btn-xs" onClick={() => setShowAdd(false)} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-xs" disabled={busy}>
              {busy ? 'Saving...' : 'Add Column'}
            </button>
          </div>
        </form>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderTop: '1px solid var(--border-subtle)', paddingTop: '8px', gap: '8px' }}>
          <button type="button" className="btn btn-primary btn-xs" onClick={() => setShowAdd(true)}>
            + Add Column
          </button>
          {onOpenSettings && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => { onClose(); onOpenSettings(); }}>
              Import / Export →
            </button>
          )}
        </div>
      )}
    </div>
  );
}
