// Applies one SES event (delivered via SNS) to recipients, events and the suppression list.
// https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html

// Soft (transient) bounces: retried after these delays, then suppressed on the next soft bounce.
const SOFT_BOUNCE_RETRY_HOURS = [6, 24];
const MAX_SOFT_BOUNCE_RETRIES = SOFT_BOUNCE_RETRY_HOURS.length;

// orgIds: the companies this event's SNS topic may affect (['*'] = any). A customer controls their own
// topic and could publish anything to it, so an event only ever touches messages of its own company.
async function handleSesEvent(store, event, { orgIds = ['*'], now = () => Date.now() } = {}) {
  const type = event && (event.eventType || event.notificationType);
  const messageId = event && event.mail && event.mail.messageId;
  if (!type || !messageId) return { ignored: 'not an SES event' };

  const link = await store.findSendEvent(messageId);
  if (!link) return { ignored: `unknown message ${messageId}` };
  if (!orgIds.includes('*') && !orgIds.includes(link.org_id)) return { ignored: `message ${messageId} belongs to another company` };
  const base = { org_id: link.org_id, campaign_id: link.campaign_id, recipient_id: link.recipient_id, message_id: messageId };
  const isRecipient = email => link.recipient_id && email && email.toLowerCase() === (link.email || '').toLowerCase();
  const actions = [];

  if (type === 'Bounce') {
    const b = event.bounce || {};
    const permanent = b.bounceType === 'Permanent';
    for (const r of b.bouncedRecipients || []) {
      const email = (r.emailAddress || '').toLowerCase();
      if (await store.eventExists(messageId, 'bounce', email)) { actions.push(`duplicate bounce for ${email} ignored`); continue; }
      await store.insertEvent({ ...base, email, type: 'bounce', detail: { bounceType: b.bounceType, bounceSubType: b.bounceSubType, diagnosticCode: r.diagnosticCode || null } });
      const why = `${b.bounceType}/${b.bounceSubType}`;
      if (permanent) {
        await store.addSuppression(link.org_id, email, 'bounce', why);
        actions.push(`suppressed ${email}`);
        if (isRecipient(email)) await store.updateRecipient(link.recipient_id, { status: 'bounced', next_attempt_at: null, error_msg: `Bounce: ${b.bounceSubType || b.bounceType}` });
        continue;
      }
      // Soft bounce: retry this step later, up to MAX_SOFT_BOUNCE_RETRIES times, then suppress.
      if (!isRecipient(email)) continue;
      const rec = await store.getRecipient(link.recipient_id);
      if (!rec || !['sent', 'delivered', 'soft_bounced'].includes(rec.status)) continue;
      const count = (rec.soft_bounce_count || 0) + 1;
      if (count > MAX_SOFT_BOUNCE_RETRIES) {
        await store.addSuppression(link.org_id, email, 'bounce', `${why} (soft bounce ${count} times)`);
        await store.updateRecipient(rec.id, { status: 'bounced', soft_bounce_count: count, next_attempt_at: null, error_msg: `Soft bounce ${count} times: ${b.bounceSubType || b.bounceType}` });
        actions.push(`suppressed ${email} after ${count} soft bounces`);
      } else {
        const at = new Date(now() + SOFT_BOUNCE_RETRY_HOURS[count - 1] * 3600_000).toISOString();
        await store.updateRecipient(rec.id, { status: 'soft_bounced', soft_bounce_count: count, next_attempt_at: at, error_msg: `Soft bounce ${count}: ${b.bounceSubType || b.bounceType}; retrying` });
        if (link.campaign_id) await store.wakeCampaign(link.campaign_id, at);
        actions.push(`retry ${count} for ${email} at ${at}`);
      }
    }
  } else if (type === 'Complaint') {
    const c = event.complaint || {};
    for (const r of c.complainedRecipients || []) {
      const email = (r.emailAddress || '').toLowerCase();
      await store.insertEvent({ ...base, email, type: 'complaint', detail: { feedbackType: c.complaintFeedbackType || null } });
      await store.addSuppression(link.org_id, email, 'complaint', c.complaintFeedbackType || null);
      actions.push(`suppressed ${email}`);
      if (isRecipient(email)) await store.updateRecipient(link.recipient_id, { status: 'complained' });
    }
  } else if (type === 'Delivery') {
    await store.insertEvent({ ...base, email: link.email, type: 'delivery', detail: { smtpResponse: (event.delivery || {}).smtpResponse || null } });
    if (link.recipient_id) await store.updateRecipientIf(link.recipient_id, ['sent'], { status: 'delivered' });
  } else if (type === 'Reject' || type === 'Rendering Failure') {
    const reason = type === 'Reject' ? (event.reject || {}).reason : (event.failure || {}).errorMessage;
    await store.insertEvent({ ...base, email: link.email, type: type === 'Reject' ? 'reject' : 'rendering_failure', detail: { reason: reason || null } });
    if (link.recipient_id) await store.updateRecipient(link.recipient_id, { status: 'failed', error_msg: `${type}: ${reason || 'unknown'}` });
  } else {
    return { ignored: `event type ${type}` };
  }
  return { type, actions };
}

module.exports = { handleSesEvent, SOFT_BOUNCE_RETRY_HOURS, MAX_SOFT_BOUNCE_RETRIES };
