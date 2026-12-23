import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { useConfirm } from '../ui';

const CHECKOUT_JS = 'https://checkout.razorpay.com/v1/checkout.js';
const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const money = (minor, currency) => new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency, minimumFractionDigits: 0 }).format(minor / 100);
const date = iso => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const INCLUDES = {
  founding: ['Price locked for 12 payments'],
  starter: ['Reusable HTML templates', 'Open, click and bounce tracking'],
  agency: ['Team access', 'Priority support'],
};

// Razorpay's payment window, loaded only when someone pays. Card and bank details go straight to Razorpay.
function loadCheckout() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = CHECKOUT_JS;
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error("Couldn't load the payment window. Check your connection, or turn off any ad blocker for this page.")); };
    document.head.appendChild(s);
  });
}

async function call(path, opts) {
  const r = await api(`/api/billing${path}`, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong. Try again.');
  return d;
}

function currencyFor(b) {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const guess = b.currency || (['Asia/Kolkata', 'Asia/Calcutta'].includes(local) ? 'INR' : 'USD');
  return b.currencies.includes(guess) ? guess : b.currencies[0];
}

function CurrentPlan({ b, isAdmin, busy, onCancel }) {
  const nameOf = key => b.plans.find(p => p.key === key)?.name || (key === 'founding' ? 'Founding Launch' : key);
  const next = b.status === 'authenticated' && b.chosen_plan !== b.plan ? b.chosen_plan : null;
  let badge = ['badge-draft', 'No plan'], text = 'Set everything up for free. You need a plan before you send your first campaign.';
  if (b.comped) { badge = ['badge-sent', 'Active']; text = "Your company doesn't need to pay for a plan."; }
  else if (b.status === 'pending') { badge = ['badge-failed', 'Payment failed']; text = 'Your last payment failed. Razorpay is trying again and has emailed you a link to update your card. Sending stops if it keeps failing.'; }
  else if (b.status === 'halted') { badge = ['badge-failed', 'Payment failed']; text = "We couldn't take your payment, so sending is off. Nothing has been deleted. Choose a plan below to restart."; }
  else if (b.status === 'paused') { badge = ['badge-waiting', 'Paused']; text = 'Payments for this plan are paused. Resume them in your UPI app, or contact support.'; }
  else if (next) { badge = ['badge-sent', 'Active']; text = `Paid until ${date(b.paid_until)}. ${nameOf(next)} starts after that.`; }
  else if (b.paid && b.cancel_at_period_end) { badge = ['badge-waiting', 'Ending']; text = `Cancelled. You can keep sending until ${date(b.paid_until)}.`; }
  else if (b.paid && b.status === 'active') { badge = ['badge-sent', 'Active']; text = `Next payment on ${date(b.paid_until)}.`; }
  else if (b.paid && b.one_time) { badge = ['badge-sent', 'Active']; text = `Paid until ${date(b.paid_until)}. It doesn't renew by itself: ${b.can_pay ? 'pay for the next month below.' : 'you can pay for the next month here in the last 7 days.'}`; }
  else if (b.one_time && b.paid_until) { badge = ['badge-failed', 'Ended']; text = `Your paid month ended on ${date(b.paid_until)}. Nothing has been deleted. Pay for another month below.`; }
  else if (b.paid) { badge = ['badge-waiting', 'Ending']; text = `Your plan ends on ${date(b.paid_until)}. Choose the next one below; its first payment is taken when this one ends.`; }
  const canCancel = isAdmin && b.running && !b.cancel_at_period_end && !b.comped;

  return (
    <div className="card" style={{ marginBottom: 20 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3>{b.plan ? nameOf(b.plan) : 'Your plan'}</h3>
        <span className={`badge ${badge[0]}`}>{badge[1]}</span>
        {canCancel && <button className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} onClick={onCancel} disabled={!!busy}>{busy === 'cancel' ? 'Cancelling…' : 'Cancel plan'}</button>}
      </div>
      <p className="card-sub">{text}</p>
      {b.running && !b.cancel_at_period_end && <p className="card-sub">To change plans, email <a href="mailto:info@exommerce.online">info@exommerce.online</a>.</p>}
    </div>
  );
}

export default function Billing({ settings, onChange }) {
  const { session } = useAuth();
  const [params] = useSearchParams();
  const [dialog, confirm] = useConfirm();
  const [b, setB] = useState(null);
  const [currency, setCurrency] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const isAdmin = !!settings?.is_admin;

  const show = d => { setB(d); if (d.enabled) setCurrency(c => c || currencyFor(d)); return d; };
  useEffect(() => { call('').then(show).catch(e => setError(e.message)); }, []);

  // Razorpay can take a few seconds to mark a new plan active.
  const waitUntilActive = async (d) => {
    const active = () => (b.one_time ? d.paid && d.paid_until !== b.paid_until : d.running);
    for (let i = 0; i < 10 && !active(); i++) {
      await new Promise(r => setTimeout(r, 2000));
      d = await call('');
    }
    show(d);
    setError('');
    setMsg(active() ? 'Payment received. Your plan is active.' : 'Payment received. Your plan will show as active here in a few minutes.');
    onChange?.();
  };

  const pay = async (plan) => {
    setError(''); setMsg(''); setBusy(plan.key);
    try {
      const [co] = await Promise.all([call(b.one_time ? '/create-order' : '/checkout', post({ plan: plan.key, currency })), loadCheckout()]);
      const rzp = new window.Razorpay({
        key: co.key_id,
        ...(b.one_time ? { order_id: co.order_id, amount: co.amount, currency: co.currency } : { subscription_id: co.subscription_id }),
        name: 'eXoMail',
        description: b.one_time ? `${plan.name}, one month` : `${plan.name}, ${money(plan.price[currency], currency)} a month`,
        prefill: { email: session?.user?.email || '' },
        theme: { color: '#087A32' },
        handler: r => {
          setBusy('confirm');
          call(b.one_time ? '/verify-payment' : '/confirm', post({ razorpay_order_id: r.razorpay_order_id, razorpay_payment_id: r.razorpay_payment_id, razorpay_signature: r.razorpay_signature }))
            .then(waitUntilActive).catch(e => setError(e.message)).finally(() => setBusy(''));
        },
        modal: { ondismiss: () => setBusy('') },
      });
      // Razorpay's window stays open so the customer can try again; this is what they see if they close it.
      rzp.on('payment.failed', r => setError(r.error?.description || "The payment didn't go through. Try again or use another card."));
      rzp.open();
    } catch (e) {
      setError(e.message); setBusy('');
    }
  };

  const cancel = async () => {
    const running = b.status === 'active';
    const ok = await confirm({
      title: 'Cancel your plan?',
      body: running ? `You won't be charged again, and you can keep sending until ${date(b.paid_until)}. Your campaigns and lists stay.` : "You won't be charged again. Your campaigns and lists stay.",
      confirmLabel: 'Cancel plan', danger: true,
    });
    if (!ok) return;
    setError(''); setMsg(''); setBusy('cancel');
    try { show(await call('/cancel', post())); setMsg('Your plan is cancelled.'); onChange?.(); } catch (e) { setError(e.message); }
    setBusy('');
  };

  if (!b) return error ? <div className="alert alert-danger" role="alert">{error}</div> : <p style={{ color: 'var(--text2)', padding: 20 }}>Loading…</p>;

  const picked = params.get('plan') || b.chosen_plan;
  const canChoose = b.enabled && !b.running && !b.comped && b.can_pay;

  return (
    <div style={{ maxWidth: 980 }}>
      {dialog}
      <div className="page-header">
        <div>
          <h2>Billing</h2>
          <p>Your eXoMail plan. Amazon bills you separately for the emails you send.</p>
        </div>
      </div>
      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {msg && <div className="alert alert-success" role="status">{msg}</div>}
      {busy === 'confirm' && <div className="alert alert-info" role="status">Checking your payment…</div>}

      {!b.enabled ? (
        <div className="card"><h3>Nothing to pay</h3><p className="card-sub">{b.house ? "This company doesn't need a plan." : "Paid plans aren't open yet. You can keep using eXoMail."}</p></div>
      ) : (
        <>
          {b.test_mode && <div className="alert alert-info">Test mode: payments here are practice only and no money moves.</div>}
          <CurrentPlan b={b} isAdmin={isAdmin} busy={busy} onCancel={cancel} />
          {canChoose && (
            <section aria-label="Plans">
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
                <h3 style={{ fontSize: 17 }}>Choose a plan</h3>
                {b.currencies.length > 1 && (
                  <div role="group" aria-label="Currency" style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                    {b.currencies.map(c => (
                      <button key={c} className={`btn btn-sm ${c === currency ? 'btn-primary' : 'btn-secondary'}`} aria-pressed={c === currency} onClick={() => setCurrency(c)}>{c === 'INR' ? '₹ INR' : '$ USD'}</button>
                    ))}
                  </div>
                )}
              </div>
              {!isAdmin && <div className="alert alert-info">Only admins can choose or pay for a plan.</div>}
              <div className="plan-grid">
                {b.plans.filter(p => p.price[currency]).map(p => (
                  <div key={p.key} className={`card plan-card${p.key === picked ? ' picked' : ''}`}>
                    <h3>{p.name}</h3>
                    {p.key === picked && <span className="badge plan-pick">Your choice</span>}
                    <p className="plan-price">{money(p.price[currency], currency)} <small>{b.one_time ? 'for one month' : '/ month'}</small></p>
                    <ul>
                      <li>{p.domains === 1 ? '1 sending domain' : `Up to ${p.domains} sending domains`}</li>
                      {INCLUDES[p.key]?.map(x => <li key={x}>{x}</li>)}
                    </ul>
                    {isAdmin && (
                      <button className={`btn ${p.key === picked ? 'btn-primary' : 'btn-secondary'}`} onClick={() => pay(p)} disabled={!!busy}>
                        {busy === p.key ? 'Opening…' : `Pay ${money(p.price[currency], currency)}`}
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <p style={{ fontSize: 13, color: 'var(--text2)', marginTop: 14 }}>
                {b.one_time
                  ? 'Each payment covers one month and nothing renews by itself. The founding price is for up to 12 payments. '
                  : 'Renews every month until you cancel, and you can cancel here at any time. The founding price ends after 12 payments and never moves you to a higher price by itself. '}
                Payments are handled by Razorpay; eXoMail never sees your card details.
              </p>
            </section>
          )}
        </>
      )}
    </div>
  );
}
