require('dotenv').config();
const express = require('express');
const cors = require('cors');
const config = require('./config');
const requireAuth = require('./authMiddleware');
const orgMiddleware = require('./orgMiddleware');
const { securityHeaders, rateLimit } = require('./lib/security');
const { apiErrors } = require('./lib/apiErrors');

const app = express();
// Behind Caddy on the same server: trust only its X-Forwarded-For, so clients can't spoof their IP.
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use(securityHeaders);

// PUBLIC — hit by recipients' mail clients and by Amazon SNS, so no auth and no CORS.
app.use('/track', rateLimit({ windowMs: 60_000, max: 300 }), require('./routes/track'));
// One-click unsubscribes (RFC 8058) arrive from Gmail's / Yahoo's shared servers, so the per-IP limit must be generous.
// Tokens are HMAC-signed, so a high limit doesn't help anyone guess them.
app.use('/u', rateLimit({ windowMs: 60_000, max: 600 }), require('./routes/unsubscribe'));
app.use('/webhooks', rateLimit({ windowMs: 60_000, max: 600 }), require('./routes/webhooks'));
app.get('/health', (req, res) => res.json({ ok: true, provider: config.provider, dryRun: config.dryRun }));
// Also checks the database. The server's daily cron calls it, which stops the free Supabase project pausing.
app.get('/health/db', rateLimit({ windowMs: 60_000, max: 30 }), async (req, res) => {
  const { error } = await require('./db').from('organizations').select('id', { head: true, count: 'exact' }).limit(1);
  if (error) return res.status(503).json({ ok: false, db: 'unreachable' });
  res.json({ ok: true, db: 'ok' });
});

// PROTECTED — browser API: CORS locked to FRONTEND_URL, and a valid Supabase session required.
const api = express.Router();
api.use(rateLimit({ windowMs: 60_000, max: 300 }));
api.use(cors({
  // Unknown origins get no CORS headers (the browser blocks them) rather than a 500.
  origin: (origin, cb) => cb(null, !origin || config.frontendUrls.includes(origin))
}));
api.use(express.json({ limit: '10mb' }));
api.use('/signup', rateLimit({ windowMs: 10 * 60_000, max: 10 }), require('./routes/signup')); // public
api.use('/templates', requireAuth, orgMiddleware, require('./routes/templates'));
api.use('/campaigns', requireAuth, orgMiddleware, require('./routes/campaigns'));
const sendRoutes = require('./routes/send');
api.use('/campaigns', requireAuth, orgMiddleware, sendRoutes);
api.use('/campaigns', requireAuth, orgMiddleware, require('./routes/sequence'));
api.use('/settings', requireAuth, orgMiddleware, require('./routes/settings'));
api.use('/billing', requireAuth, orgMiddleware, require('./routes/billing'));
api.use('/admin', requireAuth, orgMiddleware, require('./routes/admin'));
api.use(apiErrors);
app.use('/api', api);

if (require.main === module) {
  if (!config.houseOrgIds.length) {
    console.warn('[exo-mail] HOUSE_ORG_IDS is empty: no company can send through this server\'s own SES account.');
  }
  const billing = require('./billing');
  if (config.billingRequired && !billing.configured) console.warn('[exo-mail] BILLING_REQUIRED is on but the Razorpay keys, or both RAZORPAY_PLANS and RAZORPAY_ONE_TIME, are missing, so nobody is being asked to pay.');
  if (billing.configured && !config.razorpay.webhookSecret) console.warn('[exo-mail] RAZORPAY_WEBHOOK_SECRET is not set: renewals and failed payments will be noticed late.');
  if (billing.enforced && billing.testMode) console.warn('[exo-mail] billing uses Razorpay TEST keys: plans can be started without real money.');
  // HOST=127.0.0.1 on the server so only Caddy can reach the app port.
  app.listen(config.port, process.env.HOST || undefined, () => console.log(`exo-mail backend running on http://localhost:${config.port} (provider: ${config.provider}, dry run: ${config.dryRun})`));
  // Pauses campaigns a restart left on "sending", then continues campaigns waiting on their daily limit,
  // soft-bounce retries or approved follow-ups.
  require('./lib/scheduler').createScheduler({ store: require('./lib/store'), sender: sendRoutes.sender, config }).start();
  // Emails admins before a month they paid for ends (only when plans are required and paid one month at a time).
  require('./lib/reminders').createReminders({ db: require('./db'), billing, mailer: require('./lib/mailer'), config }).start();
}

module.exports = app;
