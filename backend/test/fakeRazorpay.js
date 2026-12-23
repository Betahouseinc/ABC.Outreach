// In-memory stand-in for lib/razorpay.js that follows Razorpay's documented subscription states.
const DAY = 86_400;

function fakeRazorpay({ now = () => Date.now() } = {}) {
  const subs = {};
  const calls = [];
  const secs = () => Math.floor(now() / 1000);
  const get = id => {
    if (!subs[id]) throw Object.assign(new Error('The id provided does not exist'), { status: 400 });
    return subs[id];
  };
  return {
    subs, calls,
    down: false,
    async createSubscription(body) {
      calls.push(['create', body]);
      const id = `sub_${Object.keys(subs).length + 1}`;
      subs[id] = { id, plan_id: body.plan_id, status: 'created', notes: body.notes, expire_by: body.expire_by, start_at: body.start_at || null, current_start: null, current_end: null, total_count: body.total_count };
      return { ...subs[id] };
    },
    async getSubscription(id) {
      calls.push(['get', id]);
      if (this.down) throw new Error('Razorpay is down');
      return { ...get(id) };
    },
    async cancelSubscription(id, atPeriodEnd) {
      calls.push(['cancel', id, atPeriodEnd]);
      if (!atPeriodEnd) get(id).status = 'cancelled';
      return { ...get(id) };
    },
    // Test controls
    pay(id, days = 30) { Object.assign(get(id), { status: 'active', current_start: secs(), current_end: secs() + days * DAY }); },
    set(id, patch) { Object.assign(get(id), patch); },
  };
}

module.exports = { fakeRazorpay };
