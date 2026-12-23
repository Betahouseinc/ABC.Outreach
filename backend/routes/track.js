const express = require('express');
const router = express.Router();
const db = require('../db');
const config = require('../config');
const { verifyClick } = require('../lib/tokens');

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const OPEN = { flag: 'opened', at: 'open_at', total: 'open_count' };
const CLICK = { flag: 'clicked', at: 'click_at', total: 'click_count' };

// Marks the recipient's first open / click, then sets the campaign total from the recipient rows. Adding 1 to the
// old total would lose counts when two people open at once. After writing, count again: whoever writes last has then
// seen everyone, so the total ends up right.
async function record(campaignId, recipientId, { flag, at, total }) {
  const { data: first, error } = await db.from('recipients').update({ [flag]: true, [at]: new Date().toISOString() })
    .eq('id', recipientId).eq('campaign_id', campaignId).not(flag, 'is', true).select('id');
  if (error) throw new Error(error.message);
  if (!first || !first.length) return; // unknown recipient, or already counted
  let written = null;
  for (let i = 0; i < 5; i++) {
    const { count, error: e2 } = await db.from('recipients').select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaignId).eq(flag, true);
    if (e2) throw new Error(e2.message);
    if (count === written) return;
    const { error: e3 } = await db.from('campaigns').update({ [total]: count }).eq('id', campaignId);
    if (e3) throw new Error(e3.message);
    written = count;
  }
}

// Tracking must never break the email or the link, so failures are only logged.
const track = (req, kind) => record(req.params.campaignId, req.params.recipientId, kind)
  .catch(err => console.error(`[exo-mail] could not record ${kind.flag}: ${err.message}`));

router.get('/open/:campaignId/:recipientId', async (req, res) => {
  await track(req, OPEN);
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
  res.send(PIXEL);
});

router.get('/click/:campaignId/:recipientId', async (req, res) => {
  const { campaignId, recipientId } = req.params;
  const { url, sig } = req.query;
  // Only redirect to links we signed when the email was rendered (no open redirect).
  if (!verifyClick(config.appSecret, campaignId, recipientId, url, sig)) return res.status(400).send('Invalid link');
  await track(req, CLICK);
  res.redirect(url); // also when the campaign has since been deleted: the link in the email still works
});

module.exports = router;
