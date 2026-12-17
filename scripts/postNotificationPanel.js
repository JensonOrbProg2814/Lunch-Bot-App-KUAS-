#!/usr/bin/env node
/**
 * scripts/postNotificationPanel.js
 *
 * One-shot CLI helper for the WhatsApp Bot to post (or force-repost with --force)
 * the 4-button Food Services Notification panel into channel 1583120404925513758.
 *
 * Usage:
 *   npm run foodservices:panel
 *   npm run foodservices:panel -- --force
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const { Client, GatewayIntentBits } = require('discord.js');
const { ensureNotificationPanelPosted } = require('../src/interactions/foodServicesNotifications');

async function main() {
  const token = (process.env.DISCORD_BOT_TOKEN || '').trim();
  if (!token) {
    console.error('❌ Missing DISCORD_BOT_TOKEN in .env');
    process.exit(1);
  }

  const force = process.argv.includes('--force') || process.argv.includes('-f');
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  await new Promise((resolve, reject) => {
    client.once('clientReady', resolve);
    client.once('error', reject);
    client.login(token).catch(reject);
  });

  try {
    const res = await ensureNotificationPanelPosted(client, { force });
    if (res.posted) {
      console.log(`✅ Posted Food Services Notification panel (message ID: ${res.messageId})`);
    } else {
      console.log(`ℹ️ Skipped posting panel (reason: ${res.reason}, existing ID: ${res.messageId || 'none'}). Pass --force to post a new one.`);
    }
  } finally {
    client.destroy();
  }
}

main().catch((err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
});
