// Creates the monthly plans from lib/plans.js in Razorpay and prints the RAZORPAY_PLANS line for .env.
// Uses the keys in .env, so run it once with test keys and again with live keys. Safe to repeat: it reuses matching plans.
//   node scripts/create-razorpay-plans.js            both currencies
//   node scripts/create-razorpay-plans.js INR        only INR (before international cards are approved)
require('dotenv').config();
const { PLANS, CURRENCIES } = require('../lib/plans');
const { createRazorpay } = require('../lib/razorpay');

async function main() {
  const keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) throw new Error('Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env first.');
  const wanted = process.argv.slice(2).map(s => s.toUpperCase());
  const bad = wanted.filter(c => !CURRENCIES.includes(c));
  if (bad.length) throw new Error(`Unknown currency: ${bad.join(', ')}. Use ${CURRENCIES.join(' or ')}.`);
  const rz = createRazorpay({ keyId, keySecret });
  console.log(keyId.startsWith('rzp_test_') ? 'Test mode' : 'LIVE mode');

  const existing = (await rz.listPlans()).items || [];
  const line = [];
  for (const currency of wanted.length ? wanted : CURRENCIES) {
    for (const [key, p] of Object.entries(PLANS)) {
      const amount = p.price[currency];
      const same = existing.find(e => e.period === 'monthly' && e.interval === 1 && e.item && e.item.amount === amount && e.item.currency === currency && e.notes && e.notes.exomail_plan === key);
      const plan = same || await rz.createPlan({
        period: 'monthly', interval: 1,
        item: { name: `eXoMail ${p.name}`, amount, currency, description: `${p.domains} sending domain${p.domains === 1 ? '' : 's'}, billed monthly` },
        notes: { exomail_plan: key },
      });
      console.log(`${same ? 'found  ' : 'created'} ${key} ${currency} ${(amount / 100).toFixed(2)}  ${plan.id}`);
      line.push(`${key}_${currency.toLowerCase()}:${plan.id}`);
    }
  }
  console.log(`\nPut this in .env:\nRAZORPAY_PLANS=${line.join(',')}`);
}

main().catch(err => { console.error(err.message); process.exit(1); });
