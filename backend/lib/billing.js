// Company plans, paid through Razorpay: monthly Subscriptions, or (RAZORPAY_ONE_TIME, for accounts without
// Subscriptions) one-time Orders that each pay for one month.
//
// Razorpay is the source of truth. Its webhooks can arrive twice or out of order, so a webhook (or a finished
// checkout) only tells us to look: we then read the subscription from Razorpay and save what it says.
//
// Setup is free; sending a campaign needs a plan. That rule applies only when BILLING_REQUIRED=true and the
// Razorpay keys are set, and never to our own (house) companies or ones marked comped.
const { PLANS, CURRENCIES, FOUNDING_SIGNUP_ENDS, isPlan } = require('./plans');
const crypto = require('crypto');
const { createRazorpay, verifyWebhook, verifyCheckout, verifyOrder } = require('./razorpay');

const DAY_MS = 86_400_000;
const LOCK_MONTHS = 12;
const PAY_EARLY_DAYS = 7;    // one-time: how long before a month ends the next one can be paid
const ORDER_CHECK_DAYS = 3;  // one-time: how long we keep asking Razorpay about an order nobody confirmed
// Razorpay still has a running subscription, so a second checkout would charge the customer twice.
const RUNNING = ['authenticated', 'active', 'pending', 'paused'];
const FINISHED = ['none', 'cancelled', 'completed', 'expired'];
const NOTHING_PAID = { subscription_id: null, status: 'none', plan: null, paid_until: null, founding_started_at: null, cancel_at_period_end: false };

const userError = message => Object.assign(new Error(message), { userFacing: true });
const toIso = seconds => (seconds ? new Date(seconds * 1000).toISOString() : null);

// January 31 + 1 month = February 28, not March 3.
function addMonth(ms) {
  const d = new Date(ms), day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + 1);
  if (d.getUTCDate() !== day) d.setUTCDate(0);
  return d.getTime();
}

function createBilling({ db, config, razorpay = null, now = () => Date.now(), log = console }) {
  const { keyId, keySecret, webhookSecret, planIds, oneTime: oneTimeCurrencies = [] } = config.razorpay;
  const hasPlans = Object.keys(planIds).length > 0;
  const oneTime = !hasPlans && oneTimeCurrencies.length > 0;
  const configured = !!(keyId && keySecret && (hasPlans || oneTime));
  const onSale = (plan, currency) => (oneTime ? oneTimeCurrencies.includes(currency) : !!planIds[`${plan}_${currency.toLowerCase()}`]);
  const testMode = /^rzp_test_/.test(keyId);
  const enforced = configured && !!config.billingRequired;
  const rz = razorpay || (configured ? createRazorpay({ keyId, keySecret }) : null);
  const isHouse = orgId => config.houseOrgIds.includes(orgId);

  async function getRow(orgId) {
    const { data, error } = await db.from('org_billing').select('*').eq('org_id', orgId).maybeSingle();
    if (error) throw new Error(error.message);
    // Payments made with test keys mean nothing once live keys are in (and the other way round): start clean.
    return withOrders(orgId, data && data.test_mode !== testMode ? { ...data, ...NOTHING_PAID } : data);
  }

  async function ordersOf(orgId, status) {
    const { data, error } = await db.from('billing_orders').select('*').eq('org_id', orgId).eq('test_mode', testMode).eq('status', status);
    if (error) throw new Error(error.message);
    return data;
  }

  // Adds the months paid for one at a time to a company's row. They are worked out from the orders each time, so
  // a paid order can't be counted twice or lost halfway.
  async function withOrders(orgId, row) {
    const paid = await ordersOf(orgId, 'paid');
    if (!paid.length) return row;
    paid.sort((a, b) => Date.parse(a.period_start) - Date.parse(b.period_start));
    const last = paid[paid.length - 1];
    const founding = paid.filter(o => o.plan === 'founding');
    const out = {
      ...(row || { org_id: orgId, ...NOTHING_PAID }),
      founding_started_at: (row && row.founding_started_at) || (founding.length ? founding[0].period_start : null),
      founding_payments: founding.length,
    };
    if (out.paid_until && Date.parse(out.paid_until) > Date.parse(last.period_end)) return out; // a subscription runs longer
    const current = paid.find(o => Date.parse(o.period_start) <= now() && now() < Date.parse(o.period_end)) || last;
    return { ...out, plan: current.plan, currency: out.currency || current.currency, paid_until: last.period_end };
  }

  async function save(orgId, patch) {
    const { data, error } = await db.from('org_billing')
      .upsert({ org_id: orgId, ...patch, updated_at: new Date(now()).toISOString() }, { onConflict: 'org_id' }).select().single();
    if (error) throw new Error(error.message);
    return data;
  }

  const subIdOf = row => (row && row.subscription_id) || null;
  // Written with every subscription, so what getRow blanked out is blank in the database too.
  const keepPaid = row => ({ plan: (row && row.plan) || null, paid_until: (row && row.paid_until) || null, founding_started_at: (row && row.founding_started_at) || null });

  // Paid up, or Razorpay is still retrying a failed renewal ("pending"). When it gives up the status is "halted".
  function isPaid(row) {
    if (!row) return false;
    if (row.comped) return true;
    return ['active', 'pending'].includes(row.status) || (!!row.paid_until && Date.parse(row.paid_until) > now());
  }

  // Saves what Razorpay says about a subscription.
  async function apply(orgId, row, sub) {
    const key = Object.keys(planIds).find(k => planIds[k] === sub.plan_id);
    const patch = { ...keepPaid(row), subscription_id: sub.id, status: sub.status, test_mode: testMode };
    // Razorpay reports "completed" when the last period starts, not when it ends. An unpaid (pending / halted)
    // subscription also has a current period, so the period only counts as paid in these two states.
    if (['active', 'completed'].includes(sub.status)) {
      if (sub.current_end) patch.paid_until = toIso(sub.current_end);
      if (key) {
        const [plan, currency] = key.split('_');
        Object.assign(patch, { plan, chosen_plan: plan, currency: currency.toUpperCase() });
        if (plan === 'founding' && !(row && row.founding_started_at)) patch.founding_started_at = toIso(sub.current_start) || new Date(now()).toISOString();
      } else {
        log.error(`[exo-mail] subscription ${sub.id} is on Razorpay plan ${sub.plan_id}, which is not in RAZORPAY_PLANS`);
      }
    }
    return withOrders(orgId, await save(orgId, patch));
  }

  async function refresh(orgId, row) {
    const id = subIdOf(row);
    if (!id || !rz) return row;
    return apply(orgId, row, await rz.getSubscription(id));
  }

  // The founding price is for companies that signed up in time, for 12 months from their first payment.
  function foundingOpen(row, orgCreatedAt) {
    if (!(Date.parse(orgCreatedAt) < FOUNDING_SIGNUP_ENDS)) return false;
    if (!row || !row.founding_started_at) return true;
    if (row.founding_payments >= LOCK_MONTHS) return false;
    const lockEnds = new Date(row.founding_started_at);
    lockEnds.setUTCMonth(lockEnds.getUTCMonth() + LOCK_MONTHS);
    return now() < lockEnds.getTime();
  }

  async function orgCreatedAt(orgId) {
    const { data, error } = await db.from('organizations').select('created_at').eq('id', orgId).single();
    if (error) throw new Error(error.message);
    return data.created_at;
  }

  // The row, re-read from Razorpay first when ours looks out of date (for example, a webhook never arrived).
  async function currentRow(orgId) {
    let row = await getRow(orgId);
    if (row && row.comped) return row;
    if (!isPaid(row)) {
      try {
        if (await checkOpenOrders(orgId)) row = await getRow(orgId);
      } catch (err) { log.error(`[exo-mail] could not check the orders for company ${orgId}: ${err.message}`); }
    }
    if (!subIdOf(row)) return row;
    const renewalOverdue = row.status === 'active' && (!row.paid_until || Date.parse(row.paid_until) < now() - DAY_MS);
    const mayHavePaid = !isPaid(row) && !FINISHED.includes(row.status);
    if (!renewalOverdue && !mayHavePaid) return row;
    try {
      return await refresh(orgId, row);
    } catch (err) {
      log.error(`[exo-mail] could not check the subscription for company ${orgId}: ${err.message}`);
      return row;
    }
  }

  // ---- Limits ----

  const limitFor = (row, paid) => {
    const key = (paid && row.plan) || (row && row.chosen_plan);
    return isPlan(key) ? PLANS[key].domains : 1;
  };

  // How many sending domains this company may add. null = no limit.
  async function domainLimit(orgId) {
    if (!enforced || isHouse(orgId)) return null;
    const row = await currentRow(orgId);
    if (row && row.comped) return null;
    return limitFor(row, isPaid(row));
  }

  // Why this company can't send a campaign, or null if it can.
  async function sendError(orgId) {
    if (!enforced || isHouse(orgId)) return null;
    const row = await currentRow(orgId);
    if (row && row.comped) return null;
    if (!isPaid(row)) {
      if (oneTime && row && row.plan) return 'Your paid month has ended, so sending is off. Pay for another month in Billing. Nothing has been deleted.';
      return row && row.status === 'halted'
        ? 'Your last payment failed, so sending is off. Restart your plan in Billing. Nothing has been deleted.'
        : 'Choose a plan in Billing to start sending. Setup, test runs and test emails are free.';
    }
    const limit = limitFor(row, true);
    const { count, error } = await db.from('sender_domains').select('id', { count: 'exact', head: true }).eq('org_id', orgId);
    if (error) throw new Error(error.message);
    if (count > limit) return `Your plan covers ${limit} sending domain${limit === 1 ? '' : 's'} and you have ${count}. Remove some in Settings, or move to a bigger plan.`;
    return null;
  }

  // ---- Billing page ----

  async function view(orgId) {
    if (!configured) return { enabled: false };
    if (isHouse(orgId)) return { enabled: false, house: true };
    await checkOpenOrders(orgId).catch(err => log.error(`[exo-mail] could not check the orders for company ${orgId}: ${err.message}`));
    let row = await getRow(orgId);
    if (subIdOf(row) && !FINISHED.includes(row.status)) {
      try { row = await refresh(orgId, row); } catch (err) { log.error(`[exo-mail] could not check the subscription for company ${orgId}: ${err.message}`); }
    }
    const founding = foundingOpen(row, await orgCreatedAt(orgId));
    const paid = isPaid(row);
    return {
      enabled: true,
      required: enforced,
      test_mode: testMode,
      one_time: oneTime,
      can_pay: !oneTime || !paid || canPayEarly(row),
      paid,
      comped: !!(row && row.comped),
      status: row ? row.status : 'none',
      running: !!row && RUNNING.includes(row.status),
      plan: paid ? row.plan : null,
      chosen_plan: (row && row.chosen_plan) || null,
      currency: (row && row.currency) || null,
      paid_until: (row && row.paid_until) || null,
      cancel_at_period_end: !!(row && row.cancel_at_period_end),
      currencies: CURRENCIES.filter(c => Object.keys(PLANS).some(k => onSale(k, c))),
      plans: Object.entries(PLANS).filter(([key]) => key !== 'founding' || founding).map(([key, p]) => ({
        key, name: p.name, domains: p.domains, cycles: p.cycles,
        price: Object.fromEntries(CURRENCIES.filter(c => onSale(key, c)).map(c => [c, p.price[c]])),
      })),
    };
  }

  // ---- One month at a time ----

  const canPayEarly = row => !!row.paid_until && Date.parse(row.paid_until) - now() <= PAY_EARLY_DAYS * DAY_MS;

  // Creates (or reuses) the Razorpay order for one month of a plan.
  async function startOrder(orgId, { plan, currency }) {
    if (!configured || !oneTime) throw userError('One-time payments are not switched on.');
    if (isHouse(orgId)) throw userError("This company doesn't need a plan.");
    if (!isPlan(plan) || !CURRENCIES.includes(currency) || !onSale(plan, currency)) throw userError('Choose one of the plans shown.');
    await checkOpenOrders(orgId);
    const row = await getRow(orgId);
    if (row && row.comped) throw userError("Your company doesn't need to pay for a plan.");
    if (row && RUNNING.includes(row.status)) throw userError('You already have a plan. Refresh this page to see it.');
    if (isPaid(row) && !canPayEarly(row)) throw userError(`You have already paid for this month. You can pay for the next one in its last ${PAY_EARLY_DAYS} days.`);
    if (plan === 'founding' && !foundingOpen(row, await orgCreatedAt(orgId))) throw userError('The founding price has ended. Choose another plan.');

    const amount = PLANS[plan].price[currency];
    const same = (await ordersOf(orgId, 'created')).find(o => o.plan === plan && o.currency === currency && o.amount === amount && Date.parse(o.created_at) > now() - DAY_MS);
    if (same) return { key_id: keyId, order_id: same.id, amount, currency };

    const order = await rz.createOrder({ amount, currency, receipt: `exomail_${crypto.randomBytes(8).toString('hex')}`, notes: { org_id: orgId, plan } });
    const { error } = await db.from('billing_orders').insert({ id: order.id, org_id: orgId, plan, currency, amount, status: 'created', test_mode: testMode, created_at: new Date(now()).toISOString() });
    if (error) throw new Error(error.message);
    await save(orgId, { chosen_plan: plan, currency });
    return { key_id: keyId, order_id: order.id, amount, currency };
  }

  // Marks an order paid if Razorpay says it is, and gives the company its month. Safe to repeat: only the first
  // call changes anything. Returns true if the order is paid.
  async function settleOrder(order, paymentId) {
    let remote = await rz.getOrder(order.id);
    if (remote.status !== 'paid' && paymentId) {
      // Razorpay hands back money that is authorised but never captured, so capture it if the account isn't set to.
      const p = await rz.getPayment(paymentId);
      if (p.order_id === order.id && p.status === 'authorized') {
        await rz.capturePayment(p.id, p.amount, p.currency).catch(err => log.error(`[exo-mail] could not capture payment ${p.id}: ${err.message}`));
        remote = await rz.getOrder(order.id);
      }
    }
    if (remote.status !== 'paid') return false;
    const row = await getRow(order.org_id);
    const start = Math.max(now(), (row && row.paid_until && Date.parse(row.paid_until)) || 0); // paid early: starts when this month ends
    const { error } = await db.from('billing_orders')
      .update({ status: 'paid', payment_id: paymentId || null, period_start: new Date(start).toISOString(), period_end: new Date(addMonth(start)).toISOString() })
      .eq('id', order.id).eq('status', 'created');
    if (error) throw new Error(error.message);
    return true;
  }

  // Picks up payments we were never told about: the browser closed too soon and no webhook came.
  async function checkOpenOrders(orgId) {
    let settled = 0;
    for (const o of await ordersOf(orgId, 'created')) {
      if (Date.parse(o.created_at) > now() - ORDER_CHECK_DAYS * DAY_MS && await settleOrder(o)) settled++;
    }
    return settled;
  }

  // The last paid month of each company that hasn't arranged the next one and will have to stop sending within a week.
  // founding_ended: it was on the founding price and can't buy another month at it.
  async function endingSoon() {
    if (!enforced) return [];
    const { data, error } = await db.from('billing_orders').select('*').eq('status', 'paid').eq('test_mode', testMode)
      .gt('period_end', new Date(now()).toISOString()).lte('period_end', new Date(now() + PAY_EARLY_DAYS * DAY_MS).toISOString());
    if (error) throw new Error(error.message);
    const out = [];
    for (const o of data) {
      if (isHouse(o.org_id)) continue;
      await checkOpenOrders(o.org_id).catch(err => log.error(`[exo-mail] could not check the orders for company ${o.org_id}: ${err.message}`));
      const row = await getRow(o.org_id);
      if (row.comped || RUNNING.includes(row.status) || Date.parse(row.paid_until) !== Date.parse(o.period_end)) continue;
      out.push({ ...o, founding_ended: o.plan === 'founding' && !foundingOpen(row, await orgCreatedAt(o.org_id)) });
    }
    return out;
  }

  // The payment window finished. The order must be this company's own, and the signature must be Razorpay's.
  async function confirmOrder(orgId, { orderId, paymentId, signature }) {
    if (![orderId, paymentId, signature].every(v => v && typeof v === 'string')) throw userError('Some payment details are missing.');
    const { data: order, error } = await db.from('billing_orders').select('*').eq('id', orderId).eq('org_id', orgId).eq('test_mode', testMode).maybeSingle();
    if (error) throw new Error(error.message);
    if (!order || !verifyOrder({ orderId: order.id, paymentId, signature }, keySecret)) throw userError("We couldn't confirm that payment. If you were charged, contact support and we'll fix it.");
    if (order.status === 'created') await settleOrder(order, paymentId);
    return view(orgId);
  }

  // ---- Monthly subscriptions ----

  // Creates (or reuses) the subscription that Razorpay's checkout window then collects payment for.
  async function startCheckout(orgId, { plan, currency }) {
    if (!configured || !hasPlans) throw userError('Billing is not switched on yet.');
    if (isHouse(orgId)) throw userError("This company doesn't need a plan.");
    const planId = isPlan(plan) && CURRENCIES.includes(currency) ? planIds[`${plan}_${currency.toLowerCase()}`] : null;
    if (!planId) throw userError('Choose one of the plans shown.');
    let row = await getRow(orgId);
    if (row && row.comped) throw userError("Your company doesn't need to pay for a plan.");
    if (plan === 'founding' && !foundingOpen(row, await orgCreatedAt(orgId))) throw userError('The founding price has ended. Choose another plan.');

    const oldId = subIdOf(row);
    if (oldId) {
      const old = await rz.getSubscription(oldId);
      row = await apply(orgId, row, old);
      if (RUNNING.includes(old.status)) throw userError('You already have a plan. Refresh this page to see it.');
      if (old.status === 'created' && old.plan_id === planId && (!old.expire_by || old.expire_by * 1000 > now() + 10 * 60_000)) {
        return { key_id: keyId, subscription_id: old.id };
      }
      // Close the unpaid one, so the customer can't end up paying for both.
      if (old.status === 'halted') await rz.cancelSubscription(old.id, false);
      else if (old.status === 'created') await rz.cancelSubscription(old.id, false).catch(err => log.error(`[exo-mail] could not close unpaid subscription ${old.id}: ${err.message}`));
    }

    // Still inside time already paid for (say, the last founding month): the new plan's first charge waits until that ends.
    const paidUntil = row && row.paid_until ? Date.parse(row.paid_until) : 0;
    const startLater = paidUntil > now() + 60 * 60_000;
    const sub = await rz.createSubscription({
      plan_id: planId,
      total_count: PLANS[plan].cycles,
      quantity: 1,
      customer_notify: true,
      ...(startLater ? { start_at: Math.floor(paidUntil / 1000) } : {}),
      // An abandoned checkout can't be paid weeks later.
      expire_by: Math.floor(Math.min(now() + DAY_MS, startLater ? paidUntil : Infinity) / 1000),
      notes: { org_id: orgId, plan },
    });
    await save(orgId, { ...keepPaid(row), chosen_plan: plan, currency, subscription_id: sub.id, status: sub.status, cancel_at_period_end: false, test_mode: testMode });
    return { key_id: keyId, subscription_id: sub.id };
  }

  // The checkout window finished: check it really came from Razorpay, then read the subscription.
  async function confirmCheckout(orgId, { paymentId, signature }) {
    const row = await getRow(orgId);
    const id = subIdOf(row);
    if (!id || !verifyCheckout({ paymentId, subscriptionId: id, signature }, keySecret)) throw userError("We couldn't confirm that payment. If you were charged, contact support and we'll fix it.");
    await refresh(orgId, row);
    return view(orgId);
  }

  // Paid plans run to the end of the period. One with a failed payment has nothing left to run, so it stops now.
  async function cancel(orgId) {
    let row = await getRow(orgId);
    if (!subIdOf(row)) throw userError('There is no plan to cancel.');
    row = await refresh(orgId, row);
    if (![...RUNNING, 'halted'].includes(row.status)) throw userError('There is no plan to cancel.');
    if (row.cancel_at_period_end) return view(orgId);
    const atPeriodEnd = row.status === 'active';
    const sub = await rz.cancelSubscription(row.subscription_id, atPeriodEnd);
    row = await apply(orgId, row, sub);
    if (atPeriodEnd) await save(orgId, { cancel_at_period_end: true });
    return view(orgId);
  }

  // Returns false if the signature is wrong. Throws if we couldn't process it, so Razorpay sends it again.
  async function handleWebhook(rawBody, signature) {
    if (!configured || !verifyWebhook(rawBody, signature, webhookSecret)) return false;
    const event = JSON.parse(rawBody.toString('utf8'));
    const entity = event.payload && event.payload.subscription && event.payload.subscription.entity;
    if (!entity || !entity.id) {
      // A one-time payment. Orders we don't know belong to something else on the same Razorpay account.
      const { order, payment } = event.payload || {};
      const orderId = (order && order.entity && order.entity.id) || (payment && payment.entity && payment.entity.order_id);
      if (!orderId) return true;
      const { data: mine, error: e } = await db.from('billing_orders').select('*').eq('id', orderId).maybeSingle();
      if (e) throw new Error(e.message);
      if (mine && mine.test_mode === testMode && mine.status === 'created') await settleOrder(mine, payment && payment.entity && payment.entity.id);
      return true;
    }

    const { data: known, error } = await db.from('org_billing').select('*').eq('subscription_id', entity.id).maybeSingle();
    if (error) throw new Error(error.message);
    if (known) {
      if (known.test_mode === testMode) await refresh(known.org_id, known);
      return true;
    }

    // Not a company's current subscription. If one we replaced got paid anyway, use it rather than lose the payment.
    const sub = await rz.getSubscription(entity.id);
    const orgId = sub.notes && sub.notes.org_id;
    if (!orgId || sub.status !== 'active') return true;
    const row = await getRow(orgId);
    if (!row) return true;
    if (subIdOf(row) && RUNNING.includes(row.status)) {
      log.error(`[exo-mail] company ${orgId} has paid for a second subscription (${sub.id}); cancel and refund one in Razorpay`);
      return true;
    }
    await apply(orgId, row, sub);
    return true;
  }

  // The plan picked on the pricing page. Never blocks sign-up.
  async function rememberChoice(orgId, plan) {
    if (!isPlan(plan)) return;
    await save(orgId, { chosen_plan: plan }).catch(err => log.error(`[exo-mail] could not save the chosen plan: ${err.message}`));
  }

  // For the menu and the setup checklist.
  async function summary(orgId) {
    if (!configured || isHouse(orgId)) return { billing_enabled: false, billing_required: false, plan_active: true };
    const paid = await getRow(orgId).then(isPaid).catch(() => false);
    return { billing_enabled: true, billing_required: enforced, plan_active: paid };
  }

  return { configured, enforced, testMode, oneTime, view, startOrder, confirmOrder, startCheckout, confirmCheckout, cancel, handleWebhook, endingSoon, sendError, domainLimit, rememberChoice, summary };
}

module.exports = { createBilling };
