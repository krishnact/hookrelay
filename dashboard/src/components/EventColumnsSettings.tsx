import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client.ts';
import type { CustomEventColumn } from './EventColumnsPopover.tsx';
import type { AuthUserInfo } from './AccountSettings.tsx';
import { TrashIcon, XIcon } from './Icons.tsx';

interface EventColumnsSettingsProps {
  currentUser: AuthUserInfo | null;
  authEnabled?: boolean;
}

export function EventColumnsSettings({ currentUser, authEnabled }: EventColumnsSettingsProps) {
  const isSiteAdmin = !authEnabled || Boolean(currentUser?.is_env_admin || (currentUser?.is_site_admin_org && currentUser?.org_role !== 'support'));
  const activeOrgId = currentUser?.organization_id ?? '';

  const [columns, setColumns] = useState<CustomEventColumn[]>([]);
  const [sources, setSources] = useState<Array<{ name: string }>>([]);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; domain_id: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [columnKey, setColumnKey] = useState('');
  const [payloadPath, setPayloadPath] = useState('');
  const [organizationId, setOrganizationId] = useState<string>('');
  const [sourceName, setSourceName] = useState('');
  const [eventType, setEventType] = useState('');
  const [sortOrder, setSortOrder] = useState('100');
  const [defaultWidth, setDefaultWidth] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);

  const [importText, setImportText] = useState('');
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [showImport, setShowImport] = useState(false);
  const [importing, setImporting] = useState(false);

  const loadAll = async () => {
    try {
      setLoading(true);
      const [colsRes, srcsRes] = await Promise.all([
        api.getEventColumns(),
        api.getSources().catch(() => []),
      ]);
      setColumns(Array.isArray(colsRes?.columns) ? colsRes.columns : []);
      setSources(Array.isArray(srcsRes) ? srcsRes : []);
      if (isSiteAdmin) {
        const orgRes = await api.getAdminOrganizations().catch(() => ({ organizations: [] }));
        setOrgs(Array.isArray(orgRes?.organizations) ? orgRes.organizations : []);
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load custom columns.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, [isSiteAdmin]);

  const resetForm = () => {
    setEditingId(null);
    setLabel('');
    setColumnKey('');
    setPayloadPath('');
    setOrganizationId(isSiteAdmin ? '' : activeOrgId);
    setSourceName('');
    setEventType('');
    setSortOrder('100');
    setDefaultWidth('');
    setEnabled(true);
  };

  const startEdit = (col: CustomEventColumn) => {
    setEditingId(col.id);
    setLabel(col.label);
    setColumnKey(col.column_key);
    setPayloadPath(col.payload_path);
    setOrganizationId(col.organization_id ?? '');
    setSourceName(col.source_name ?? '');
    setEventType(col.event_type ?? '');
    setSortOrder(String(col.sort_order ?? 100));
    setDefaultWidth(col.default_width != null ? String(col.default_width) : '');
    setEnabled(col.enabled);
    setFeedback(null);
  };

  const canEdit = (col: CustomEventColumn) =>
    isSiteAdmin || (col.organization_id !== null && col.organization_id === activeOrgId);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      setFeedback(null);
      const payload = {
        label: label.trim(),
        column_key: columnKey.trim() || undefined,
        payload_path: payloadPath.trim(),
        organization_id: isSiteAdmin ? (organizationId.trim() || null) : activeOrgId,
        source_name: sourceName.trim() || null,
        event_type: eventType.trim() || null,
        sort_order: Number.parseInt(sortOrder, 10) || 100,
        default_width: defaultWidth.trim() ? Number.parseInt(defaultWidth, 10) : null,
        enabled,
      };
      if (editingId) {
        await api.updateEventColumn(editingId, payload);
        setFeedback({ type: 'success', message: 'Custom column updated.' });
      } else {
        await api.createEventColumn(payload);
        setFeedback({ type: 'success', message: 'Custom column created.' });
      }
      resetForm();
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save column.' });
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (col: CustomEventColumn) => {
    if (!canEdit(col)) return;
    try {
      setFeedback(null);
      await api.updateEventColumn(col.id, { enabled: !col.enabled });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to toggle column.' });
    }
  };

  const handleDelete = async (col: CustomEventColumn) => {
    if (!window.confirm(`Delete custom column "${col.label}"?`)) return;
    try {
      setFeedback(null);
      await api.deleteEventColumn(col.id);
      if (editingId === col.id) resetForm();
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete column.' });
    }
  };

  const handleExport = async () => {
    try {
      setFeedback(null);
      const data = await api.exportEventColumns();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `hookrelay-event-columns-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Export failed.' });
    }
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setImportText(text);
    setShowImport(true);
  };

  const handleImportSubmit = async () => {
    try {
      setImporting(true);
      setFeedback(null);
      const parsed = JSON.parse(importText);
      const list = Array.isArray(parsed) ? parsed : parsed?.columns;
      if (!Array.isArray(list)) {
        throw new Error('Expected JSON object with a "columns" array (or a JSON array).');
      }
      const res = await api.importEventColumns({ mode: importMode, columns: list });
      setFeedback({
        type: 'success',
        message: `Imported columns: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped.${
          res.errors?.length ? ` (${res.errors.join(' ')})` : ''
        }`,
      });
      setShowImport(false);
      setImportText('');
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Import failed.' });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '1040px' }}>
      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={13} />
          </button>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Events Table Custom Columns</h2>
            <p className="card-subtitle">
              Extract JSON payload fields into the Events table, scoped by Organization, Source, and Event Type (blank applies to all).
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleExport}>
              Export JSON
            </button>
            <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
              Import File
              <input
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(e) => handleImportFile(e.target.files?.[0])}
              />
            </label>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowImport((v) => !v)}>
              {showImport ? 'Hide Import' : 'Paste Import'}
            </button>
          </div>
        </div>

        {showImport && (
          <div className="card-body" style={{ padding: '16px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <label style={{ fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                Mode:
                <select className="input" value={importMode} onChange={(e) => setImportMode(e.target.value as 'merge' | 'replace')}>
                  <option value="merge">Merge (upsert matching scopes)</option>
                  <option value="replace">Replace existing scoped columns</option>
                </select>
              </label>
            </div>
            <textarea
              className="input mono"
              rows={6}
              placeholder='{"format":"hookrelay-event-columns","version":1,"columns":[{"label":"Order ID","payload_path":"data.id"}]}'
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setShowImport(false); setImportText(''); }}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary btn-sm" disabled={importing || !importText.trim()} onClick={handleImportSubmit}>
                {importing ? 'Importing...' : 'Run Import'}
              </button>
            </div>
          </div>
        )}

        <form onSubmit={handleSave} className="card-body" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', borderBottom: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: '13px', fontWeight: 600 }}>
            {editingId ? 'Edit Custom Column' : 'Add Custom Column'}
          </div>
          <div className="form-grid-2" style={{ gap: '12px' }}>
            <div className="field">
              <label className="field-label" htmlFor="ecol-label">Column Label</label>
              <input id="ecol-label" className="input" required placeholder="e.g. Customer Email" value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="ecol-path">Payload Path (dot-notation)</label>
              <input id="ecol-path" className="input mono" required placeholder="e.g. data.customer.email" value={payloadPath} onChange={(e) => setPayloadPath(e.target.value)} />
            </div>
            {isSiteAdmin && (
              <div className="field">
                <label className="field-label" htmlFor="ecol-org">Organization Scope</label>
                <select id="ecol-org" className="input" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
                  <option value="">All Organizations</option>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>{o.name} ({o.domain_id})</option>
                  ))}
                </select>
              </div>
            )}
            <div className="field">
              <label className="field-label" htmlFor="ecol-source">Source Scope</label>
              <select id="ecol-source" className="input" value={sourceName} onChange={(e) => setSourceName(e.target.value)}>
                <option value="">All Sources</option>
                {sources.map((s) => (
                  <option key={s.name} value={s.name}>{s.name}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="ecol-event">Event Type Scope</label>
              <input id="ecol-event" className="input" placeholder="All Event Types (blank)" value={eventType} onChange={(e) => setEventType(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="ecol-key">Column Key (optional)</label>
              <input id="ecol-key" className="input mono" placeholder="Auto-generated from label" value={columnKey} onChange={(e) => setColumnKey(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="ecol-order">Sort Order</label>
              <input id="ecol-order" type="number" className="input mono" min={0} max={10000} value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="ecol-width">Default Width (px, optional)</label>
              <input id="ecol-width" type="number" className="input mono" min={64} max={600} placeholder="140" value={defaultWidth} onChange={(e) => setDefaultWidth(e.target.value)} />
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer' }}>
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} style={{ accentColor: 'var(--accent-color)' }} />
              Enabled on Events table
            </label>
            <div style={{ display: 'flex', gap: '8px' }}>
              {editingId && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={resetForm}>
                  Cancel Edit
                </button>
              )}
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                {saving ? 'Saving...' : editingId ? 'Save Changes' : 'Add Column'}
              </button>
            </div>
          </div>
        </form>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>On</th>
                <th>Label</th>
                <th>Payload Path</th>
                <th>Organization</th>
                <th>Source</th>
                <th>Event Type</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={7} style={{ color: 'var(--text-muted)' }}>Loading custom columns...</td></tr>
              ) : columns.length === 0 ? (
                <tr><td colSpan={7} style={{ color: 'var(--text-muted)' }}>No custom columns configured yet.</td></tr>
              ) : (
                columns.map((col) => (
                  <tr key={col.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={col.enabled}
                        disabled={!canEdit(col)}
                        onChange={() => handleToggle(col)}
                        style={{ accentColor: 'var(--accent-color)', cursor: canEdit(col) ? 'pointer' : 'not-allowed' }}
                      />
                    </td>
                    <td>
                      <div style={{ fontWeight: 500 }}>{col.label}</div>
                      <code className="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>{col.column_key}</code>
                    </td>
                    <td><code className="mono" style={{ fontSize: '12px' }}>{col.payload_path}</code></td>
                    <td><span className="badge badge-neutral">{col.organization_id ? (col.organization_domain_id || col.organization_name || col.organization_id) : 'All Orgs'}</span></td>
                    <td><span className="badge badge-neutral">{col.source_name || 'All Sources'}</span></td>
                    <td><span className="badge badge-neutral">{col.event_type || 'All Events'}</span></td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {canEdit(col) ? (
                        <div style={{ display: 'inline-flex', gap: '4px' }}>
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => startEdit(col)}>Edit</button>
                          <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleDelete(col)} aria-label={`Delete ${col.label}`}>
                            <TrashIcon size={12} />
                          </button>
                        </div>
                      ) : (
                        <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Global</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
