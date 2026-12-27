// @label: Route Decisions
// @routerOnly: true
// @order: 50
return {
  payload,
  decisions: {
    include_endpoints: ['orders-receiver'],
    delay_ms: 5000,
    max_retries: 3,
    dedupe_key: getField('id', event.id),
  },
};
