// @label: Rewrite Query Params & Template Fields
// @order: 130
// Demonstrates inbound `query` mutation, outbound `headers`, and the built-in
// renderTemplate() helper (`{{path || fallback}}` syntax).
const nextQuery = { ...(query || {}) };

// Strip sensitive or noisy query parameters before forwarding.
delete nextQuery.token;
delete nextQuery.api_key;
delete nextQuery.debug;

// Stamp forwarding metadata into query parameters.
nextQuery.hook_source = source_name;
nextQuery.hook_event = event_type || 'unknown';
nextQuery.hook_workspace = workspace.slug || 'default';

// Build correlation metadata using renderTemplate() with literal fallbacks.
const rawRequestId = renderTemplate('{{request.headers.x-request-id}}');
const correlationId = rawRequestId || event.id || 'unknown';
const summary = renderTemplate('{{source_name}}:{{event_type || "event"}}:{{payload.id || "no-id"}}');

return {
  payload: {
    ...payload,
    _meta: {
      correlation_id: correlationId,
      summary,
    },
  },
  query: nextQuery,
  headers: {
    ...headers,
    'x-correlation-id': correlationId,
    'x-hookrelay-summary': summary,
  },
};
