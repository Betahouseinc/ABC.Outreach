// Continues "waiting" campaigns when their next_send_at comes (daily limit reset, soft-bounce retry, approved
// follow-up due). It never starts a campaign on its own: a campaign only reaches "waiting" after a person clicked
// Send / Resume or approved a step, and a person can Pause or Cancel it at any time.
// Runs inside the single backend process (see SETUP.md: one instance only).

const RESTART_MESSAGE = 'The server restarted while this campaign was sending. Click Resume sending to carry on; recipients already sent won\'t get a second copy.';

function createScheduler({ store, sender, config, intervalMs = 60_000, log = console, now = () => new Date() }) {
  let timer = null;
  let ticking = false;

  async function recover() {
    const rows = await store.recoverInterrupted(RESTART_MESSAGE);
    if (rows.length) log.error(`[exo-mail] paused ${rows.length} campaign(s) interrupted by a restart`);
    return rows;
  }

  async function tick() {
    if (config.dryRun || ticking) return [];
    ticking = true;
    const started = [];
    try {
      for (const c of await store.campaignsDue(now().toISOString())) {
        try {
          const out = await sender.continueCampaign(c.org_id, c);
          if (out.done) {
            started.push(c.id);
            out.done.catch(err => log.error(`[exo-mail] send loop crashed for ${c.id}:`, err));
          }
        } catch (err) {
          log.error(`[exo-mail] could not continue campaign ${c.id}:`, err.message);
        }
      }
    } finally {
      ticking = false;
    }
    return started;
  }

  function start() {
    recover().catch(err => log.error('[exo-mail] restart recovery failed:', err.message))
      .then(() => tick()).catch(err => log.error('[exo-mail] scheduler tick failed:', err.message));
    timer = setInterval(() => tick().catch(err => log.error('[exo-mail] scheduler tick failed:', err.message)), intervalMs);
  }

  function stop() { clearInterval(timer); }

  return { start, stop, tick, recover };
}

module.exports = { createScheduler, RESTART_MESSAGE };
