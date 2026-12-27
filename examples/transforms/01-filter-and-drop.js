// @label: Filter & Drop
// @order: 10
if (!matchField('status', 'eq', 'paid')) {
  return { payload, decisions: { drop: true, reason: 'Only paid orders are forwarded' } };
}
return { payload };
