// @label: Format Alert Message (Lodash + Day.js)
// @order: 150
// Turns raw webhook JSON into a compact notification payload suitable for
// Slack/Discord/Teams incoming webhooks using both Lodash and Day.js.
const isError =
  matchField('status', 'eq', 'failed') ||
  matchField('level', 'eq', 'error') ||
  (event_type || '').toLowerCase().includes('fail');

const severity = isError ? 'HIGH' : 'INFO';
const icon = isError ? 'ALERT' : 'EVENT';
const timestamp = dayjs(event.received_at || undefined).format('YYYY-MM-DD HH:mm:ss');

const actor =
  _.get(payload, 'sender.login') ||
  _.get(payload, 'user.email') ||
  _.get(payload, 'customer') ||
  'system';

const headline = _.startCase(event_type || `${source_name} webhook`);
const detail = _.truncate(
  String(
    _.get(payload, 'message') ||
    _.get(payload, 'error.message') ||
    _.get(payload, 'repository.full_name') ||
    _.get(payload, 'id') ||
    event.id ||
    '',
  ),
  { length: 180, omission: '…' },
);

const lines = _.compact([
  `[${icon}] ${headline} (${severity})`,
  `Source: ${source_name} | Actor: ${actor} | Time: ${timestamp}`,
  detail ? `Detail: ${detail}` : '',
  `Event ID: ${event.id || 'n/a'}`,
]);

return {
  payload: {
    text: lines.join('\n'),
    severity,
    event_id: event.id,
  },
};
