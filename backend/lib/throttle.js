// Per-campaign sending limits: a daily cap, a per-minute cap and a random gap between sends.
const { slugify } = require('./render');

const DEFAULTS = { daily_limit: 50, per_minute_limit: 2, min_gap_seconds: 20, max_gap_seconds: 60 };
const LIMITS = {
  daily_limit: [1, 50000],
  per_minute_limit: [1, 600],
  min_gap_seconds: [0, 3600],
  max_gap_seconds: [0, 3600],
};

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// globalRate: SEND_RATE_PER_SEC (or the SES account's max send rate), which no campaign may exceed.
function throttleOf(campaign, globalRate = 1) {
  const daily = Math.max(1, Math.floor(num(campaign.daily_limit, DEFAULTS.daily_limit)));
  const perMinute = Math.max(1, num(campaign.per_minute_limit, DEFAULTS.per_minute_limit));
  const minGap = Math.max(0, num(campaign.min_gap_seconds, DEFAULTS.min_gap_seconds));
  const maxGap = Math.max(minGap, num(campaign.max_gap_seconds, DEFAULTS.max_gap_seconds));
  return {
    daily,
    perMinute,
    minGapMs: minGap * 1000,
    maxGapMs: maxGap * 1000,
    floorMs: Math.max(60_000 / perMinute, 1000 / globalRate),
  };
}

// Milliseconds to wait after a send: random between the min and max gap, never under the per-minute / global floor.
function nextGap(t, random = Math.random) {
  return Math.round(Math.max(t.floorMs, t.minGapMs + random() * (t.maxGapMs - t.minGapMs)));
}

function averageGapMs(t) {
  return Math.max(t.floorMs, (t.minGapMs + t.maxGapMs) / 2);
}

// Validates the sending-safety fields of a campaign create / update body. Only fields present are returned.
function campaignSettings(body = {}) {
  const fields = {};
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (body[k] === undefined || body[k] === '') continue;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) return { error: `${k.replace(/_/g, ' ')} must be a whole number from ${lo} to ${hi}` };
    fields[k] = n;
  }
  const min = fields.min_gap_seconds, max = fields.max_gap_seconds;
  if (min !== undefined && max !== undefined && max < min) return { error: 'The maximum gap must be at least the minimum gap' };
  if (body.utm_enabled !== undefined) fields.utm_enabled = body.utm_enabled === true || body.utm_enabled === 'true';
  if (body.slug !== undefined) {
    const raw = String(body.slug || '').trim();
    fields.slug = raw ? slugify(raw) : null;
  }
  if (body.recipient_reason !== undefined) {
    const reason = String(body.recipient_reason || '').replace(/\s+/g, ' ').trim();
    if (reason.length > 500) return { error: 'Keep the "why you are receiving this" line under 500 characters' };
    fields.recipient_reason = reason || null;
  }
  return { fields };
}

module.exports = { DEFAULTS, throttleOf, nextGap, averageGapMs, campaignSettings };
