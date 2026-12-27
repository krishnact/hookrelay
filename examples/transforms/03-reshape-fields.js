// @label: Reshape Fields
// @order: 30
return {
  payload: {
    event: event_type,
    email: getField('customer.email', null),
    total: getField('total', 0),
    first_sku: getField('items.0.sku', null),
  },
};
