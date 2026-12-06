// Elko Baptist Church — form handler Worker ("ebc-forms").
//
// Receives the contact and prayer request forms, filters spam, and emails each
// real submission to the church through Cloudflare Email Routing's send_email
// binding.
//
// This Worker has no public URL (workers_dev and preview_urls are off, no
// routes). The Pages site reaches it through a service binding: see
// functions/api/[[path]].js. The forwarded request keeps the visitor's URL,
// headers and body, so Origin checks and redirects work as if the Pages site
// handled the form itself.
//
// Spam layers, cheapest first:
//   1. Same-origin check (Origin header must match the page's origin)
//   2. Per-IP rate limit (FORM_LIMITER binding)
//   3. Honeypot fields that people never see (silently discarded)
//   4. Time trap: submitted < MIN_FILL_MS after the page loaded (silently discarded)
//   5. Cloudflare Turnstile, verified server-side
//
// Responses: fetch() calls that send `Accept: application/json` get JSON;
// plain HTML form posts get a 303 redirect back to the page with ?status=.

import { EmailMessage } from 'cloudflare:email';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_BODY_BYTES = 64 * 1024;
const MIN_FILL_MS = 3000;

// Hidden fields that a person never sees or fills in. Names are chosen so
// browser and password-manager autofill leave them alone (no "company",
// "email2", "phone" etc.), while form-filling bots happily fill them.
const HONEYPOT_FIELDS = ['website', 'homepage_url', 'contact_by_fax_only'];

const LIMITS = { name: 100, email: 254, phone: 40, message: 5000 };

const EMAIL_RE = /^[^\s@"<>(),;:\\[\]]+@[^\s@"<>(),;:\\[\]]+\.[A-Za-z]{2,}$/;

const SHARING_LABELS = {
  'prayer-team-only': 'Prayer team only',
  congregation: 'OK to share with the congregation',
};

const FORMS = {
  contact: {
    page: '/contact/',
    validate(data) {
      const name = clean(data.get('name'), LIMITS.name);
      const email = clean(data.get('email'), LIMITS.email);
      const phone = clean(data.get('phone'), LIMITS.phone);
      const message = cleanMultiline(data.get('message'), LIMITS.message);

      const errors = {};
      if (!name) errors.name = 'Please tell us your name.';
      if (!email || !EMAIL_RE.test(email)) errors.email = 'Please enter a valid email address.';
      if (phone && !/^[\d\s()+.\-x]+$/i.test(phone)) errors.phone = 'Please enter a valid phone number, or leave it blank.';
      if (!message) errors.message = 'Please write a message.';
      if (Object.keys(errors).length) return { errors };

      return {
        email: {
          subject: `Website message from ${name}`,
          replyTo: email,
          text: [
            'New message from the contact form on elkobaptistchurch.org.',
            '',
            `Name:  ${name}`,
            `Email: ${email}`,
            `Phone: ${phone || '(not given)'}`,
            '',
            'Message:',
            message,
            '',
            '--',
            `Reply to this email to answer ${name} directly.`,
          ].join('\n'),
        },
      };
    },
  },

  prayer: {
    page: '/prayer-requests/',
    validate(data) {
      const name = clean(data.get('name'), LIMITS.name);
      const request = cleanMultiline(data.get('request'), LIMITS.message);
      const sharingKey = clean(data.get('sharing'), 40);
      const sharing = SHARING_LABELS[sharingKey] ?? SHARING_LABELS['prayer-team-only'];

      const errors = {};
      if (!request) errors.request = 'Please share your prayer request.';
      if (Object.keys(errors).length) return { errors };

      return {
        email: {
          subject: `Prayer request (${sharing})${name ? ` from ${name}` : ''}`,
          text: [
            'New prayer request from elkobaptistchurch.org.',
            '',
            `Name:    ${name || 'Anonymous'}`,
            `Sharing: ${sharing}`,
            '',
            'Request:',
            request,
          ].join('\n'),
        },
      };
    },
  },
};

const MESSAGES = {
  sent: {
    contact: "Thank you! Your message is on its way. We typically respond within 1–2 business days.",
    prayer: 'Thank you for trusting us with your request. Our prayer team will be lifting it up. You are not alone.',
  },
  invalid: 'Please check the highlighted fields and try again.',
  turnstile: "We couldn't confirm you're not a robot. Please try again.",
  rate: "You've sent several messages in a short time. Please wait a minute and try again.",
  failed: 'Something went wrong sending your message. Please try again, or email us at elkobaptistchurch@gmail.com.',
  forbidden: 'This form can only be sent from the Elko Baptist Church website.',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/([a-z]+)\/?$/);
    const formName = match?.[1];
    const form = formName ? FORMS[formName] : undefined;
    if (!form) return new Response('Not found', { status: 404 });

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    }

    const reply = responder(request, url, form, formName);

    // 1. Same-origin only. Browsers always send Origin on POST.
    if (request.headers.get('Origin') !== url.origin) {
      return reply(403, { ok: false, code: 'forbidden', message: MESSAGES.forbidden });
    }

    const length = Number(request.headers.get('Content-Length') ?? 0);
    if (length > MAX_BODY_BYTES) {
      return reply(413, { ok: false, code: 'invalid', message: MESSAGES.invalid });
    }

    const ip = request.headers.get('CF-Connecting-IP') ?? '';

    // 2. Rate limit per IP (binding is optional so local dev works without it).
    if (env.FORM_LIMITER && ip) {
      const { success } = await env.FORM_LIMITER.limit({ key: ip });
      if (!success) return reply(429, { ok: false, code: 'rate', message: MESSAGES.rate });
    }

    let data;
    try {
      data = await request.formData();
    } catch {
      return reply(400, { ok: false, code: 'invalid', message: MESSAGES.invalid });
    }

    // 3 & 4. Honeypots and time trap: pretend it worked so bots learn nothing.
    const spamReason = detectSpam(data);
    if (spamReason) {
      console.log(JSON.stringify({ event: 'spam-dropped', form: formName, reason: spamReason }));
      return reply(200, { ok: true, code: 'sent', message: MESSAGES.sent[formName] });
    }

    // 5. Turnstile.
    const human = await verifyTurnstile(data.get('cf-turnstile-response'), ip, formName, env);
    if (!human) return reply(400, { ok: false, code: 'turnstile', message: MESSAGES.turnstile });

    const result = form.validate(data);
    if (result.errors) {
      return reply(422, { ok: false, code: 'invalid', message: MESSAGES.invalid, errors: result.errors });
    }

    try {
      await sendMail(env, result.email);
    } catch (err) {
      console.error(JSON.stringify({ event: 'send-failed', form: formName, error: String(err?.message ?? err) }));
      return reply(502, { ok: false, code: 'failed', message: MESSAGES.failed });
    }

    console.log(JSON.stringify({ event: 'sent', form: formName }));
    return reply(200, { ok: true, code: 'sent', message: MESSAGES.sent[formName] });
  },
};

// ---------------------------------------------------------------------------
// Spam checks
// ---------------------------------------------------------------------------

function detectSpam(data) {
  for (const field of HONEYPOT_FIELDS) {
    const value = data.get(field);
    if (typeof value === 'string' && value.trim() !== '') return `honeypot:${field}`;
  }

  // _ts is stamped by the page's script when the form becomes interactive.
  // A missing stamp means no JavaScript: not proof of a bot, and Turnstile
  // will reject it with a visible error, so don't silently swallow it here.
  const loadedAt = Number(data.get('_ts'));
  if (Number.isFinite(loadedAt) && loadedAt > 0 && Date.now() - loadedAt < MIN_FILL_MS) {
    return 'too-fast';
  }

  return null;
}

async function verifyTurnstile(token, ip, formName, env) {
  if (!env.TURNSTILE_SECRET_KEY) {
    console.error(JSON.stringify({ event: 'config-error', detail: 'TURNSTILE_SECRET_KEY is not set' }));
    return false;
  }
  if (typeof token !== 'string' || !token || token.length > 2048) return false;

  const body = new FormData();
  body.append('secret', env.TURNSTILE_SECRET_KEY);
  body.append('response', token);
  if (ip) body.append('remoteip', ip);

  try {
    const res = await fetch(SITEVERIFY_URL, { method: 'POST', body });
    const outcome = await res.json();
    if (!outcome.success) {
      console.log(JSON.stringify({ event: 'turnstile-failed', form: formName, codes: outcome['error-codes'] }));
      return false;
    }
    // Each form's widget declares its own action; a token minted for one form
    // shouldn't be accepted by another. Cloudflare's test keys return no
    // action, so only compare when one is present.
    if (outcome.action && outcome.action !== formName) {
      console.log(JSON.stringify({ event: 'turnstile-action-mismatch', form: formName, action: outcome.action }));
      return false;
    }
    return true;
  } catch (err) {
    console.error(JSON.stringify({ event: 'turnstile-error', error: String(err?.message ?? err) }));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

async function sendMail(env, { subject, text, replyTo }) {
  const from = env.MAIL_FROM;
  const to = env.MAIL_TO;
  if (!from || !to) throw new Error('MAIL_FROM and MAIL_TO must be set');

  const sentAt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date());

  const domain = from.split('@')[1];
  const headers = [
    `From: ${encodeHeader('Elko Baptist Church Website')} <${from}>`,
    `To: <${to}>`,
    replyTo ? `Reply-To: <${replyTo}>` : null,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ].filter(Boolean);

  const body = `${text}\n\nReceived ${sentAt} (Eastern).\n`.replace(/\r?\n/g, '\r\n');
  const raw = `${headers.join('\r\n')}\r\n\r\n${wrap76(base64Utf8(body))}\r\n`;

  await env.EMAIL.send(new EmailMessage(from, to, raw));
}

// RFC 2047 encoded-words for header text. ASCII passes through; anything else
// is split into UTF-8 base64 words of at most 45 bytes (never mid-character).
function encodeHeader(value) {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const encoder = new TextEncoder();
  const words = [];
  let chunk = '';
  for (const char of value) {
    if (encoder.encode(chunk + char).length > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64Utf8(w)}?=`).join('\r\n ');
}

function base64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function wrap76(value) {
  return value.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Single-line field: drop control characters (incl. CR/LF, which would
// otherwise allow header injection via the subject), collapse spaces, cap length.
function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Multi-line field: keep newlines and tabs, drop other control characters.
function cleanMultiline(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function responder(request, url, form, formName) {
  const wantsJson = (request.headers.get('Accept') ?? '').includes('application/json');
  return (status, payload) => {
    if (wantsJson) {
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    // Plain form post (no JavaScript): bounce back to the page.
    const target = new URL(form.page, url.origin);
    target.searchParams.set('status', payload.code);
    target.hash = `${formName}-form-status`;
    return Response.redirect(target.toString(), 303);
  };
}
