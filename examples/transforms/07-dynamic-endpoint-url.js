// @label: Dynamic Endpoint URL
// @routerOnly: true
// @order: 70
// Requires:
// 1. Target endpoint marked Dynamic (dynamic: true) and attached to this router
// 2. Incoming event authenticated via valid signing secret or source auth token
//
// Example incoming headers (lowercased automatically by HookRelay):
//   authorization: Bearer <hookrelay-source-token>        (authenticates the source)
//   x-target-url: https://tenant.example.com/webhook      (destination URL override)
//   x-target-authorization: Bearer <endpoint-api-token>   (separate auth for destination)
const endpoints = Array.isArray(router.endpoints) ? router.endpoints : [];
const dynamicTarget = endpoints.find((ep) => ep.dynamic);
if (!dynamicTarget) {
  return { payload, decisions: { drop: true, reason: 'No dynamic endpoint attached to router' } };
}

const targetUrl = (headers['x-target-url'] || '').trim();
if (!targetUrl || (!targetUrl.startsWith('https://') && !targetUrl.startsWith('http://'))) {
  return { payload, decisions: { drop: true, reason: 'Missing or invalid x-target-url header' } };
}

// Forward a separate destination credential without leaking source auth or routing headers.
const outHeaders = { ...headers };
delete outHeaders['x-target-url'];
delete outHeaders['x-target-authorization'];

const targetAuth = (headers['x-target-authorization'] || '').trim();
if (targetAuth) {
  outHeaders['authorization'] = targetAuth;
} else {
  // Never forward HookRelay's source auth token to the dynamic destination.
  delete outHeaders['authorization'];
}

return {
  payload,
  headers: outHeaders,
  decisions: {
    include_endpoints: [dynamicTarget.id],
    endpoint_urls: {
      [dynamicTarget.id]: targetUrl,
    },
  },
};
