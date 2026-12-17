#!/usr/bin/env node
/**
 * scripts/relayLatestToLine.js
 *
 * One-shot CLI command: logs into Discord, scans watched/discovered Discord
 * menu channels for the latest posts matching your configured LINE channels
 * (`UZUMASA_EN`, `UZUMASA_JA`, `KAMEOKA_EN`, `KAMEOKA_JA`), formats them for
 * LINE, and delivers them immediately.
 *
 * Usage:
 *   npm run line:relay:latest
 *   npm run line:relay:latest -- --force
 *   npm run line:relay:latest -- --slot UZUMASA_EN --dry-run
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const { Client, GatewayIntentBits } = require('discord.js');
const linePublisher = require('../src/publishers/linePublisher');
const {
  extractLatestMenuForSlot,
  convertDiscordMenuToLine,
  translateLineMenuToJapaneseFallback,
  wasSlotRelayed,
  markSlotRelayed,
  cacheSlotMenu,
  discoverLineCandidateChannelIds,
} = require('../src/publishers/discordToLineRelay');

function parseArgs(argv) {
  const opts = { force: false, dryRun: false, slot: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force' || arg === '-f') opts.force = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--slot' && argv[i + 1]) opts.slot = argv[++i];
    else if (arg.startsWith('--slot=')) opts.slot = arg.slice('--slot='.length);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!process.env.DISCORD_BOT_TOKEN) {
    console.error('❌ Missing DISCORD_BOT_TOKEN in .env');
    process.exit(1);
  }

  const cfg = linePublisher.getConfig();
  let targets = cfg.targets;

  if (opts.slot && opts.slot.toLowerCase() !== 'all') {
    const norm = linePublisher.normaliseSlotKey(opts.slot);
    if (!norm) {
      console.error(`❌ Unknown --slot "${opts.slot}"`);
      process.exit(1);
    }
    const existing = targets.find((t) => t.slotKey === norm);
    targets = existing
      ? [existing]
      : opts.dryRun
        ? [{ slotKey: norm, ...linePublisher.LINE_SLOTS[norm], mode: 'dry-run' }]
        : [];
  }

  if (targets.length === 0) {
    console.error('❌ No matching LINE channel targets configured in .env');
    process.exit(1);
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  await new Promise((resolve, reject) => {
    client.once('clientReady', resolve);
    client.once('error', reject);
    client.login(process.env.DISCORD_BOT_TOKEN).catch(reject);
  });

  try {
    for (const target of targets) {
      const candidateIds = discoverLineCandidateChannelIds(client, target.slotKey);
      let found = null;

      for (const channelId of candidateIds) {
        const ch = await client.channels.fetch(channelId).catch(() => null);
        if (!ch?.messages) continue;
        const fetched = await ch.messages.fetch({ limit: 35 }).catch(() => null);
        if (!fetched) continue;

        const match = extractLatestMenuForSlot([...fetched.values()], target.slotKey, {
          channelId,
          channelName: ch.name || null,
          allowEnglishFallbackForJa: cfg.autoFallbackJa,
        });
        if (match) {
          found = match;
          break;
        }
      }

      if (!found) {
        console.warn(`⚠️  [${target.slotKey}] No matching Discord menu post found in watched/discovered channels.`);
        continue;
      }

      const baseLineText = convertDiscordMenuToLine(found.chunks);
      const finalText = found.isFallbackTranslation
        ? translateLineMenuToJapaneseFallback(baseLineText)
        : baseLineText;

      if (opts.dryRun) {
        console.log(`\n=== DRY RUN [${target.slotKey}] (${found.header.menuDate}) ===\n${finalText}`);
        continue;
      }

      if (!opts.force && wasSlotRelayed(target.slotKey, found.header.menuDate)) {
        console.log(`⏭️  [${target.slotKey}] ${found.header.menuDate} already relayed (pass --force to re-send).`);
        continue;
      }

      cacheSlotMenu(target.slotKey, found.header.menuDate, finalText);
      const res = await linePublisher.deliverToSlot(target, finalText);
      markSlotRelayed(target.slotKey, found.header.menuDate, found.messageId);
      console.log(`✅ [${target.slotKey}] Sent ${target.label} menu (${found.header.menuDate}) via LINE (${res.mode})!`);
    }
  } finally {
    client.destroy();
  }
}

main().catch((err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
});
