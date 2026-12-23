// Minimal Razorpay client: the few Subscriptions calls we use, plus the two signature checks.
// https://razorpay.com/docs/api/payments/subscriptions/
const crypto = require('crypto');

const API = 'https://api.razorpay.com/v1';

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// rawBody must be the exact bytes Razorpay sent: re-serialised JSON gives a different signature.
function verifyWebhook(rawBody, signature, secret) {
  return !!secret && !!signature && safeEqual(signature, hmacHex(secret, rawBody));
}

// subscriptionId must come from our database, not from the browser.
function verifyCheckout({ paymentId, subscriptionId, signature }, keySecret) {
  return !!paymentId && !!subscriptionId && !!signature && safeEqual(signature, hmacHex(keySecret, `${paymentId}|${subscriptionId}`));
}

function createRazorpay({ keyId, keySecret, fetchFn = fetch }) {
  const auth = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  async function call(method, path, body) {
    const res = await fetchFn(`${API}${path}`, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const why = (data.error && data.error.description) || 'no details';
      throw Object.assign(new Error(`Razorpay ${method} ${path.split('?')[0]} failed (${res.status}): ${why}`), { name: 'RazorpayError', status: res.status });
    }
    return data;
  }

  const sub = id => `/subscriptions/${encodeURIComponent(id)}`;
  return {
    createSubscription: body => call('POST', '/subscriptions', body),
    getSubscription: id => call('GET', sub(id)),
    cancelSubscription: (id, atPeriodEnd) => call('POST', `${sub(id)}/cancel`, { cancel_at_cycle_end: !!atPeriodEnd }),
    listPlans: () => call('GET', '/plans?count=100'),
    createPlan: body => call('POST', '/plans', body),
  };
}

module.exports = { createRazorpay, verifyWebhook, verifyCheckout, hmacHex };
