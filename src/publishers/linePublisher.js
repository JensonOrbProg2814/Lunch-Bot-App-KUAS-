/**
 * src/publishers/linePublisher.js
 *
 * Zero-dependency publisher for the official LINE Messaging API
 * (`https://api.line.me/v2/bot/...`), built around 4 campus/language channels:
 *   1. UZUMASA_EN  — Uzumasa Campus (English)
 *   2. UZUMASA_JA  — Uzumasa Campus (Japanese / 日本語)
 *   3. KAMEOKA_EN  — Kameoka Campus (English)
 *   4. KAMEOKA_JA  — Kameoka Campus (Japanese / 日本語)
 *
 * Supports three LINE architectures with the same codebase:
 *   A) Separate LINE Official Account per channel (`LINE_CHANNEL_ACCESS_TOKEN_<SLOT>`)
 *      broadcasting to all followers (`POST /v2/bot/message/broadcast`).
 *   B) Single (or multiple) LINE Official Account(s) pushing to specific LINE
 *      Group / Room / User IDs (`LINE_TARGET_ID_<SLOT>=C...`, `POST /v2/bot/message/push`).
 *   C) Quota-free `reply_only` mode (`LINE_DELIVERY_MODE=reply_only`) paired with
 *      `scripts/lineWebhookServer.js` so unlimited students can tap a Rich Menu
 *      button and receive menus via `POST /v2/bot/message/reply` (0 monthly quota).
 */

const https = require('https');
const http = require('http');
const crypto = require('crypto');
const logger = require('../utils/logger');

const LINE_API_BASE = 'https://api.line.me';
const LINE_DATA_API_BASE = 'https://api-data.line.me';
const LINE_MAX_TEXT_LENGTH = 5000;
const LINE_SAFE_SPLIT_LENGTH = 4900;
const LINE_MAX_MESSAGES_PER_REQUEST = 5;

/**
 * The 4 canonical campus + language LINE channel slots.
 */
const LINE_SLOTS = {
  UZUMASA_EN: {
    key: 'UZUMASA_EN',
    campus: 'Uzumasa',
    lang: 'en',
    label: 'Uzumasa English',
    shortLabel: 'Uzumasa EN',
  },
  UZUMASA_JA: {
    key: 'UZUMASA_JA',
    campus: 'Uzumasa',
    lang: 'ja',
    label: 'Uzumasa Japanese',
    shortLabel: 'Uzumasa JA',
  },
  KAMEOKA_EN: {
    key: 'KAMEOKA_EN',
    campus: 'Kameoka',
    lang: 'en',
    label: 'Kameoka English',
    shortLabel: 'Kameoka EN',
  },
  KAMEOKA_JA: {
    key: 'KAMEOKA_JA',
    campus: 'Kameoka',
    lang: 'ja',
    label: 'Kameoka Japanese',
    shortLabel: 'Kameoka JA',
  },
};

const ALL_SLOT_KEYS = Object.keys(LINE_SLOTS);

/**
 * Normalise a user-supplied slot identifier (e.g. 'uzumasa-en', 'Uzumasa_JA',
 * 'kameoka english', 'uzumasa') into a canonical `LINE_SLOTS` key.
 *
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
function normaliseSlotKey(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');

  if (LINE_SLOTS[cleaned]) return cleaned;

  const aliases = {
    UZUMASA: 'UZUMASA_EN',
    UZUMASA_ENGLISH: 'UZUMASA_EN',
    UZUMASA_ENG: 'UZUMASA_EN',
    UZUMASA_JAPANESE: 'UZUMASA_JA',
    UZUMASA_JP: 'UZUMASA_JA',
    UZUMASA_JPN: 'UZUMASA_JA',
    KAMEOKA: 'KAMEOKA_EN',
    KAMEOKA_ENGLISH: 'KAMEOKA_EN',
    KAMEOKA_ENG: 'KAMEOKA_EN',
    KAMEOKA_JAPANESE: 'KAMEOKA_JA',
    KAMEOKA_JP: 'KAMEOKA_JA',
    KAMEOKA_JPN: 'KAMEOKA_JA',
  };

  return aliases[cleaned] || null;
}

/**
 * Resolve slot key from `(campus, lang)`.
 *
 * @param {string} campus 'Uzumasa' | 'Kameoka'
 * @param {string} [lang='en'] 'en' | 'ja'
 * @returns {string|null}
 */
function slotKeyFor(campus, lang = 'en') {
  const c = String(campus || '').trim().toLowerCase();
  const l = String(lang || 'en').trim().toLowerCase().startsWith('ja') ||
    String(lang || '').trim().toLowerCase() === 'jp'
    ? 'JA'
    : 'EN';

  if (c === 'uzumasa') return `UZUMASA_${l}`;
  if (c === 'kameoka') return `KAMEOKA_${l}`;
  return null;
}

function parseTargetIds(rawTarget) {
  if (!rawTarget) return [];
  return String(rawTarget)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && s.toLowerCase() !== 'broadcast');
}

/**
 * Read LINE configuration from `.env` across all 4 slots.
 *
 * Activation rules:
 *   - If `LINE_CHANNELS` is set (e.g. `UZUMASA_EN,KAMEOKA_EN` or `all`), those
 *     slots are selected, PLUS any slot with an explicit `LINE_CHANNEL_ACCESS_TOKEN_<SLOT>`
 *     or `LINE_TARGET_ID_<SLOT>` is auto-enabled.
 *   - If `LINE_CHANNELS` is unset, any slot with its own token or target ID is
 *     enabled; if only a shared `LINE_CHANNEL_ACCESS_TOKEN` + `LINE_TARGET_ID`
 *     are provided, `UZUMASA_EN` is enabled as a sensible default.
 *
 * @returns {{
 *   apiBaseUrl: string,
 *   deliveryMode: 'auto'|'reply_only',
 *   autoFallbackJa: boolean,
 *   targets: Array<{
 *     slotKey: string,
 *     campus: string,
 *     lang: 'en'|'ja',
 *     label: string,
 *     shortLabel: string,
 *     accessToken: string,
 *     channelSecret: string|null,
 *     mode: 'broadcast'|'push'|'reply_only',
 *     targetIds: string[]
 *   }>
 * }}
 */
function getConfig() {
  const apiBaseUrl = (process.env.LINE_API_BASE_URL || LINE_API_BASE).trim().replace(/\/+$/, '');
  const rawMode = (process.env.LINE_DELIVERY_MODE || 'auto').trim().toLowerCase();
  const deliveryMode = rawMode === 'reply_only' || rawMode === 'reply-only' ? 'reply_only' : 'auto';
  const autoFallbackJa = process.env.LINE_AUTO_FALLBACK_JA === 'true';

  const sharedToken = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const sharedSecret = (process.env.LINE_CHANNEL_SECRET || '').trim() || null;
  const sharedTargetRaw = (process.env.LINE_TARGET_ID || '').trim();

  const rawChannels = (process.env.LINE_CHANNELS || '').trim();
  const selectedSlots = new Set();

  if (rawChannels.toLowerCase() === 'all' || rawChannels.toLowerCase() === '4') {
    for (const k of ALL_SLOT_KEYS) selectedSlots.add(k);
  } else if (rawChannels.toLowerCase() === 'english' || rawChannels.toLowerCase() === 'en') {
    selectedSlots.add('UZUMASA_EN');
    selectedSlots.add('KAMEOKA_EN');
  } else if (rawChannels) {
    for (const part of rawChannels.split(',')) {
      const key = normaliseSlotKey(part);
      if (key) selectedSlots.add(key);
    }
  }

  // Auto-enable any slot that has a dedicated token or target ID configured
  for (const key of ALL_SLOT_KEYS) {
    const slotToken = (process.env[`LINE_CHANNEL_ACCESS_TOKEN_${key}`] || '').trim();
    const slotTarget = (process.env[`LINE_TARGET_ID_${key}`] || '').trim();
    if (slotToken || slotTarget) {
      selectedSlots.add(key);
    }
  }

  // Fallback if only global LINE_CHANNEL_ACCESS_TOKEN is set without LINE_CHANNELS
  if (selectedSlots.size === 0 && sharedToken) {
    selectedSlots.add('UZUMASA_EN');
  }

  const targets = [];
  for (const key of ALL_SLOT_KEYS) {
    if (!selectedSlots.has(key)) continue;

    const meta = LINE_SLOTS[key];
    const slotToken = (process.env[`LINE_CHANNEL_ACCESS_TOKEN_${key}`] || '').trim();
    const accessToken = slotToken || sharedToken;
    if (!accessToken) continue;

    const channelSecret =
      (process.env[`LINE_CHANNEL_SECRET_${key}`] || '').trim() || sharedSecret;

    const slotTargetRaw = (process.env[`LINE_TARGET_ID_${key}`] || '').trim();
    const effectiveTargetRaw = slotTargetRaw || sharedTargetRaw;
    const targetIds = parseTargetIds(effectiveTargetRaw);

    let mode = 'broadcast';
    if (deliveryMode === 'reply_only') {
      mode = 'reply_only';
    } else if (targetIds.length > 0) {
      mode = 'push';
    } else if (!slotToken && sharedToken && selectedSlots.size > 1 && effectiveTargetRaw.toLowerCase() !== 'broadcast') {
      // Safety guard: if multiple slots share ONE LINE Official Account token
      // without per-slot target group IDs, skip broadcasting 4 menus into the
      // same single account unless explicitly set to `LINE_TARGET_ID_<SLOT>=broadcast`.
      if (slotTargetRaw.toLowerCase() !== 'broadcast') {
        continue;
      }
    }

    targets.push({
      slotKey: key,
      campus: meta.campus,
      lang: meta.lang,
      label: meta.label,
      shortLabel: meta.shortLabel,
      accessToken,
      channelSecret,
      mode,
      targetIds,
    });
  }

  return {
    apiBaseUrl,
    deliveryMode,
    autoFallbackJa,
    targets,
  };
}

/** Whether at least one LINE channel slot is ready to receive or serve menus. */
function isConfigured() {
  return getConfig().targets.length > 0;
}

/**
 * Split a long menu string into LINE text message chunks (each <= 5,000 chars,
 * max 5 chunks per LINE API call).
 *
 * @param {string} text
 * @param {number} [maxLen=LINE_SAFE_SPLIT_LENGTH]
 * @returns {string[]}
 */
function splitTextForLine(text, maxLen = LINE_SAFE_SPLIT_LENGTH) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let remaining = clean;

  while (remaining.length > maxLen && chunks.length < LINE_MAX_MESSAGES_PER_REQUEST - 1) {
    let splitAt = remaining.lastIndexOf('\n\n', maxLen);
    if (splitAt < Math.floor(maxLen * 0.4)) {
      splitAt = remaining.lastIndexOf('\n', maxLen);
    }
    if (splitAt <= 0) splitAt = maxLen;

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining.length > 0) {
    chunks.push(
      remaining.length > LINE_MAX_TEXT_LENGTH
        ? `${remaining.slice(0, LINE_MAX_TEXT_LENGTH - 1)}…`
        : remaining
    );
  }

  return chunks;
}

/**
 * Low-level HTTP/HTTPS request helper for LINE Messaging API endpoints.
 *
 * @param {'GET'|'POST'|'PUT'|'DELETE'} method
 * @param {string} endpointPath
 * @param {object|Buffer|null} [body]
 * @param {{
 *   accessToken: string,
 *   apiBaseUrl?: string,
 *   contentType?: string,
 *   retryKey?: string|null,
 *   timeoutMs?: number
 * }} options
 * @returns {Promise<any>}
 */
function requestLine(method, endpointPath, body = null, options = {}) {
  const {
    accessToken,
    apiBaseUrl = getConfig().apiBaseUrl || LINE_API_BASE,
    contentType = 'application/json',
    retryKey = null,
    timeoutMs = 15_000,
  } = options;

  if (!accessToken) {
    return Promise.reject(new Error('Missing LINE Channel Access Token'));
  }

  const base = apiBaseUrl.replace(/\/+$/, '');
  const url = new URL(`${base}${endpointPath.startsWith('/') ? '' : '/'}${endpointPath}`);
  const transport = url.protocol === 'http:' ? http : https;

  let payloadBuffer = null;
  if (Buffer.isBuffer(body)) {
    payloadBuffer = body;
  } else if (body !== null && body !== undefined) {
    payloadBuffer = Buffer.from(JSON.stringify(body), 'utf8');
  }

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };
  if (payloadBuffer !== null) {
    headers['Content-Type'] = contentType;
    headers['Content-Length'] = payloadBuffer.length;
  }
  if (retryKey) {
    headers['X-Line-Retry-Key'] = retryKey;
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          if (raw) {
            try {
              parsed = JSON.parse(raw);
            } catch {
              // keep raw text
            }
          } else {
            parsed = {};
          }

          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
            return;
          }

          const detail =
            typeof parsed === 'object' && parsed !== null
              ? parsed.message || JSON.stringify(parsed)
              : String(raw).slice(0, 300);
          const err = new Error(`LINE API ${method} ${endpointPath} failed (HTTP ${res.statusCode}): ${detail}`);
          err.statusCode = res.statusCode;
          err.response = parsed;
          reject(err);
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`LINE API ${method} ${endpointPath} timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (payloadBuffer !== null) {
      req.write(payloadBuffer);
    }
    req.end();
  });
}

/**
 * Broadcast a menu to all followers of a LINE Official Account.
 */
async function broadcastText(accessToken, text, options = {}) {
  const messages = splitTextForLine(text).map((chunk) => ({ type: 'text', text: chunk }));
  if (messages.length === 0) throw new Error('Cannot broadcast empty LINE message');

  return requestLine(
    'POST',
    '/v2/bot/message/broadcast',
    { messages },
    {
      accessToken,
      apiBaseUrl: options.apiBaseUrl,
      retryKey: options.retryKey || crypto.randomUUID(),
    }
  );
}

/**
 * Push a menu to a specific LINE Group (`C...`), Room (`R...`), or User (`U...`).
 */
async function pushText(accessToken, to, text, options = {}) {
  if (!to) throw new Error('Missing LINE target ID (`to`) for pushText');
  const messages = splitTextForLine(text).map((chunk) => ({ type: 'text', text: chunk }));
  if (messages.length === 0) throw new Error('Cannot push empty LINE message');

  return requestLine(
    'POST',
    '/v2/bot/message/push',
    { to, messages },
    {
      accessToken,
      apiBaseUrl: options.apiBaseUrl,
      retryKey: options.retryKey || crypto.randomUUID(),
    }
  );
}

/**
 * Reply to a webhook `replyToken` (100% FREE — does not consume monthly LINE quota).
 */
async function replyText(accessToken, replyToken, text, options = {}) {
  if (!replyToken) throw new Error('Missing LINE replyToken');
  const messages = splitTextForLine(text).map((chunk) => ({ type: 'text', text: chunk }));
  if (messages.length === 0) throw new Error('Cannot reply with empty LINE message');

  return requestLine(
    'POST',
    '/v2/bot/message/reply',
    { replyToken, messages },
    {
      accessToken,
      apiBaseUrl: options.apiBaseUrl,
    }
  );
}

/**
 * Deliver formatted menu text to a configured LINE channel slot (`target` object
 * from `getConfig().targets`, or slot key string like `'UZUMASA_EN'`).
 *
 * @param {object|string} slotOrKey
 * @param {string} text
 * @param {{apiBaseUrl?: string}} [options]
 * @returns {Promise<{slotKey: string, mode: string, delivered: boolean, recipients: string[]}>}
 */
async function deliverToSlot(slotOrKey, text, options = {}) {
  const cfg = getConfig();
  const target =
    typeof slotOrKey === 'string'
      ? cfg.targets.find((t) => t.slotKey === normaliseSlotKey(slotOrKey))
      : slotOrKey;

  if (!target) {
    throw new Error(`LINE slot "${slotOrKey}" is not configured`);
  }

  if (target.mode === 'reply_only') {
    logger.info(`📥 [LINE] Cached ${target.label} menu in reply_only mode (0 push quota used)`);
    return {
      slotKey: target.slotKey,
      mode: 'reply_only',
      delivered: true,
      recipients: ['reply_cache'],
    };
  }

  if (target.mode === 'push') {
    for (const recipientId of target.targetIds) {
      await pushText(target.accessToken, recipientId, text, {
        apiBaseUrl: options.apiBaseUrl || cfg.apiBaseUrl,
      });
    }
    return {
      slotKey: target.slotKey,
      mode: 'push',
      delivered: true,
      recipients: target.targetIds,
    };
  }

  await broadcastText(target.accessToken, text, {
    apiBaseUrl: options.apiBaseUrl || cfg.apiBaseUrl,
  });
  return {
    slotKey: target.slotKey,
    mode: 'broadcast',
    delivered: true,
    recipients: ['broadcast'],
  };
}

/**
 * Fetch LINE Official Account profile info (`displayName`, `basicId`, `userId`).
 */
async function getBotInfo(accessToken, options = {}) {
  return requestLine('GET', '/v2/bot/info', null, {
    accessToken,
    apiBaseUrl: options.apiBaseUrl,
  });
}

/**
 * Fetch monthly message quota limit and current month consumption for a LINE
 * Official Account.
 */
async function getQuota(accessToken, options = {}) {
  const [quota, consumption] = await Promise.all([
    requestLine('GET', '/v2/bot/message/quota', null, {
      accessToken,
      apiBaseUrl: options.apiBaseUrl,
    }),
    requestLine('GET', '/v2/bot/message/quota/consumption', null, {
      accessToken,
      apiBaseUrl: options.apiBaseUrl,
    }),
  ]);

  const limit = typeof quota?.value === 'number' ? quota.value : null;
  const used = typeof consumption?.totalUsage === 'number' ? consumption.totalUsage : 0;

  return {
    type: quota?.type || 'unknown',
    limit,
    used,
    remaining: limit !== null ? Math.max(0, limit - used) : null,
  };
}

/**
 * Verify `X-Line-Signature` header on incoming LINE webhook requests.
 *
 * @param {Buffer|string} rawBody
 * @param {string|undefined} signatureHeader
 * @param {string} channelSecret
 * @returns {boolean}
 */
function verifyWebhookSignature(rawBody, signatureHeader, channelSecret) {
  if (!channelSecret || !signatureHeader) return false;
  const expected = crypto
    .createHmac('sha256', channelSecret)
    .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'))
    .digest('base64');

  const a = Buffer.from(String(signatureHeader));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  LINE_API_BASE,
  LINE_DATA_API_BASE,
  LINE_MAX_TEXT_LENGTH,
  LINE_SLOTS,
  ALL_SLOT_KEYS,
  normaliseSlotKey,
  slotKeyFor,
  getConfig,
  isConfigured,
  splitTextForLine,
  requestLine,
  broadcastText,
  pushText,
  replyText,
  deliverToSlot,
  getBotInfo,
  getQuota,
  verifyWebhookSignature,
};
