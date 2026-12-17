const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const linePublisher = require('../src/publishers/linePublisher');
const lineRelay = require('../src/publishers/discordToLineRelay');
const { resolveRequestedSlot, isMenuTriggerKeyword } = require('../scripts/lineWebhookServer');

const LINE_ENV_KEYS = [
  'LINE_API_BASE_URL',
  'LINE_DELIVERY_MODE',
  'LINE_AUTO_FALLBACK_JA',
  'LINE_CHANNELS',
  'LINE_CHANNEL_ACCESS_TOKEN',
  'LINE_CHANNEL_SECRET',
  'LINE_TARGET_ID',
  'LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_EN',
  'LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_JA',
  'LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_EN',
  'LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_JA',
  'LINE_TARGET_ID_UZUMASA_EN',
  'LINE_TARGET_ID_UZUMASA_JA',
  'LINE_TARGET_ID_KAMEOKA_EN',
  'LINE_TARGET_ID_KAMEOKA_JA',
  'RELAY_DISCORD_CHANNEL_ID',
  'RELAY_DISCORD_CHANNEL_ID_UZUMASA_EN',
  'RELAY_DISCORD_CHANNEL_ID_UZUMASA_JA',
  'RELAY_DISCORD_CHANNEL_ID_KAMEOKA_EN',
  'RELAY_DISCORD_CHANNEL_ID_KAMEOKA_JA',
];

function withCleanLineEnv(fn) {
  const saved = {};
  for (const k of LINE_ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  const restore = () => {
    for (const k of LINE_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('normaliseSlotKey and slotKeyFor resolve all 4 English and Japanese slots', () => {
  assert.strictEqual(linePublisher.normaliseSlotKey('uzumasa-en'), 'UZUMASA_EN');
  assert.strictEqual(linePublisher.normaliseSlotKey('Uzumasa Japanese'), 'UZUMASA_JA');
  assert.strictEqual(linePublisher.normaliseSlotKey('kameoka_english'), 'KAMEOKA_EN');
  assert.strictEqual(linePublisher.normaliseSlotKey('kameoka-jp'), 'KAMEOKA_JA');
  assert.strictEqual(linePublisher.slotKeyFor('Uzumasa', 'en'), 'UZUMASA_EN');
  assert.strictEqual(linePublisher.slotKeyFor('Uzumasa', 'ja'), 'UZUMASA_JA');
  assert.strictEqual(linePublisher.slotKeyFor('Kameoka', 'en'), 'KAMEOKA_EN');
  assert.strictEqual(linePublisher.slotKeyFor('Kameoka', 'ja'), 'KAMEOKA_JA');
});

test('getConfig supports starting with Uzumasa EN + Kameoka EN and scaling to all 4 channels', () =>
  withCleanLineEnv(() => {
    process.env.LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_EN = 'tok_uzu_en';
    process.env.LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_EN = 'tok_kam_en';

    const enOnly = linePublisher.getConfig();
    assert.deepStrictEqual(
      enOnly.targets.map((t) => ({ slotKey: t.slotKey, mode: t.mode })),
      [
        { slotKey: 'UZUMASA_EN', mode: 'broadcast' },
        { slotKey: 'KAMEOKA_EN', mode: 'broadcast' },
      ]
    );

    process.env.LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_JA = 'tok_uzu_ja';
    process.env.LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_JA = 'tok_kam_ja';

    const allFour = linePublisher.getConfig();
    assert.strictEqual(allFour.targets.length, 4);
    assert.deepStrictEqual(
      allFour.targets.map((t) => t.slotKey),
      ['UZUMASA_EN', 'UZUMASA_JA', 'KAMEOKA_EN', 'KAMEOKA_JA']
    );
  }));

test('getConfig supports 1 shared LINE Official Account pushing to 4 separate LINE Group Chats', () =>
  withCleanLineEnv(() => {
    process.env.LINE_CHANNEL_ACCESS_TOKEN = 'shared_oa_token';
    process.env.LINE_TARGET_ID_UZUMASA_EN = 'C11111111111111111111111111111111';
    process.env.LINE_TARGET_ID_UZUMASA_JA = 'C22222222222222222222222222222222';
    process.env.LINE_TARGET_ID_KAMEOKA_EN = 'C33333333333333333333333333333333';
    process.env.LINE_TARGET_ID_KAMEOKA_JA = 'C44444444444444444444444444444444';

    const cfg = linePublisher.getConfig();
    assert.strictEqual(cfg.targets.length, 4);
    for (const t of cfg.targets) {
      assert.strictEqual(t.mode, 'push');
      assert.strictEqual(t.accessToken, 'shared_oa_token');
      assert.strictEqual(t.targetIds.length, 1);
    }
  }));

test('parseMenuHeader detects English and Japanese headers and channel-pinned slots', () =>
  withCleanLineEnv(() => {
    const enHeader = lineRelay.parseMenuHeader(
      '<@&12345>\n# Uzumasa Campus — Thursday, 2026-12-17\n\n## 🍱 Set Meals  ·  ¥260'
    );
    assert.strictEqual(enHeader.slotKey, 'UZUMASA_EN');
    assert.strictEqual(enHeader.campus, 'Uzumasa');
    assert.strictEqual(enHeader.lang, 'en');
    assert.strictEqual(enHeader.menuDate, '2026-12-17');

    const jaHeader = lineRelay.parseMenuHeader(
      '# 亀岡キャンパス — 2026年12月17日 (木)\n\n## 🍱 定食  ·  ¥330'
    );
    assert.strictEqual(jaHeader.slotKey, 'KAMEOKA_JA');
    assert.strictEqual(jaHeader.campus, 'Kameoka');
    assert.strictEqual(jaHeader.lang, 'ja');
    assert.strictEqual(jaHeader.menuDate, '2026-12-17');

    process.env.RELAY_DISCORD_CHANNEL_ID_UZUMASA_JA = '999888777';
    const pinnedJa = lineRelay.parseMenuHeader(
      '# Uzumasa Campus — Thursday, 2026-12-17\n\n## 🍱 定食セット',
      { channelId: '999888777' }
    );
    assert.strictEqual(pinnedJa.slotKey, 'UZUMASA_JA');
    assert.strictEqual(pinnedJa.lang, 'ja');
  }));

test('convertDiscordMenuToLine strips Discord markdown and formats clean LINE text', () => {
  const discordChunk = [
    '<@&999111>',
    '# Uzumasa Campus — Thursday, 2026-12-17',
    '',
    '⚠️ *If you have any food allergies, please cross-check the allergens.*',
    '',
    '## 🍱 Set Meals  ·  ¥260 (+ 1 side/salad)',
    '**— Campus Lunch (1) —**',
    '> 🥘 **Chicken Nanban** ⭐ 4.8 *(22)*',
    '> 📊 645 kcal  ·  Protein 26.4g',
    '> ⚠️ *Egg, Milk, Wheat*',
    '',
    '━━━━━━━━━━━━━━━━━━━━━━',
    '🎫 Tickets from **10:00 AM**  ·  🕚 Open **11:00 AM – 2:00 PM**',
    '',
    '## **Tap below to rate the menu**',
  ].join('\n');

  const lineText = lineRelay.convertDiscordMenuToLine(discordChunk);
  assert.doesNotMatch(lineText, /<@&/);
  assert.doesNotMatch(lineText, /Tap below to rate/);
  assert.doesNotMatch(lineText, /\*\*/);
  assert.doesNotMatch(lineText, /^>/m);
  assert.match(lineText, /🍽️ Uzumasa Campus — Thursday, 2026-12-17/);
  assert.match(lineText, /【Campus Lunch \(1\)】/);
  assert.match(lineText, /🥘 Chicken Nanban ⭐ 4\.8 \(22\)/);
  assert.match(lineText, /Tickets from 10:00 AM/);

  const jaFallback = lineRelay.translateLineMenuToJapaneseFallback(lineText);
  assert.match(jaFallback, /太秦キャンパス 学食メニュー — 2026-12-17 \(木\)/);
  assert.match(jaFallback, /【日替わりランチ①】/);
  assert.match(jaFallback, /卵, 乳, 小麦/);
});

test('deliverToSlot, getQuota, verifyWebhookSignature, and live Discord → LINE relay work end-to-end', async () => {
  const requests = [];
  const mockLineServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        retryKey: req.headers['x-line-retry-key'],
        body: bodyStr ? JSON.parse(bodyStr) : null,
      });

      if (req.url === '/v2/bot/message/quota') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'limited', value: 200 }));
        return;
      }
      if (req.url === '/v2/bot/message/quota/consumption') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totalUsage: 18 }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sentMessages: [{ id: '1' }] }));
    });
  });

  await new Promise((resolve) => mockLineServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockLineServer.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-relay-test-'));
  const stateFile = path.join(tmpDir, 'state.json');
  const cacheFile = path.join(tmpDir, 'cache.json');

  try {
    await withCleanLineEnv(async () => {
      process.env.LINE_API_BASE_URL = `http://127.0.0.1:${port}`;
      process.env.LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_EN = 'tok_uzu_en';
      process.env.LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_EN = 'tok_kam_en';
      process.env.LINE_TARGET_ID_KAMEOKA_EN = 'C99999999999999999999999999999999';

      const quota = await linePublisher.getQuota('tok_uzu_en');
      assert.deepStrictEqual(quota, { type: 'limited', limit: 200, used: 18, remaining: 182 });

      const secret = 'test_channel_secret';
      const payload = '{"events":[]}';
      const validSig = crypto.createHmac('sha256', secret).update(payload).digest('base64');
      assert.strictEqual(linePublisher.verifyWebhookSignature(payload, validSig, secret), true);
      assert.strictEqual(linePublisher.verifyWebhookSignature(payload, 'bad_sig', secret), false);

      const client = Object.assign(new EventEmitter(), {
        user: { id: 'relay-bot' },
      });
      const relayedEvents = [];
      const detach = lineRelay.attachLineRelayListener(client, {
        stateFile,
        cacheFile,
        chunkWaitMs: 30,
        onRelayed: (info) => relayedEvents.push(info),
      });

      let reacted = false;
      client.emit('messageCreate', {
        id: 'm1',
        channelId: 'ch-uzumasa',
        author: { id: 'lunch-bot', bot: true },
        content:
          '# Uzumasa Campus — Thursday, 2026-12-17\n\n## 🍱 Set Meals  ·  ¥260\n> 🥘 **Chicken Nanban**\n\n━━━━━━━━━━━━━━━━━━━━━━\n🎫 Tickets from **10:00 AM**',
        react: async () => { reacted = true; },
      });

      client.emit('messageCreate', {
        id: 'm2',
        channelId: 'ch-kameoka',
        author: { id: 'lunch-bot', bot: true },
        content:
          '# Kameoka Campus — Thursday, 2026-12-17\n\n## 🍱 Set Meals  ·  ¥330\n> 🍱 **Pork Tonkatsu**\n\n━━━━━━━━━━━━━━━━━━━━━━\n🎫 Tickets from **10:00 AM**',
        react: async () => {},
      });

      await new Promise((r) => setTimeout(r, 80));
      detach();

      assert.strictEqual(reacted, true);
      assert.strictEqual(relayedEvents.length, 2);

      const broadcastReq = requests.find((r) => r.url === '/v2/bot/message/broadcast');
      assert.ok(broadcastReq, 'Uzumasa EN should use broadcast');
      assert.strictEqual(broadcastReq.auth, 'Bearer tok_uzu_en');
      assert.ok(broadcastReq.retryKey);
      assert.match(broadcastReq.body.messages[0].text, /Chicken Nanban/);

      const pushReq = requests.find((r) => r.url === '/v2/bot/message/push');
      assert.ok(pushReq, 'Kameoka EN with target ID should use push');
      assert.strictEqual(pushReq.auth, 'Bearer tok_kam_en');
      assert.strictEqual(pushReq.body.to, 'C99999999999999999999999999999999');
      assert.match(pushReq.body.messages[0].text, /Pork Tonkatsu/);

      const cachedUzu = lineRelay.getCachedSlotMenu('UZUMASA_EN', cacheFile);
      assert.strictEqual(cachedUzu.menuDate, '2026-12-17');
      assert.match(cachedUzu.text, /Chicken Nanban/);
    });
  } finally {
    mockLineServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('webhook keyword and Rich Menu postback routing picks the right 4-channel slot', () => {
  assert.strictEqual(resolveRequestedSlot('slot=KAMEOKA_JA'), 'KAMEOKA_JA');
  assert.strictEqual(resolveRequestedSlot('Uzumasa EN'), 'UZUMASA_EN');
  assert.strictEqual(resolveRequestedSlot('太秦 メニュー'), 'UZUMASA_JA');
  assert.strictEqual(resolveRequestedSlot('Kameoka'), 'KAMEOKA_EN');
  assert.strictEqual(resolveRequestedSlot('亀岡'), 'KAMEOKA_JA');
  assert.strictEqual(isMenuTriggerKeyword('menu', true), true);
  assert.strictEqual(isMenuTriggerKeyword('random chat message', false), false);
  assert.strictEqual(isMenuTriggerKeyword('!menu', false), true);
});
