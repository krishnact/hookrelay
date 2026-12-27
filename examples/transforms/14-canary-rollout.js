// @label: Canary Rollout (Deterministic Hash)
// @routerOnly: true
// @order: 140
// Routes a stable percentage of traffic to a canary endpoint using a pure-JS
// FNV-1a hash so the same customer/tenant always lands in the same bucket.
const CANARY_PERCENT = 10;           // Send 10% of entities to canary
const CANARY_ENDPOINT = 'ep_canary'; // Replace with endpoint ID, name, or URL
const STABLE_ENDPOINT = 'ep_stable'; // Replace with endpoint ID, name, or URL

const stickyKey = String(
  getField('tenant_id') ||
  getField('customer_id') ||
  getField('user.id') ||
  headers['x-tenant-id'] ||
  event.id ||
  'default',
);

// FNV-1a 32-bit hash (deterministic, zero external dependencies)
let hash = 2166136261;
for (let i = 0; i < stickyKey.length; i++) {
  hash ^= stickyKey.charCodeAt(i);
  hash = Math.imul(hash, 16777619);
}
const bucket = (hash >>> 0) % 100;
const useCanary = bucket < CANARY_PERCENT;

return {
  payload,
  headers: {
    ...headers,
    'x-rollout-bucket': String(bucket),
    'x-rollout-track': useCanary ? 'canary' : 'stable',
  },
  decisions: {
    include_endpoints: [useCanary ? CANARY_ENDPOINT : STABLE_ENDPOINT],
  },
};
