// The Billing page: see the plan, pay for one, cancel it. Payment itself happens in Razorpay's own window.
const express = require('express');
const router = express.Router();
const billing = require('../billing');
const { requireAdmin } = require('../adminMiddleware');

const handle = fn => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.userFacing) return res.status(400).json({ error: err.message });
    console.error('[exo-mail] billing failed:', err.message);
    res.status(502).json({ error: "Couldn't reach the payment service. Try again shortly." });
  }
};

router.get('/', handle(req => billing.view(req.orgId)));
router.post('/checkout', requireAdmin, handle(req => billing.startCheckout(req.orgId, { plan: req.body.plan, currency: req.body.currency })));
router.post('/confirm', requireAdmin, handle(req => billing.confirmCheckout(req.orgId, { paymentId: req.body.razorpay_payment_id, signature: req.body.razorpay_signature })));
router.post('/cancel', requireAdmin, handle(req => billing.cancel(req.orgId)));

module.exports = router;
