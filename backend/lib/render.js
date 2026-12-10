// Turns a campaign + recipient into the final subject / HTML / text that gets sent.
const { signUnsubscribe, signClick } = require('./tokens');

const TAG_RE = /\{\{\s*([a-zA-Z0-9_ -]+?)\s*\}\}/g;
const BUILT_IN_TAGS = ['name', 'first_name', 'email', 'unsubscribe_url', 'year', 'business_address', 'company_name'];

// "First Name" / "first-name" / "FIRST_NAME" all become "first_name".
function normalizeKey(k) {
  return String(k).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function findTags(str) {
  const tags = new Set();
  for (const m of String(str || '').matchAll(TAG_RE)) tags.add(normalizeKey(m[1]));
  return tags;
}

// Tags used in the campaign that neither the built-ins nor the CSV columns can fill.
function missingTags(campaign, fieldKeys = []) {
  const known = new Set([...BUILT_IN_TAGS, ...fieldKeys.map(normalizeKey)]);
  const used = new Set([...findTags(campaign.subject), ...findTags(campaign.html_body), ...findTags(campaign.recipient_reason)]);
  return [...used].filter(t => !known.has(t)).sort();
}

function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function buildContext({ recipient, org, unsubscribeUrl, businessAddress }) {
  const ctx = {};
  for (const [k, v] of Object.entries(recipient.fields || {})) ctx[normalizeKey(k)] = v == null ? '' : String(v);
  const name = ctx.name || recipient.name || '';
  ctx.name = name;
  if (!ctx.first_name) ctx.first_name = name.split(/\s+/)[0] || '';
  ctx.email = recipient.email;
  ctx.unsubscribe_url = unsubscribeUrl;
  ctx.year = String(new Date().getFullYear());
  ctx.business_address = businessAddress || '';
  if (!ctx.company_name) ctx.company_name = (org && org.name) || '';
  return ctx;
}

function fillTags(str, ctx, escape) {
  return String(str || '').replace(TAG_RE, (_, key) => {
    const v = ctx[normalizeKey(key)];
    if (v == null) return '';
    return escape ? escapeHtml(v) : v;
  });
}

// URL-safe campaign name for utm_campaign, e.g. "Sydney Retail — Wave 1" → "sydney-retail-wave-1".
function slugify(s) {
  const out = String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return out || 'campaign';
}

// Hrefs in HTML have "&" written as "&amp;"; these convert between the attribute and the real URL.
const unescapeHref = v => v.replace(/&amp;/g, '&');
const escapeHref = v => v.replace(/&/g, '&amp;').replace(/"/g, '%22');

// Adds utm_source / utm_medium / utm_campaign to every http(s) link that doesn't already have them.
// Links starting with skipPrefix (our own unsubscribe / tracking links) are left alone.
function addUtm(html, { slug, skipPrefix }) {
  return String(html).replace(/href="(https?:\/\/[^"]+)"/gi, (match, raw) => {
    if (skipPrefix && raw.startsWith(skipPrefix)) return match;
    let u;
    try { u = new URL(unescapeHref(raw)); } catch (_) { return match; }
    let changed = false;
    for (const [k, v] of [['utm_source', 'exomail'], ['utm_medium', 'email'], ['utm_campaign', slug]]) {
      if (!u.searchParams.has(k)) { u.searchParams.set(k, v); changed = true; }
    }
    return changed ? `href="${escapeHref(u.toString())}"` : match;
  });
}

// reasonHtml: "why you're getting this" line, already merge-tag filled and HTML-escaped.
function addFooter(html, { businessAddress, unsubscribeUrl, templateHasUnsubscribe, reasonHtml }) {
  const parts = [];
  if (reasonHtml) parts.push(reasonHtml);
  if (businessAddress) parts.push(escapeHtml(businessAddress));
  if (!templateHasUnsubscribe) parts.push(`<a href="${unsubscribeUrl}" style="color:#888888;">Unsubscribe</a>`);
  if (!parts.length) return html;
  const footer = `<div style="font-family:Arial,sans-serif;font-size:12px;line-height:18px;color:#888888;text-align:center;padding:24px 16px;">${parts.join('<br>')}</div>`;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : `${html}${footer}`;
}

function injectTracking(html, { baseUrl, campaignId, recipientId, secret }) {
  let out = html.replace(/href="(https?:\/\/[^"]+)"/g, (match, url) => {
    // Leave our own links (unsubscribe, tracking) alone.
    if (url.startsWith(baseUrl)) return match;
    // Sign and redirect to the real URL, not its HTML-escaped form ("&amp;" would break query strings).
    const target = unescapeHref(url);
    const sig = signClick(secret, campaignId, recipientId, target);
    return `href="${baseUrl}/track/click/${campaignId}/${recipientId}?url=${encodeURIComponent(target)}&amp;sig=${sig}"`;
  });
  const pixel = `<img src="${baseUrl}/track/open/${campaignId}/${recipientId}" width="1" height="1" style="display:none" alt="">`;
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : `${out}${pixel}`;
  return out;
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => `${label.replace(/<[^>]+>/g, '').trim()} (${href})`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

// campaign: the campaign, or for a follow-up step the campaign with that step's subject / html_body.
// recipient: { id?, email, name, fields }. Test sends have no id, so they get no tracking (UTM tags still apply).
function renderEmail({ campaign, recipient, org, businessAddress, baseUrl, secret }) {
  const token = signUnsubscribe(secret, { orgId: org.id, email: recipient.email, campaignId: campaign.id, recipientId: recipient.id || null });
  const unsubscribeUrl = `${baseUrl}/u/${token}`;
  const ctx = buildContext({ recipient, org, unsubscribeUrl, businessAddress });
  const templateHasUnsubscribe = findTags(campaign.html_body).has('unsubscribe_url');

  let html = fillTags(campaign.html_body, ctx, true);
  if (campaign.utm_enabled !== false) html = addUtm(html, { slug: campaign.slug || slugify(campaign.name), skipPrefix: baseUrl });
  const reasonHtml = fillTags(campaign.recipient_reason, ctx, true).trim();
  html = addFooter(html, { businessAddress, unsubscribeUrl, templateHasUnsubscribe, reasonHtml });
  if (recipient.id) html = injectTracking(html, { baseUrl, campaignId: campaign.id, recipientId: recipient.id, secret });

  return {
    subject: fillTags(campaign.subject, ctx, false).replace(/[\r\n]+/g, ' ').trim(),
    html,
    text: htmlToText(html.replace(/<img [^>]*\/track\/open\/[^>]*>/gi, '')),
    unsubscribeUrl,
  };
}

module.exports = { normalizeKey, findTags, missingTags, escapeHtml, fillTags, slugify, addUtm, addFooter, injectTracking, htmlToText, renderEmail, BUILT_IN_TAGS };
