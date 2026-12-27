// @label: Modify Headers
// @order: 40
return {
  payload,
  headers: {
    ...headers,
    'x-hookrelay-source': source_name,
    'x-hookrelay-event': event_type || 'unknown',
  },
};
