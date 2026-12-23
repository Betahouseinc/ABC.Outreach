// Live sending limits of one Amazon SES account. Needs ses:GetAccount.
const TIMEOUT_MS = 5000;

async function readLimits(client) {
  const { GetAccountCommand } = require('@aws-sdk/client-sesv2');
  const a = await client.send(new GetAccountCommand({}), { abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
  const q = a.SendQuota || {};
  const out = {
    sandbox: a.ProductionAccessEnabled === false,
    sendingPaused: a.SendingEnabled === false || a.EnforcementStatus === 'SHUTDOWN',
    underReview: a.EnforcementStatus === 'PROBATION',
  };
  if (q.MaxSendRate > 0) out.maxSendRate = q.MaxSendRate;
  // SES reports -1 for an account with no daily limit.
  if (q.Max24HourSend >= 0) {
    out.dailyLimit = q.Max24HourSend;
    out.remaining = Math.max(0, Math.floor(q.Max24HourSend - (q.SentLast24Hours || 0)));
  }
  return out;
}

module.exports = { readLimits };
