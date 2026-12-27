import { formatTimestamp } from '../utils/jsonHighlight.ts';
import type { DeliveryAttemptView } from './AttemptInspector.tsx';

export type EventTimelineKind = 'reception' | 'transform' | 'attempt';

export interface EventTimelineItem {
  id: string;
  kind: EventTimelineKind;
  at: string | null;
  title: string;
  subtitle: string;
  durationMs?: number | null;
  durationTitle?: string;
  tone: 'success' | 'error' | 'warning' | 'neutral' | 'accent';
  deliveryId?: string;
  attemptId?: string;
}

interface EventTimelineDelivery {
  id: string;
  status: string;
  created_at?: string | null;
  endpoint_url?: string | null;
  endpoint_name?: string | null;
  router_name?: string | null;
  router_transformed_body?: string | null;
  router_transformed_headers?: string | null;
  router_transformed_query?: string | null;
  has_router_transform?: boolean;
  has_endpoint_transform?: boolean;
  transform_failed_stage?: string | null;
  attempt_history?: DeliveryAttemptView[];
}

interface EventTimelineProps {
  receivedAt: string;
  sourceName: string;
  deliveries: EventTimelineDelivery[];
  onSelect: (item: EventTimelineItem) => void;
}

const TONE_COLOR: Record<EventTimelineItem['tone'], string> = {
  success: 'var(--success-color)',
  error: 'var(--error-color)',
  warning: 'var(--warning-color)',
  accent: 'var(--accent-color)',
  neutral: 'var(--text-muted)',
};

function endpointLabel(delivery: EventTimelineDelivery): string {
  return delivery.endpoint_name?.trim() || delivery.endpoint_url || 'Endpoint';
}

function routeLabel(delivery: EventTimelineDelivery): string {
  return `${delivery.router_name || 'Router'} → ${endpointLabel(delivery)}`;
}

function deliveryHasTransformation(delivery: EventTimelineDelivery): boolean {
  return Boolean(
    delivery.status === 'transform_failed' ||
      delivery.transform_failed_stage ||
      delivery.has_router_transform ||
      delivery.has_endpoint_transform ||
      delivery.router_transformed_body != null ||
      delivery.router_transformed_headers != null ||
      delivery.router_transformed_query != null,
  );
}

function diffMs(start: string | null | undefined, end: string | null | undefined): number | null {
  if (!start || !end) return null;
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  const delta = e - s;
  return delta >= 0 ? delta : null;
}

export function formatStepDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function buildEventTimelineItems(
  receivedAt: string,
  sourceName: string,
  deliveries: EventTimelineDelivery[],
): EventTimelineItem[] {
  const items: EventTimelineItem[] = [
    {
      id: 'reception',
      kind: 'reception',
      at: receivedAt,
      title: 'Received',
      subtitle: `Incoming webhook from ${sourceName}`,
      tone: 'accent',
    },
  ];

  for (const delivery of deliveries) {
    const label = routeLabel(delivery);
    if (deliveryHasTransformation(delivery)) {
      const failed = delivery.status === 'transform_failed' || Boolean(delivery.transform_failed_stage);
      const transformLabel =
        delivery.has_router_transform && delivery.has_endpoint_transform
          ? 'Transformation (router + endpoint)'
          : delivery.has_endpoint_transform
            ? 'Transformation (endpoint)'
            : 'Transformation';
      items.push({
        id: `transform:${delivery.id}`,
        kind: 'transform',
        at: delivery.created_at ?? receivedAt,
        title: transformLabel,
        subtitle: label,
        durationMs: diffMs(receivedAt, delivery.created_at),
        durationTitle: 'Elapsed from webhook receipt to delivery enqueue (includes routing and router transform)',
        tone: failed ? 'error' : 'success',
        deliveryId: delivery.id,
      });
    }

    for (const attempt of delivery.attempt_history ?? []) {
      items.push({
        id: `attempt:${attempt.id}`,
        kind: 'attempt',
        at: attempt.attempted_at,
        title: `Attempt #${attempt.attempt}`,
        subtitle: `${label} · ${attempt.response_status ?? attempt.status}`,
        durationMs: attempt.duration_ms ?? null,
        durationTitle: delivery.has_endpoint_transform
          ? 'Attempt duration (includes endpoint transform and HTTP request)'
          : 'HTTP delivery attempt duration',
        tone: attempt.status === 'success' ? 'success' : 'error',
        deliveryId: delivery.id,
        attemptId: attempt.id,
      });
    }
  }

  return items;
}

export function EventTimeline({ receivedAt, sourceName, deliveries, onSelect }: EventTimelineProps) {
  const items = buildEventTimelineItems(receivedAt, sourceName, deliveries);

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">Timeline</h3>
        <span className="badge badge-neutral mono">{items.length}</span>
      </div>
      <div className="card-body">
        <div className="event-timeline">
          {items.map((item, index) => {
            const durationText = formatStepDuration(item.durationMs);
            return (
              <button
                key={item.id}
                type="button"
                className="event-timeline-item"
                onClick={() => onSelect(item)}
              >
                <span className="event-timeline-rail" aria-hidden="true">
                  <span className="event-timeline-dot" style={{ background: TONE_COLOR[item.tone] }} />
                  {index < items.length - 1 ? <span className="event-timeline-line" /> : null}
                </span>
                <span className="event-timeline-body">
                  <span className="event-timeline-title">{item.title}</span>
                  <span className="event-timeline-subtitle">{item.subtitle}</span>
                </span>
                <span className="event-timeline-meta">
                  {durationText ? (
                    <span className="event-timeline-duration mono" title={item.durationTitle}>
                      {durationText}
                    </span>
                  ) : null}
                  <span className="event-timeline-time mono">
                    {formatTimestamp(item.at)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
