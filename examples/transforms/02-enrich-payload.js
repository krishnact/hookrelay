// @label: Enrich Payload
// @order: 20
return {
  payload: {
    ...payload,
    forwarded_by: 'hookrelay',
    source: source_name,
    received_event_type: event_type,
  },
};
