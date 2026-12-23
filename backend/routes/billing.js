// The Billing page: see the plan, pay for one, cancel it. Payment itself happens in Razorpay's own window.
const express = require('express');
const router = express.Router();
const billing = require('../billing');
const { requireAdmin } = require('../adminMiddleware');

// 401 means Razorpay refused our keys.
const orderStatus = err => (err.name === 'RazorpayError' && err.status === 401 ? 401 : 500);

const handle = (fn, failStatus = () => 502) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.userFacing) return res.status(400).json({ error: err.message });
    console.error('[exo-mail] billing failed:', err.message);
    res.status(failStatus(err)).json({ error: "Couldn't reach the payment service. Try again shortly." });
  }
};

router.get('/', handle(req => billing.view(req.orgId)));
router.post('/checkout', requireAdmin, handle(req => billing.startCheckout(req.orgId, { plan: req.body.plan, currency: req.body.currency })));
router.post('/confirm', requireAdmin, handle(req => billing.confirmCheckout(req.orgId, { paymentId: req.body.razorpay_payment_id, signature: req.body.razorpay_signature })));
// One month at a time (Razorpay Orders). The price comes from lib/plans.js, never from the browser.
router.post('/create-order', requireAdmin, handle(req => billing.startOrder(req.orgId, { plan: req.body.plan, currency: req.body.currency }), orderStatus));
router.post('/verify-payment', requireAdmin, handle(req => billing.confirmOrder(req.orgId, { orderId: req.body.razorpay_order_id, paymentId: req.body.razorpay_payment_id, signature: req.body.razorpay_signature }), orderStatus));
router.post('/cancel', requireAdmin, handle(req => billing.cancel(req.orgId)));

module.exports = router;
