#!/usr/bin/env node
/**
 * scripts/lineWebhookServer.js
 *
 * Lightweight zero-dependency LINE Messaging API Webhook Server.
 *
 * Two big jobs:
 *   1. Unlimited FREE Menu Replies (0 monthly LINE quota used!):
 *      Responds via `POST /v2/bot/message/reply` whenever a student taps a
 *      Rich Menu button (`slot=UZUMASA_EN`, etc.) or sends keywords like
 *      "menu", "uzumasa", "kameoka", "太秦", "亀岡", "今日", or "メニュー".
 *   2. Instant Group / Room ID Discovery:
 *      Whenever you invite your LINE Official Account to a LINE Group Chat,
 *      prints the `C...` Group ID directly in your terminal ready to paste
 *      into `.env` as `LINE_TARGET_ID_UZUMASA_EN=C...`!
 *
 * Routes:
 *   POST /webhook               — default / shared Official Account webhook
 *   POST /webhook/uzumasa_en    — dedicated Uzumasa English Official Account
 *   POST /webhook/uzumasa_ja    — dedicated Uzumasa Japanese Official Account
 *   POST /webhook/kameoka_en    — dedicated Kameoka English Official Account
 *   POST /webhook/kameoka_ja    — dedicated Kameoka Japanese Official Account
 *   GET  /health                — simple 200 OK health check
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const http = require('http');
const logger = require('../src/utils/logger');
const linePublisher = require('../src/publishers/linePublisher');
const { getCachedSlotMenu } = require('../src/publishers/discordToLineRelay');

const PORT = parseInt(process.env.LINE_WEBHOOK_PORT, 10) || 3002;
const MAX_BODY_BYTES = 256 * 1024;

/**
 * Determine which LINE slot an incoming text or postback query is asking for.
 *
 * @param {string} rawInput
 * @param {string|null} defaultSlotKey
 * @returns {string}
 */
function resolveRequestedSlot(rawInput, defaultSlotKey = null) {
  const text = String(rawInput || '').trim();
  const postbackMatch = text.match(/slot=([A-Za-z_]+)/i);
  if (postbackMatch) {
    const norm = linePublisher.normaliseSlotKey(postbackMatch[1]);
    if (norm) return norm;
  }

  const lower = text.toLowerCase();
  const asksJa = /(?:日本語|\bja\b|\bjp\b|japanese|太秦|亀岡|メニュー|今日|学食)/.test(lower);
  const asksEn = /(?:\ben\b|\beng\b|english)/.test(lower);

  if (/kameoka|亀岡/.test(lower)) {
    if (asksJa && !asksEn) return 'KAMEOKA_JA';
    if (asksEn) return 'KAMEOKA_EN';
    const defLang = defaultSlotKey ? linePublisher.LINE_SLOTS[defaultSlotKey]?.lang : 'en';
    return defLang === 'ja' ? 'KAMEOKA_JA' : 'KAMEOKA_EN';
  }

  if (/uzumasa|uzumaza|太秦/.test(lower)) {
    if (asksJa && !asksEn) return 'UZUMASA_JA';
    if (asksEn) return 'UZUMASA_EN';
    const defLang = defaultSlotKey ? linePublisher.LINE_SLOTS[defaultSlotKey]?.lang : 'en';
    return defLang === 'ja' ? 'UZUMASA_JA' : 'UZUMASA_EN';
  }

  return defaultSlotKey || (asksJa ? 'UZUMASA_JA' : 'UZUMASA_EN');
}

function isMenuTriggerKeyword(text, isDirectChat) {
  const clean = String(text || '').trim().toLowerCase();
  if (!clean) return false;
  // In 1-on-1 chats with the Official Account, reply to common menu taps/queries
  if (/^(menu|lunch|today|uzumasa|uzumaza|kameoka|uzumasa en|uzumasa ja|kameoka en|kameoka ja|メニュー|今日|学食|太秦|亀岡)/i.test(clean)) {
    return true;
  }
  // In group chats, only reply to explicit `!menu` / `/menu` commands so normal student chat isn't spammed
  if (!isDirectChat) {
    return /^[!/](menu|lunch|uzumasa|kameoka|太秦|亀岡|学食)/i.test(clean);
  }
  return false;
}

function buildNotCachedReply(slotKey) {
  const meta = linePublisher.LINE_SLOTS[slotKey] || linePublisher.LINE_SLOTS.UZUMASA_EN;
  if (meta.lang === 'ja') {
    const jpCampus = meta.campus === 'Kameoka' ? '亀岡キャンパス' : '太秦キャンパス';
    return `📭 本日の${jpCampus}の学食メニューはまだ届いていません（平日 6:00 AM 頃に更新されます）。`;
  }
  return `📭 No cached menu for ${meta.label} yet (menus update around 6:00 AM JST on weekdays).`;
}

function resolveAccountForRoute(pathname, rawBody, signatureHeader) {
  const cfg = linePublisher.getConfig();
  const slugMatch = pathname.match(/^\/webhook\/([A-Za-z_-]+)$/i);
  if (slugMatch) {
    const slotKey = linePublisher.normaliseSlotKey(slugMatch[1]);
    const target = cfg.targets.find((t) => t.slotKey === slotKey);
    if (target) return target;
  }

  // Match by channelSecret signature when multiple Official Accounts share `/webhook`
  if (signatureHeader) {
    for (const target of cfg.targets) {
      if (target.channelSecret && linePublisher.verifyWebhookSignature(rawBody, signatureHeader, target.channelSecret)) {
        return target;
      }
    }
  }

  return cfg.targets[0] || null;
}

async function handleWebhookEvents(events, targetAccount, cacheFile) {
  for (const ev of events) {
    const src = ev?.source || {};
    if (src.type === 'group' && src.groupId) {
      console.log(`\n📢 [LINE Webhook] Activity in LINE Group ID: ${src.groupId}`);
      console.log(`   👉 Paste into .env if using Group Push: LINE_TARGET_ID_${targetAccount?.slotKey || 'UZUMASA_EN'}=${src.groupId}\n`);
    } else if (src.type === 'room' && src.roomId) {
      console.log(`\n📢 [LINE Webhook] Activity in LINE Room ID: ${src.roomId}\n`);
    }

    if (!ev?.replyToken || !targetAccount?.accessToken) continue;

    let requestedSlot = null;
    const isDirect = src.type === 'user';

    if (ev.type === 'postback' && ev.postback?.data) {
      requestedSlot = resolveRequestedSlot(ev.postback.data, targetAccount.slotKey);
    } else if (ev.type === 'message' && ev.message?.type === 'text') {
      const text = ev.message.text || '';
      if (text.trim().toLowerCase() === '!groupid' || text.trim().toLowerCase() === '/groupid') {
        const idInfo = src.groupId || src.roomId || src.userId || 'unknown';
        await linePublisher.replyText(targetAccount.accessToken, ev.replyToken, `🆔 LINE Chat ID: ${idInfo}`);
        continue;
      }
      if (isMenuTriggerKeyword(text, isDirect)) {
        const stripped = text.replace(/^[!/]/, '');
        requestedSlot = resolveRequestedSlot(stripped, targetAccount.slotKey);
      }
    }

    if (requestedSlot) {
      const cached = getCachedSlotMenu(requestedSlot, cacheFile);
      const replyBody = cached?.text || buildNotCachedReply(requestedSlot);
      try {
        await linePublisher.replyText(targetAccount.accessToken, ev.replyToken, replyBody);
        logger.info(`💬 [LINE Webhook] Replied with ${requestedSlot} menu (0 quota used)`);
      } catch (err) {
        logger.error(`❌ [LINE Webhook] Reply failed for ${requestedSlot}: ${err.message}`);
      }
    }
  }
}

function createWebhookServer(options = {}) {
  const cacheFile = options.cacheFile;

  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      const body = JSON.stringify({ ok: true, service: 'line-webhook', slots: linePublisher.getConfig().targets.map((t) => t.slotKey) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    if (req.method !== 'POST' || !pathname.startsWith('/webhook')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks);
      const sig = req.headers['x-line-signature'];
      const account = resolveAccountForRoute(pathname, rawBody, sig);

      if (account?.channelSecret && !linePublisher.verifyWebhookSignature(rawBody, sig, account.channelSecret)) {
        logger.warn(`🔒 [LINE Webhook] Invalid X-Line-Signature on ${pathname}`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid signature' }));
        return;
      }

      let parsed = {};
      try {
        parsed = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));

      if (Array.isArray(parsed.events) && parsed.events.length > 0) {
        await handleWebhookEvents(parsed.events, account, cacheFile);
      }
    });
  });
}

if (require.main === module) {
  const srv = createWebhookServer();
  srv.listen(PORT, () => {
    logger.info(`💬 LINE Webhook Server listening on http://localhost:${PORT}/webhook`);
  });
}

module.exports = {
  createWebhookServer,
  resolveRequestedSlot,
  isMenuTriggerKeyword,
};
