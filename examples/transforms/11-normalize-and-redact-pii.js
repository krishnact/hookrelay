// @label: Normalize Keys & Redact PII (Lodash)
// @order: 110
// Demonstrates Lodash (available as `lodash` or `_`):
// - Recursively converts object keys to snake_case
// - Redacts sensitive fields (email, phone, ssn, token, password, card_number, api_key)
// - Truncates excessively long string values to keep downstream payloads compact
const SENSITIVE_KEYS = new Set([
  'password',
  'secret',
  'token',
  'api_key',
  'access_token',
  'ssn',
  'card_number',
  'cvv',
  'credit_card',
]);

function maskEmail(value) {
  const idx = value.indexOf('@');
  if (idx <= 1) return '***';
  return `${value.slice(0, 2)}***${value.slice(idx)}`;
}

function sanitize(value) {
  if (_.isArray(value)) {
    return value.map(sanitize);
  }
  if (!_.isPlainObject(value)) {
    return typeof value === 'string'
      ? _.truncate(value, { length: 500, omission: '…' })
      : value;
  }

  const snakeObj = _.mapKeys(value, (_v, key) => _.snakeCase(String(key)));
  const out = {};
  for (const [key, val] of Object.entries(snakeObj)) {
    if (SENSITIVE_KEYS.has(key)) {
      out[key] = '[REDACTED]';
    } else if (key === 'email' && typeof val === 'string') {
      out[key] = maskEmail(val);
    } else if (key === 'phone' && typeof val === 'string') {
      out[key] = val.length > 4 ? `***${val.slice(-4)}` : '****';
    } else {
      out[key] = sanitize(val);
    }
  }
  return out;
}

return {
  payload: sanitize(payload),
  headers: {
    ...headers,
    'x-pii-redacted': 'true',
  },
};
