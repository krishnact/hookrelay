// @label: Random Load Balance
// @routerOnly: true
// @order: 60
const endpoints = Array.isArray(router.endpoints) ? router.endpoints : [];
if (endpoints.length === 0) {
  return { payload };
}
const selected = endpoints[Math.floor(Math.random() * endpoints.length)];
return {
  payload,
  decisions: {
    include_endpoints: [selected.id],
  },
};
