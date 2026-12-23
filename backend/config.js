// Central runtime config. Every env var the backend reads lives here.
const crypto = require('crypto');
const { parsePlanIds, parseCurrencies } = require('./lib/plans');

const DRY_RUN = process.env.EMAIL_DRY_RUN !== 'false'; // safe by default

let appSecret = process.env.APP_SECRET;
if (!appSecret) {
  // Unsubscribe and click links are signed with APP_SECRET, so it must never change once mail has gone out.
  // Without it we use a throwaway secret, which is only acceptable while nothing real is sent.
  appSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[exo-mail] APP_SECRET is not set; using a temporary secret. Real sends are blocked until it is set.');
}

const rate = Number(process.env.SEND_RATE_PER_SEC);

module.exports = {
  port: process.env.PORT || 3001,
  baseUrl: (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, ''),
  frontendUrls: (process.env.FRONTEND_URL || 'http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean),
  dryRun: DRY_RUN,
  provider: 'ses', // the only one; shown in Settings and /health
  awsRegion: process.env.AWS_REGION || 'ap-southeast-2',
  sesConfigurationSet: process.env.SES_CONFIGURATION_SET || '',
  snsTopicArn: process.env.SNS_TOPIC_ARN || '',
  sendRatePerSec: Number.isFinite(rate) && rate > 0 ? rate : 1,
  appSecret,
  appSecretIsSet: !!process.env.APP_SECRET,
  defaultBusinessAddress: process.env.DEFAULT_BUSINESS_ADDRESS || '',
  // Companies allowed to send through this server's own SES account (ours). Empty = none:
  // every company must then connect its own SES account.
  houseOrgIds: (process.env.HOUSE_ORG_IDS || '').split(',').map(s => s.trim()).filter(Boolean),
  // Sender for self-service sign-up confirmations; sign-up is off until it's set.
  signupFromEmail: process.env.SIGNUP_FROM_EMAIL || '',
  // Public S3 URL of deploy/exomail-ses-setup.yaml, for the one-click "Launch stack" link.
  cfnTemplateUrl: process.env.CFN_TEMPLATE_URL || '',
  // Billing. The Billing page appears once the keys are set along with plans (monthly subscriptions) or one-time
  // currencies (customers pay for one month at a time). Companies need a paid plan to send only when
  // BILLING_REQUIRED is exactly "true".
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
    planIds: parsePlanIds(process.env.RAZORPAY_PLANS),
    oneTime: parseCurrencies(process.env.RAZORPAY_ONE_TIME),
  },
  billingRequired: process.env.BILLING_REQUIRED === 'true',
};
