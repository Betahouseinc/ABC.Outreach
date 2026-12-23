// Emails a company's admins before a month paid for one at a time ends: once in the last 7 days, once in the last day.
// Subscriptions renew by themselves, so they get none. Runs inside the single backend process, like the scheduler.
const { PLANS } = require('./plans');
const { escapeHtml } = require('./render');

const DAY_MS = 86_400_000;
const SUPPORT = 'info@exommerce.online';
// One-time payments are taken in rupees, so dates are shown in Indian time.
const dateOf = iso => new Date(iso).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

function reminderEmail({ company, plan, paidUntil, lastDay, link, foundingEnded = false }) {
  const date = dateOf(paidUntil);
  const planName = PLANS[plan] ? PLANS[plan].name : 'eXoMail';
  const next = foundingEnded
    ? "This is your last month at the founding price. To keep sending, choose another plan. It starts when this month ends, so you don't lose any days by paying now"
    : "To keep sending, pay for another month. It starts when this one ends, so you don't lose any days by paying now";
  const button = foundingEnded ? 'Choose a plan' : 'Pay for another month';
  return {
    subject: lastDay ? 'Your eXoMail plan ends in less than a day' : `Your eXoMail plan ends on ${date}`,
    html: `<p>Hi,</p><p>The ${escapeHtml(planName)} plan for <strong>${escapeHtml(company)}</strong> is paid until <strong>${date}</strong>. It doesn't renew by itself.</p>
<p>${next}.</p>
<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#087A32;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">${button}</a></p>
<p>If you don't, sending stops when the plan ends and unfinished campaigns pause. Nothing is deleted.</p>
<p style="color:#666;font-size:13px">You're getting this because you're an admin of ${escapeHtml(company)} on eXoMail. Questions? Email <a href="mailto:${SUPPORT}">${SUPPORT}</a>.</p>`,
    text: `The ${planName} plan for ${company} is paid until ${date}. It doesn't renew by itself.\n\n${next}:\n${link}\n\nIf you don't, sending stops when the plan ends and unfinished campaigns pause. Nothing is deleted.\n\nYou're getting this because you're an admin of ${company} on eXoMail. Questions? Email ${SUPPORT}.`,
  };
}

function createReminders({ db, billing, mailer, config, intervalMs = 60 * 60_000, log = console, now = () => Date.now() }) {
  let timer = null;
  let running = false;

  async function adminEmails(orgId) {
    const { data, error } = await db.from('profiles').select('id').eq('org_id', orgId).eq('role', 'admin');
    if (error) throw new Error(error.message);
    const emails = [];
    for (const p of data) {
      const u = await db.auth.admin.getUserById(p.id);
      if (u.error) log.error(`[exo-mail] could not read admin ${p.id}: ${u.error.message}`);
      else if (u.data.user && u.data.user.email) emails.push(u.data.user.email);
    }
    return emails;
  }

  async function remind(order) {
    const lastDay = Date.parse(order.period_end) - now() <= DAY_MS;
    const column = lastDay ? 'reminded_last_at' : 'reminded_week_at';
    if (order[column]) return false;

    const org = await db.from('organizations').select('name').eq('id', order.org_id).single();
    if (org.error) throw new Error(org.error.message);
    const emails = await adminEmails(order.org_id);
    if (!emails.length) throw new Error('no admin to write to');

    // Recorded before sending, so nothing can send it twice. Undone below if no email went out.
    const claim = await db.from('billing_orders').update({ [column]: new Date(now()).toISOString() }).eq('id', order.id).is(column, null).select('id');
    if (claim.error) throw new Error(claim.error.message);
    if (!claim.data.length) return false;

    const message = reminderEmail({ company: org.data.name, plan: order.plan, paidUntil: order.period_end, lastDay, foundingEnded: order.founding_ended, link: `${config.frontendUrls[0]}/billing` });
    let sent = 0;
    for (const to of emails) {
      try {
        await mailer.send({ fromName: 'eXoMail', fromEmail: config.signupFromEmail, to, ...message });
        sent++;
      } catch (err) {
        log.error(`[exo-mail] plan reminder for company ${order.org_id} failed: ${err.message}`);
      }
    }
    if (!sent) {
      const undo = await db.from('billing_orders').update({ [column]: null }).eq('id', order.id);
      if (undo.error) log.error(`[exo-mail] could not reset the plan reminder for ${order.id}: ${undo.error.message}`);
    }
    return sent > 0;
  }

  // Returns how many reminders went out. One company's problem doesn't stop the others.
  async function run() {
    if (config.dryRun || !config.signupFromEmail || running) return 0;
    running = true;
    let count = 0;
    try {
      for (const order of await billing.endingSoon()) {
        try {
          if (await remind(order)) count++;
        } catch (err) {
          log.error(`[exo-mail] could not remind company ${order.org_id}: ${err.message}`);
        }
      }
    } finally {
      running = false;
    }
    return count;
  }

  function start() {
    const go = () => run().catch(err => log.error('[exo-mail] plan reminders failed:', err.message));
    go();
    timer = setInterval(go, intervalMs);
  }

  function stop() { clearInterval(timer); }

  return { start, stop, run };
}

module.exports = { createReminders, reminderEmail };
