const test = require('node:test');
const assert = require('node:assert/strict');
const { throttleOf, nextGap, campaignSettings } = require('../lib/throttle');

test('defaults: 50 a day, 2 a minute, 20–60 s gaps', () => {
  const t = throttleOf({}, 14);
  assert.deepEqual([t.daily, t.perMinute, t.minGapMs, t.maxGapMs, t.floorMs], [50, 2, 20_000, 60_000, 30_000]);
  assert.equal(nextGap(t, () => 0), 30_000);
  assert.equal(nextGap(t, () => 1), 60_000);
});

test('the server-wide send rate is a floor no campaign can go under', () => {
  const t = throttleOf({ per_minute_limit: 600, min_gap_seconds: 0, max_gap_seconds: 0 }, 1);
  assert.equal(nextGap(t, () => 0), 1000);
});

test('campaignSettings validates and normalises the sending-safety fields', () => {
  assert.deepEqual(campaignSettings({ daily_limit: '75', utm_enabled: false, slug: 'Wave 1!', recipient_reason: '  You run   a store. ' }).fields,
    { daily_limit: 75, utm_enabled: false, slug: 'wave-1', recipient_reason: 'You run a store.' });
  assert.match(campaignSettings({ daily_limit: 0 }).error, /daily limit/);
  assert.match(campaignSettings({ per_minute_limit: 2.5 }).error, /per minute limit/);
  assert.match(campaignSettings({ min_gap_seconds: 30, max_gap_seconds: 10 }).error, /maximum gap/);
  assert.deepEqual(campaignSettings({ recipient_reason: '' }).fields, { recipient_reason: null });
});
