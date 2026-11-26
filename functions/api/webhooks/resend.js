import { json, nowIso, parseJson } from '../../_lib/http.js';

function base64ToBytes(value) {
  const normalized = String(value || '').replace(/^whsec_/, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

// 邮件主题里的询盘 ID（形如 inq_2aef7d17-...），用于把往来邮件归档到对应询盘。
function extractInquiryId(subject) {
  const match = String(subject || '').match(/inq_[a-zA-Z0-9-]+/);
  return match ? match[0] : '';
}

// Resend webhook 事件体通常不含正文，需按 email_id 调官方接口补全。
async function fetchEmailBody(env, emailId, inbound) {
  if (!env.RESEND_API_KEY || !emailId) return '';
  const endpoint = inbound
    ? `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`
    : `https://api.resend.com/emails/${encodeURIComponent(emailId)}`;
  try {
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` }
    });
    if (!response.ok) return '';
    const payload = await response.json();
    return String(payload?.text || payload?.html || '').slice(0, 20000);
  } catch {
    return '';
  }
}

async function appendMailToTimeline(env, { emailId, direction, subject, body, correspondent }) {
  const inquiryId = extractInquiryId(subject);
  if (!inquiryId) return false;
  const row = await env.DB.prepare('SELECT id, timeline_json FROM inquiries WHERE id = ?')
    .bind(inquiryId).first();
  if (!row) return false;
  const timeline = parseJson(row.timeline_json, []);
  if (!Array.isArray(timeline)) return false;
  // Webhook 可能重试，同一封邮件只记一次。
  if (timeline.some((entry) => entry && entry.emailId === emailId)) return false;
  timeline.push({
    at: nowIso(),
    type: 'message',
    channel: 'email',
    direction,
    subject: String(subject || '').slice(0, 300),
    note: `${direction === 'in' ? '客户邮件回复' : '邮件已发出'}：${correspondent || '未知联系人'}`,
    body: body || '',
    emailId
  });
  await env.DB.prepare('UPDATE inquiries SET timeline_json = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(timeline), nowIso(), inquiryId).run();
  return true;
}

async function verifySignature(request, rawBody, secret) {
  const webhookId = request.headers.get('svix-id');
  const timestamp = request.headers.get('svix-timestamp');
  const signatures = String(request.headers.get('svix-signature') || '').split(' ').map((item) => item.trim());
  if (!webhookId || !timestamp || signatures.length === 0 || !secret) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 5 * 60) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    base64ToBytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const signed = new TextEncoder().encode(`${webhookId}.${timestamp}.${rawBody}`);
  for (const item of signatures) {
    const [, value] = item.split(',', 2);
    if (!value) continue;
    try {
      if (await crypto.subtle.verify('HMAC', key, base64ToBytes(value), signed)) return true;
    } catch {
      // Try every signature value sent by Svix during key rotation.
    }
  }
  return false;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB || !env.RESEND_WEBHOOK_SECRET) {
    return json({ ok: false, error: 'Webhook is not configured.' }, { status: 503 });
  }

  const rawBody = await request.text();
  if (!(await verifySignature(request, rawBody, env.RESEND_WEBHOOK_SECRET))) {
    return json({ ok: false, error: 'Invalid webhook signature.' }, { status: 401 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: 'Invalid webhook payload.' }, { status: 400 });
  }

  const webhookId = request.headers.get('svix-id');
  const emailId = String(event?.data?.email_id || '').trim();
  const eventType = String(event?.type || '').trim();
  if (!webhookId || !emailId || !eventType.startsWith('email.')) {
    return json({ ok: false, error: 'Unsupported webhook event.' }, { status: 400 });
  }

  await env.DB.prepare(`
    INSERT OR IGNORE INTO activity_logs (id, type, target_id, payload_json, created_at)
    VALUES (?, 'mail.event', ?, ?, ?)
  `).bind(
    webhookId,
    emailId,
    JSON.stringify({
      emailId,
      eventType,
      createdAt: event.created_at || nowIso(),
      recipient: Array.isArray(event?.data?.to) ? event.data.to.join(', ') : '',
      subject: String(event?.data?.subject || '').slice(0, 300)
    }),
    nowIso()
  ).run();

  // 邮件正文归档到询盘跟进时间线：客户回信（in）与对外发出的邮件（out）。
  // 主题需含询盘 ID 才能归档；失败不影响 webhook 主流程。
  if (eventType === 'email.received' || eventType === 'email.sent') {
    try {
      const inbound = eventType === 'email.received';
      const subject = String(event?.data?.subject || '').slice(0, 300);
      const payloadBody = String(event?.data?.text || event?.data?.html || '').slice(0, 20000);
      const body = payloadBody || await fetchEmailBody(env, emailId, inbound);
      const rawTo = event?.data?.to;
      const correspondent = inbound
        ? String(event?.data?.from || '').slice(0, 200)
        : (Array.isArray(rawTo) ? rawTo.join(', ') : String(rawTo || '')).slice(0, 200);
      await appendMailToTimeline(env, { emailId, direction: inbound ? 'in' : 'out', subject, body, correspondent });
    } catch {
      // 归档失败仅记录投递状态即可，不阻塞 webhook 响应。
    }
  }

  return json({ ok: true });
}
