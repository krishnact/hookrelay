// @label: Drop Events From Yesterday
// @order: 90
// Uses Day.js (core API) to drop events whose timestamp falls on yesterday.
// Checks payload.created_at / payload.timestamp first, then falls back to event.received_at.
const rawTimestamp =
  getField('created_at') ||
  getField('timestamp') ||
  event.received_at ||
  null;

if (!rawTimestamp) {
  return { payload };
}

const occurred = dayjs(rawTimestamp);
if (!occurred.isValid()) {
  return { payload };
}

const yesterday = dayjs().subtract(1, 'day');

if (occurred.isSame(yesterday, 'day')) {
  return {
    payload,
    decisions: {
      drop: true,
      reason: `Dropped stale event from yesterday (${occurred.format('YYYY-MM-DD')})`,
    },
  };
}

return {
  payload: {
    ...payload,
    occurred_date: occurred.format('YYYY-MM-DD'),
  },
};
