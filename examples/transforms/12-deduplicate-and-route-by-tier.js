// @label: Deduplicate & Route by Priority Tier
// @routerOnly: true
// @order: 120
// Combines getField(), matchField(), deduplication, exclude/include routing,
// delay_ms, and max_retries in one router transform.
const HIGH_VALUE_THRESHOLD = 1000;
const PRIORITY_ENDPOINTS = ['ep_priority']; // Replace with your VIP endpoint ID(s) or name(s)

const orderId = getField('data.id', getField('id', event.id));
const isHighValue = matchField('data.amount', 'gte', HIGH_VALUE_THRESHOLD);
const isUrgent = matchField('priority', 'eq', 'high') || isHighValue;

// Prevent duplicate processing for the same event/order within 24 hours.
const dedupeKey = `${source_name}:${event_type || 'unknown'}:${orderId}`;

if (isUrgent) {
  return {
    payload: {
      ...payload,
      routing_tier: 'priority',
    },
    decisions: {
      include_endpoints: PRIORITY_ENDPOINTS,
      max_retries: 10,
      dedupe_key: dedupeKey,
      dedupe_window_ms: 86_400_000,
    },
  };
}

// Standard events bypass priority endpoints and wait briefly to smooth bursts.
return {
  payload: {
    ...payload,
    routing_tier: 'standard',
  },
  decisions: {
    exclude_endpoints: PRIORITY_ENDPOINTS,
    delay_ms: 5000,
    max_retries: 3,
    dedupe_key: dedupeKey,
    dedupe_window_ms: 86_400_000,
  },
};
