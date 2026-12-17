#!/usr/bin/env node
/**
 * scripts/lineSetup.js
 *
 * CLI helper for verifying and configuring your 4 LINE channels:
 *   - UZUMASA_EN  (Uzumasa English)
 *   - UZUMASA_JA  (Uzumasa Japanese / 太秦キャンパス)
 *   - KAMEOKA_EN  (Kameoka English)
 *   - KAMEOKA_JA  (Kameoka Japanese / 亀岡キャンパス)
 *
 * Commands:
 *   npm run line:status     — Check each configured LINE Official Account & monthly free message quota
 *   npm run line:richmenu   — Create & set a 1-tap Rich Menu on your LINE Official Account(s) (0-quota replies)
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const zlib = require('zlib');
const linePublisher = require('../src/publishers/linePublisher');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generate a lightweight, valid 1200x405 4-quadrant PNG in pure Node.js
 * (`zlib.deflateSync`) for LINE Rich Menu uploads with zero external libraries.
 */
function buildRichMenuPng(width = 1200, height = 405, fourGrid = true) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB color

  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);

  const colors = fourGrid
    ? [
        [23, 107, 74],  // Top-left: Uzumasa EN (KUAS emerald)
        [19, 86, 60],   // Top-right: Uzumasa JA
        [29, 98, 168],  // Bottom-left: Kameoka EN (blue)
        [23, 78, 136],  // Bottom-right: Kameoka JA
      ]
    : [
        [23, 107, 74],
        [23, 107, 74],
        [23, 107, 74],
        [23, 107, 74],
      ];

  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowLen;
    raw[rowOffset] = 0; // PNG filter type 0
    const isBottom = fourGrid && y >= Math.floor(height / 2);
    const isDividerY = fourGrid && Math.abs(y - Math.floor(height / 2)) <= 2;

    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 3;
      const isRight = fourGrid && x >= Math.floor(width / 2);
      const isDividerX = fourGrid && Math.abs(x - Math.floor(width / 2)) <= 2;

      if (isDividerX || isDividerY) {
        raw[px] = 240;
        raw[px + 1] = 242;
        raw[px + 2] = 240;
      } else {
        const c = colors[(isBottom ? 2 : 0) + (isRight ? 1 : 0)];
        raw[px] = c[0];
        raw[px + 1] = c[1];
        raw[px + 2] = c[2];
      }
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function cmdStatus() {
  const cfg = linePublisher.getConfig();
  if (cfg.targets.length === 0) {
    console.log('⚠️  No LINE channels are configured in .env yet!\n');
    console.log('Quick setup in .env (for 4 separate LINE Official Accounts — or start with just UZUMASA_EN & KAMEOKA_EN):');
    console.log('  LINE_CHANNELS=UZUMASA_EN,KAMEOKA_EN,UZUMASA_JA,KAMEOKA_JA');
    console.log('  LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_EN=your_token_1');
    console.log('  LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_EN=your_token_2');
    console.log('  LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_JA=your_token_3');
    console.log('  LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_JA=your_token_4');
    console.log('\n(Get each Channel Access Token free at https://manager.line.biz/ → Settings → Messaging API)');
    process.exit(1);
  }

  console.log(`🔍 Checking ${cfg.targets.length} configured LINE channel(s)...\n`);

  for (const target of cfg.targets) {
    try {
      const [info, quota] = await Promise.all([
        linePublisher.getBotInfo(target.accessToken),
        linePublisher.getQuota(target.accessToken).catch(() => null),
      ]);

      const quotaStr =
        quota && quota.limit !== null
          ? `${quota.used} / ${quota.limit} push msgs used (${quota.remaining} left this month)`
          : quota
            ? `${quota.used} push msgs used`
            : 'unavailable';

      const destStr =
        target.mode === 'push'
          ? `Group/Chat Push → ${target.targetIds.join(', ')}`
          : target.mode === 'reply_only'
            ? 'Reply-Only Cache (0 monthly quota used)'
            : 'Broadcast to all followers';

      console.log(`✅ [${target.slotKey}] ${target.label}`);
      console.log(`   Official Account : ${info.displayName || '(unnamed)'} (${info.basicId || info.userId || ''})`);
      console.log(`   Delivery Mode    : ${destStr}`);
      console.log(`   Monthly Quota    : ${quotaStr}\n`);
    } catch (err) {
      console.error(`❌ [${target.slotKey}] ${target.label} FAILED: ${err.message}\n`);
    }
  }
}

async function cmdRichMenu() {
  const cfg = linePublisher.getConfig();
  if (cfg.targets.length === 0) {
    console.error('❌ Configure at least one LINE_CHANNEL_ACCESS_TOKEN in .env first.');
    process.exit(1);
  }

  // Deduplicate tokens in case 1 Official Account serves all 4 slots
  const uniqueTokens = new Map();
  for (const t of cfg.targets) {
    if (!uniqueTokens.has(t.accessToken)) uniqueTokens.set(t.accessToken, []);
    uniqueTokens.get(t.accessToken).push(t);
  }

  for (const [accessToken, slots] of uniqueTokens.entries()) {
    const isShared4 = slots.length > 1;
    const width = 1200;
    const height = 405;
    const halfW = 600;
    const halfH = 202;

    const menuSpec = isShared4
      ? {
          size: { width, height },
          selected: true,
          name: 'KUAS Cafeteria 4-Channel Menu',
          chatBarText: '🍱 Lunch / 学食',
          areas: [
            {
              bounds: { x: 0, y: 0, width: halfW, height: halfH },
              action: { type: 'postback', label: 'Uzumasa EN', data: 'slot=UZUMASA_EN', displayText: 'Uzumasa Menu (EN)' },
            },
            {
              bounds: { x: halfW, y: 0, width: halfW, height: halfH },
              action: { type: 'postback', label: '太秦 (日本語)', data: 'slot=UZUMASA_JA', displayText: '太秦キャンパス 学食メニュー' },
            },
            {
              bounds: { x: 0, y: halfH, width: halfW, height: height - halfH },
              action: { type: 'postback', label: 'Kameoka EN', data: 'slot=KAMEOKA_EN', displayText: 'Kameoka Menu (EN)' },
            },
            {
              bounds: { x: halfW, y: halfH, width: halfW, height: height - halfH },
              action: { type: 'postback', label: '亀岡 (日本語)', data: 'slot=KAMEOKA_JA', displayText: '亀岡キャンパス 学食メニュー' },
            },
          ],
        }
      : {
          size: { width, height },
          selected: true,
          name: `KUAS Lunch — ${slots[0].label}`,
          chatBarText: slots[0].lang === 'ja' ? '🍱 今日のメニュー' : "🍱 Today's Menu",
          areas: [
            {
              bounds: { x: 0, y: 0, width, height },
              action: {
                type: 'postback',
                label: slots[0].label,
                data: `slot=${slots[0].slotKey}`,
                displayText: slots[0].lang === 'ja' ? '今日の学食メニュー' : "Today's Lunch Menu",
              },
            },
          ],
        };

    console.log(`Creating Rich Menu for ${slots.map((s) => s.slotKey).join(', ')}...`);
    const created = await linePublisher.requestLine('POST', '/v2/bot/richmenu', menuSpec, { accessToken });
    const richMenuId = created.richMenuId;

    const png = buildRichMenuPng(width, height, isShared4);
    await linePublisher.requestLine(
      'POST',
      `/v2/bot/richmenu/${encodeURIComponent(richMenuId)}/content`,
      png,
      {
        accessToken,
        apiBaseUrl: linePublisher.LINE_DATA_API_BASE,
        contentType: 'image/png',
      }
    );

    await linePublisher.requestLine(
      'POST',
      `/v2/bot/user/all/richmenu/${encodeURIComponent(richMenuId)}`,
      null,
      { accessToken }
    );

    console.log(`✅ Activated Rich Menu (${richMenuId}) for ${slots.map((s) => s.label).join(', ')}!`);
  }
}

async function main() {
  const sub = (process.argv[2] || 'status').toLowerCase();
  if (sub === 'status') {
    await cmdStatus();
  } else if (sub === 'richmenu') {
    await cmdRichMenu();
  } else {
    console.error(`Unknown subcommand "${sub}". Expected: status | richmenu`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
});
