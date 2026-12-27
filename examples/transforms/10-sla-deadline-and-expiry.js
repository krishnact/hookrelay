// @label: SLA Deadline & Expiry Check (Day.js)
// @order: 100
// Uses Day.js (core API) to:
// 1. Drop events whose explicit `expires_at` timestamp has already passed
// 2. Compute an SLA target timestamp based on event priority
// 3. Stamp remaining minutes and breach status onto the payload and headers
const SLA_MINUTES_BY_PRIORITY = {
  critical: 15,
  high: 60,
  normal: 240,
  low: 1440,
};

const now = dayjs();
const expiresAtRaw = getField('expires_at');
if (expiresAtRaw) {
  const expiresAt = dayjs(expiresAtRaw);
  if (expiresAt.isValid() && expiresAt.isBefore(now)) {
    return {
      payload,
      decisions: {
        drop: true,
        reason: `Event expired at ${expiresAt.toISOString()}`,
      },
    };
  }
}

const rawPriority = String(getField('priority', 'normal')).toLowerCase();
const priority = Object.prototype.hasOwnProperty.call(SLA_MINUTES_BY_PRIORITY, rawPriority)
  ? rawPriority
  : 'normal';
const slaMinutes = SLA_MINUTES_BY_PRIORITY[priority];

const received = event.received_at ? dayjs(event.received_at) : now;
const baseTime = received.isValid() ? received : now;
const dueAt = baseTime.add(slaMinutes, 'minute');
const minutesRemaining = dueAt.diff(now, 'minute');
const breached = minutesRemaining < 0;

return {
  payload: {
    ...payload,
    sla: {
      priority,
      target_minutes: slaMinutes,
      due_at: dueAt.toISOString(),
      minutes_remaining: minutesRemaining,
      breached,
    },
  },
  headers: {
    ...headers,
    'x-sla-tier': priority,
    'x-sla-due-at': dueAt.toISOString(),
    'x-sla-breached': String(breached),
  },
};
