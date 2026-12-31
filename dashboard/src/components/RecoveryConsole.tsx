import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { RefreshIcon, ShieldCheckIcon, AlertTriangleIcon, PauseIcon } from './Icons.tsx';

interface PgActivityRow {
  pid: number;
  state: string;
  wait_event_type: string | null;
  wait_event: string | null;
  duration_ms: number | null;
  query: string;
}

interface PgActivityResponse {
  checked_at: string;
  postgres_reachable: boolean;
  error: string | null;
  queries: PgActivityRow[];
}

interface RecoveryConsoleProps {
  systemStatus: any;
  canManageRecovery?: boolean;
  onStatusChange: (next: any) => void;
  onExited: (next: any) => void;
  onLogout?: () => void;
  currentUsername?: string | null;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${min}m ${remSec}s`;
}

export function RecoveryConsole({
  systemStatus,
  canManageRecovery = true,
  onStatusChange,
  onExited,
  onLogout,
  currentUsername,
}: RecoveryConsoleProps) {
  const [activity, setActivity] = useState<PgActivityResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const loadSnapshot = useCallback(async () => {
    if (!canManageRecovery) return;
    try {
      setBusy(true);
      const [statusRes, activityRes] = await Promise.all([
        api.getSystemStatus().catch(() => null),
        api.getRecoveryPgActivity().catch((err: any) => ({
          checked_at: new Date().toISOString(),
          postgres_reachable: false,
          error: err?.message || 'Unable to inspect PostgreSQL activity.',
          queries: [],
        })),
      ]);
      if (statusRes) onStatusChange(statusRes);
      setActivity(activityRes);
    } finally {
      setBusy(false);
    }
  }, [canManageRecovery, onStatusChange]);

  useEffect(() => {
    if (!canManageRecovery) return;
    void loadSnapshot();
  }, [canManageRecovery, loadSnapshot]);

  const handleCheckAgain = async () => {
    try {
      setBusy(true);
      setFeedback(null);
      const prefix = (import.meta as any).env.DEV ? 'http://localhost:9090' : '';
      const res = await fetch(`${prefix}/api/health`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const body = await res.json().catch(() => null);
      if (body && body.status !== 'recovery') {
        onExited(null);
      } else {
        setFeedback({
          type: 'error',
          message: 'Maintenance / recovery mode is still active. Please check again shortly.',
        });
      }
    } catch {
      setFeedback({
        type: 'error',
        message: 'Still unable to reach the server. Please check again shortly.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelAllReads = async () => {
    if (!window.confirm('Send pg_cancel_backend() to all active SELECT/WITH queries? Write queries (INSERT/UPDATE/DELETE) are untouched.')) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.cancelRecoveryPgQuery({ cancel_all_reads: true });
      setFeedback({
        type: 'success',
        message: `Signaled cancel on ${res.count} active read query(ies)${res.count > 0 ? ` (PIDs: ${res.cancelled_pids.join(', ')})` : ''}.`,
      });
      await loadSnapshot();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to cancel active read queries.' });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelPid = async (pid: number, forceTerminate: boolean) => {
    const label = forceTerminate ? 'TERMINATE (drop connection)' : 'cancel';
    if (!window.confirm(`Send ${forceTerminate ? 'pg_terminate_backend' : 'pg_cancel_backend'} to PID ${pid} (${label})?`)) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.cancelRecoveryPgQuery({ pid, force_terminate: forceTerminate });
      setFeedback({
        type: 'success',
        message: res.count > 0
          ? `${forceTerminate ? 'Terminated' : 'Cancelled'} PID ${pid}.`
          : `PID ${pid} was no longer active.`,
      });
      await loadSnapshot();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || `Failed to signal PID ${pid}.` });
    } finally {
      setBusy(false);
    }
  };

  const handleExitRecovery = async () => {
    if (!window.confirm('Exit recovery mode? Non-essential APIs, delivery workers, cron, retention, and the ingest WAL drainer will resume.')) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const next = await api.setRecoveryMode(false);
      onExited(next);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to exit recovery mode.' });
    } finally {
      setBusy(false);
    }
  };

  const pgCheck = systemStatus?.checks?.postgres;
  const redisOk = Boolean(systemStatus?.checks?.redis?.redis_connected);
  const spool = systemStatus?.checks?.spool;
  const wal = systemStatus?.checks?.wal;
  const reason = systemStatus?.system?.reason;

  if (!canManageRecovery) {
    return (
      <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg-primary)', color: 'var(--text-primary)', padding: '24px' }}>
        <div className="card" style={{ maxWidth: '540px', width: '100%', borderColor: 'var(--warning-border, var(--border-color))' }}>
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <AlertTriangleIcon size={18} />
              <div>
                <h1 className="card-title" style={{ fontSize: '18px' }}>Maintenance / Recovery in Progress</h1>
                <p className="card-subtitle">
                  The dashboard is temporarily paused while administrators perform maintenance. Incoming webhooks continue to be accepted safely by the ingest service.
                </p>
              </div>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {reason && (
              <div className="banner banner-error">
                <span><strong>Status:</strong> {reason}</span>
              </div>
            )}
            {feedback && (
              <div className="banner banner-error">
                <span>{feedback.message}</span>
              </div>
            )}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleCheckAgain()} disabled={busy}>
                <RefreshIcon size={12} /> {busy ? 'Checking...' : 'Check Again'}
              </button>
              {onLogout && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onLogout}>
                  Sign out{currentUsername ? ` (${currentUsername})` : ''}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100dvh', background: 'var(--bg-primary)', color: 'var(--text-primary)', padding: '24px' }}>
      <div style={{ maxWidth: '1080px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div
          className="card"
          style={{ borderColor: 'var(--error-border)' }}
        >
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <AlertTriangleIcon size={18} />
              <div>
                <h1 className="card-title" style={{ fontSize: '18px' }}>HookRelay Recovery Mode</h1>
                <p className="card-subtitle">
                  Non-essential APIs, SSE, cron, retention, and workers are paused. Isolated ingest keeps accepting webhooks into the append-only WAL.
                </p>
              </div>
              <span className="badge badge-failed">
                <span className="badge-dot" />
                Recovery · 503
              </span>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadSnapshot()} disabled={busy}>
                <RefreshIcon size={12} /> Refresh
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleExitRecovery()} disabled={busy}>
                <ShieldCheckIcon size={13} /> Exit Recovery Mode
              </button>
              {onLogout && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onLogout}>
                  Sign out{currentUsername ? ` (${currentUsername})` : ''}
                </button>
              )}
            </div>
          </div>

          {reason && (
            <div className="card-body" style={{ paddingTop: '12px' }}>
              <div className="banner banner-error">
                <span><strong>Reason:</strong> {reason}</span>
              </div>
            </div>
          )}
        </div>

        {feedback && (
          <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
            <span>{feedback.message}</span>
          </div>
        )}

        <div className="kpi-grid-4">
          <div className="card" style={{ padding: '14px' }}>
            <div className="field-hint">PostgreSQL</div>
            <div className="mono" style={{ fontSize: '17px', fontWeight: 600, marginTop: '4px', color: pgCheck?.ok ? 'var(--success-text)' : 'var(--error-text)' }}>
              {pgCheck?.ok ? `OK (${pgCheck.latency_ms ?? 0}ms)` : 'Unreachable'}
            </div>
            {pgCheck?.error && <div className="field-hint" style={{ marginTop: '4px' }}>{pgCheck.error}</div>}
          </div>

          <div className="card" style={{ padding: '14px' }}>
            <div className="field-hint">Redis Control Plane</div>
            <div className="mono" style={{ fontSize: '17px', fontWeight: 600, marginTop: '4px', color: redisOk ? 'var(--success-text)' : 'var(--error-text)' }}>
              {redisOk ? 'Connected' : 'Offline'}
            </div>
            <div className="field-hint" style={{ marginTop: '4px' }}>Syncs mode across ingest & workers</div>
          </div>

          <div className="card" style={{ padding: '14px' }}>
            <div className="field-hint">Disk Spool</div>
            <div className="mono" style={{ fontSize: '17px', fontWeight: 600, marginTop: '4px' }}>
              {spool?.pending_files ?? 0} pending
            </div>
            <div className="field-hint" style={{ marginTop: '4px' }}>
              {spool?.rejected_files ?? 0} rejected
            </div>
          </div>

          <div className="card" style={{ padding: '14px' }}>
            <div className="field-hint">Ingest WAL</div>
            <div className="mono" style={{ fontSize: '17px', fontWeight: 600, marginTop: '4px' }}>
              {wal?.present ? formatBytes(wal.pending_bytes) : 'Not mounted'}
            </div>
            <div className="field-hint" style={{ marginTop: '4px' }}>
              {wal?.present
                ? `${wal.segment_count ?? 0} seg · Disk: ${wal.disk_pressure ?? 'ok'} (${formatBytes(wal.available_bytes)} free)`
                : 'Mount WAL_DIR to monitor depth'}
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Active PostgreSQL Client Queries</h2>
              <p className="card-subtitle">
                Read-only inspection with a 4s statement timeout. Only active client backends can be signaled.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ borderColor: 'var(--error-border)', color: 'var(--error-text-strong)' }}
              onClick={() => void handleCancelAllReads()}
              disabled={busy || !activity?.postgres_reachable || (activity?.queries.length ?? 0) === 0}
            >
              <PauseIcon size={12} /> Cancel All Active Reads
            </button>
          </div>

          <div className="card-body">
            {!activity ? (
              <div className="field-hint">Loading PostgreSQL activity...</div>
            ) : !activity.postgres_reachable ? (
              <div className="banner banner-error">
                <span>PostgreSQL activity unavailable: {activity.error || 'Timeout or connection failed'}</span>
              </div>
            ) : activity.queries.length === 0 ? (
              <div className="field-hint">No active or in-transaction client queries found.</div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>PID</th>
                      <th>State</th>
                      <th>Wait</th>
                      <th>Duration</th>
                      <th>Query</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activity.queries.map((q) => (
                      <tr key={q.pid}>
                        <td className="mono">{q.pid}</td>
                        <td>
                          <span className={`badge ${q.state === 'active' ? 'badge-pending' : 'badge-failed'}`}>
                            {q.state}
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: '12px' }}>
                          {q.wait_event_type ? `${q.wait_event_type}:${q.wait_event ?? ''}` : '—'}
                        </td>
                        <td className="mono">{formatDuration(q.duration_ms)}</td>
                        <td className="mono" style={{ fontSize: '12px', maxWidth: '420px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={q.query}>
                          {q.query || '—'}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy || q.state !== 'active'}
                            onClick={() => void handleCancelPid(q.pid, false)}
                            style={{ marginRight: '6px' }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            disabled={busy || q.state !== 'active'}
                            onClick={() => void handleCancelPid(q.pid, true)}
                          >
                            Terminate
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
