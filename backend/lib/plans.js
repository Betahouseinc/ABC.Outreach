// The plans on sale. Prices are in the currency's smallest unit (cents, paise) and must match the pricing page.
// scripts/create-razorpay-plans.js creates the matching Razorpay plans from this list.
const PLANS = {
  // 12 payments, then it ends: the price is locked for 12 months, and nobody is moved to a higher price without choosing it.
  founding: { name: 'Founding Launch', domains: 1, cycles: 12, price: { USD: 1500, INR: 129900 } },
  starter: { name: 'Starter Workspace', domains: 2, cycles: 120, price: { USD: 2900, INR: 249900 } },
  agency: { name: 'Agency / Multi-Brand', domains: 10, cycles: 120, price: { USD: 9900, INR: 849900 } },
};
const CURRENCIES = ['USD', 'INR'];

// "Sign up by January 15, 2027": open until that day has ended everywhere, like the banner on the pricing page.
const FOUNDING_SIGNUP_ENDS = Date.parse('2027-01-16T12:00:00Z');

const isPlan = key => typeof key === 'string' && Object.prototype.hasOwnProperty.call(PLANS, key);

// RAZORPAY_PLANS="founding_usd:plan_abc,starter_inr:plan_def" → { founding_usd: 'plan_abc', ... }
function parsePlanIds(text) {
  const out = {};
  for (const part of String(text || '').split(',')) {
    const [key, id] = part.split(':').map(s => (s || '').trim());
    const [plan, currency] = key.toLowerCase().split('_');
    if (isPlan(plan) && CURRENCIES.includes(String(currency).toUpperCase()) && /^plan_\w+$/.test(id || '')) out[`${plan}_${currency}`] = id;
  }
  return out;
}

// RAZORPAY_ONE_TIME="INR,USD" → ['INR', 'USD']
function parseCurrencies(text) {
  const asked = String(text || '').split(',').map(s => s.trim().toUpperCase());
  return CURRENCIES.filter(c => asked.includes(c));
}

module.exports = { PLANS, CURRENCIES, FOUNDING_SIGNUP_ENDS, isPlan, parsePlanIds, parseCurrencies };
