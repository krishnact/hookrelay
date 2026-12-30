import { ActivityIcon, AlertTriangleIcon, ClockIcon, TargetIcon } from './Icons.tsx';
import { ResizableCard, ResizableCardGrid } from './ResizableCardGrid.tsx';
import { formatBucketLabel } from '../utils/timeRange.ts';

interface StatsCardsProps {
  stats: any;
  systemStatus?: {
    checks?: {
      spool?: {
        pending_files?: number;
        counts_approximate?: boolean;
        warning?: boolean;
      };
      wal?: {
        present?: boolean;
        pending_bytes?: number;
        disk_pressure?: 'ok' | 'warning' | 'critical' | 'unknown';
      } | null;
    };
    queue?: {
      total_queued?: number;
      due_now?: number;
      in_flight?: number;
      oldest_queued_at?: string | null;
      oldest_queued_age_ms?: number | null;
      snapshot_at?: string | null;
    };
  } | null;
  expandedChart?: boolean;
  rangeLabel?: string;
}

function formatLagCompact(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const totalHr = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHr < 24) return remMin > 0 ? `${totalHr}h ${remMin}m` : `${totalHr}h`;
  const days = Math.floor(totalHr / 24);
  const remHr = totalHr % 24;
  return remHr > 0 ? `${days}d ${remHr}h` : `${days}d`;
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function StatsCards({ stats, systemStatus, expandedChart = false, rangeLabel }: StatsCardsProps) {
  if (!stats) return null;

  const spool = systemStatus?.checks?.spool;
  const wal = systemStatus?.checks?.wal;
  const globalQueue = systemStatus?.queue;
  const hasGlobalQueue = typeof globalQueue?.total_queued === 'number';
  const globalQueuedCount = Number(globalQueue?.total_queued ?? 0);
  const globalLag = globalQueuedCount > 0 ? formatLagCompact(globalQueue?.oldest_queued_age_ms) : null;
  const isRangeFiltered = Boolean(rangeLabel && rangeLabel !== 'All time');
  const completedDeliveries =
    Number(stats.successful_deliveries ?? 0) +
    Number(stats.failed_deliveries ?? 0) +
    Number(stats.dead_deliveries ?? 0);
  const hasCompletedDeliveries = completedDeliveries > 0;
  const spoolPending = Number(spool?.pending_files ?? 0);
  const walPendingBytes = Number(wal?.pending_bytes ?? 0);
  const hasIntakeBacklog = spoolPending > 0 || walPendingBytes > 0;
  const hasWalInfo = Boolean(wal?.present);
  const showIntakeLine = Boolean(systemStatus?.checks?.spool || hasWalInfo);
  const walPressure = wal?.disk_pressure;
  const intakeColor =
    walPressure === 'critical'
      ? 'var(--error-text)'
      : hasIntakeBacklog || walPressure === 'warning' || spool?.warning
        ? 'var(--warning-text)'
        : 'var(--text-muted)';

  const events: { hour: string; count: number }[] = stats.events_per_hour || [];
  const counts = events.map((h) => h.count);
  const maxCount = Math.max(...counts, 1);
  const chartHeight = expandedChart ? 140 : 48;
  const chartWidth = expandedChart ? 640 : 280;
  const grain =
    stats.bucket === 'day'
      ? 'day'
      : stats.bucket === '5m'
        ? '5m'
        : stats.bucket === 'minute'
          ? 'minute'
          : 'hour';
  const volumeLabel = !rangeLabel || rangeLabel === 'All time'
    ? 'Volume (Last 24h)'
    : `Volume (${rangeLabel})`;
  const peakUnit = grain === 'day' ? '/day' : grain === '5m' ? '/5m' : grain === 'minute' ? '/min' : '/hr';

  const points = events
    .map((h, i) => {
      const x = (i / Math.max(events.length - 1, 1)) * chartWidth;
      const y = chartHeight - (h.count / maxCount) * (chartHeight - 8) - 2;
      return `${x},${y}`;
    })
    .join(' ');

  const filledPoints = events.length > 0 ? `0,${chartHeight} ${points} ${chartWidth},${chartHeight}` : '';

  const chartCard = events.length > 0 && (
    <ResizableCard id="stats.volume" defaultCols={12} className="stats-volume-card">
    <div className={`stat-card ${expandedChart ? '' : 'kpi-strip-chart'}`} style={{ gap: '8px' }}>
      <div className="stat-label">
        <span>{volumeLabel}</span>
        <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
          Peak {maxCount}{peakUnit}
        </span>
      </div>
      <div style={{ width: '100%', height: expandedChart ? '150px' : '50px' }}>
        <svg viewBox={`0 0 ${chartWidth} ${chartHeight}`} width="100%" height="100%" preserveAspectRatio="none">
          <defs>
            <linearGradient id={expandedChart ? 'chartGradFull' : 'chartGradCompact'} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-color)" stopOpacity="0.32" />
              <stop offset="100%" stopColor="var(--accent-color)" stopOpacity="0.0" />
            </linearGradient>
          </defs>
          <line x1="0" y1={chartHeight / 2} x2={chartWidth} y2={chartHeight / 2} stroke="var(--chart-grid)" strokeWidth="1" />
          <line x1="0" y1={chartHeight - 1} x2={chartWidth} y2={chartHeight - 1} stroke="var(--chart-grid-strong)" strokeWidth="1" />
          {points && (
            <polygon
              points={filledPoints}
              fill={`url(#${expandedChart ? 'chartGradFull' : 'chartGradCompact'})`}
            />
          )}
          {points && (
            <polyline
              points={points}
              fill="none"
              stroke="var(--accent-color)"
              strokeWidth={expandedChart ? '2' : '1.75'}
              strokeLinejoin="round"
            />
          )}
        </svg>
      </div>
      {expandedChart && (
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--text-muted)' }}>
          <span>{formatBucketLabel(events[0]?.hour) || 'Start'}</span>
          <span>{formatBucketLabel(events[Math.floor(events.length / 2)]?.hour) || ''}</span>
          <span>Now</span>
        </div>
      )}
    </div>
    </ResizableCard>
  );

  const cards = (
    <>
      <ResizableCard id="stats.total" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Total Webhooks</span>
          <ActivityIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div className="stat-value">{stats.total_events.toLocaleString()}</div>
        <div className="stat-meta" style={{ color: 'var(--success-text)' }}>
          {rangeLabel && rangeLabel !== 'All time'
            ? rangeLabel
            : `+${stats.events_today.toLocaleString()} today`}
        </div>
      </div>
      </ResizableCard>

      <ResizableCard id="stats.delivery" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Delivery Rate</span>
          <TargetIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div
          className="stat-value"
          style={{
            color: !hasCompletedDeliveries
              ? 'var(--text-muted)'
              : stats.success_rate >= 95
                ? 'var(--success-text)'
                : stats.success_rate >= 80
                  ? 'var(--warning-text)'
                  : 'var(--error-text)',
          }}
        >
          {hasCompletedDeliveries ? `${stats.success_rate}%` : '—'}
        </div>
        <div className="stat-meta">
          {hasCompletedDeliveries
            ? `${stats.successful_deliveries.toLocaleString()} / ${stats.total_deliveries.toLocaleString()} deliveries`
            : stats.total_deliveries > 0
              ? `0 completed of ${stats.total_deliveries.toLocaleString()} queued`
              : 'No deliveries in range'}
        </div>
      </div>
      </ResizableCard>

      <ResizableCard id="stats.pending" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Pending Queue</span>
          <ClockIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div
          className="stat-value"
          style={{ color: stats.pending_deliveries > 0 ? 'var(--warning-text)' : 'var(--text-primary)' }}
        >
          {stats.pending_deliveries.toLocaleString()}
        </div>
        <div className="stat-meta">
          {isRangeFiltered ? `In ${rangeLabel} · awaiting dispatch` : 'Awaiting dispatch / retry'}
        </div>
        {hasGlobalQueue && (isRangeFiltered || globalLag) && (
          <div
            className="stat-meta mono"
            style={{
              color: globalQueuedCount > 0 ? 'var(--warning-text)' : 'var(--text-muted)',
              fontSize: '11px',
              marginTop: '2px',
            }}
            title={
              globalQueue?.oldest_queued_at
                ? `Oldest queued delivery arrived ${new Date(globalQueue.oldest_queued_at).toLocaleString()}${globalQueue.snapshot_at ? ` (snapshot ${new Date(globalQueue.snapshot_at).toLocaleTimeString()})` : ''}`
                : globalQueue?.snapshot_at
                  ? `Global queue snapshot taken at ${new Date(globalQueue.snapshot_at).toLocaleTimeString()}`
                  : undefined
            }
          >
            {isRangeFiltered ? `Global: ${globalQueuedCount.toLocaleString()}` : null}
            {isRangeFiltered && globalLag ? ' · ' : null}
            {globalLag ? `Oldest lag: ${globalLag}` : null}
          </div>
        )}
        {showIntakeLine && (
          <div
            className="stat-meta mono"
            style={{ color: intakeColor, fontSize: '11px', marginTop: '2px' }}
            title="Events accepted at HTTP 202 and buffered on disk waiting to drain into PostgreSQL"
          >
            {hasWalInfo ? `WAL: ${formatBytesCompact(walPendingBytes)}` : 'WAL: —'}
            {' · '}
            {`Spool: ${spoolPending.toLocaleString()}${spool?.counts_approximate ? '+' : ''} files`}
          </div>
        )}
      </div>
      </ResizableCard>

      <ResizableCard id="stats.dead" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Dead Letter</span>
          <AlertTriangleIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div
          className="stat-value"
          style={{ color: stats.dead_deliveries > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}
        >
          {stats.dead_deliveries.toLocaleString()}
        </div>
        <div className="stat-meta">Exceeded max retries</div>
      </div>
      </ResizableCard>
    </>
  );

  return (
    <ResizableCardGrid>
      {cards}
      {chartCard}
    </ResizableCardGrid>
  );
}
