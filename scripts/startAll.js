#!/usr/bin/env node
/**
 * scripts/startAll.js
 *
 * All-in-one managed launcher:
 *   - If pivoted to LINE (`LINE_CHANNEL_ACCESS_TOKEN*` configured, or `--line-only`):
 *     Starts the Discord → LINE Relay (`src/relay.js`) + optional Free-Reply
 *     LINE Webhook Server (`scripts/lineWebhookServer.js`) — NO WAHA needed!
 *   - If WhatsApp is also configured (and `--line-only` is not passed):
 *     Also starts the local Zero-Docker WAHA gateway (`scripts/localWahaServer.js`).
 */

const { spawn } = require('child_process');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const linePublisher = require('../src/publishers/linePublisher');
const whatsappPublisher = require('../src/publishers/whatsappPublisher');

const ROOT = path.resolve(__dirname, '..');
const lineOnlyFlag =
  process.argv.includes('--line-only') ||
  (process.env.RELAY_PLATFORMS || '').trim().toLowerCase() === 'line';

const hasFoodTruck =
  process.env.FOOD_TRUCK_ENABLED !== 'false' &&
  Boolean(process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN || process.env.FOOD_TRUCK_ENABLED === 'true');

const hasLine = linePublisher.isConfigured();
const hasWhatsapp =
  !lineOnlyFlag &&
  Boolean(
    hasFoodTruck ||
      process.env.WHATSAPP_CHANNEL_ID ||
      process.env.WHATSAPP_CHANNEL_ID_UZUMASA ||
      process.env.WHATSAPP_CHANNEL_ID_KAMEOKA ||
      whatsappPublisher.isConfigured()
  );
const enableLineWebhook =
  hasLine &&
  (process.env.LINE_WEBHOOK_ENABLED === 'true' ||
    linePublisher.getConfig().deliveryMode === 'reply_only');

let shuttingDown = false;
const children = new Set();

function launchManaged(label, scriptRelPath, extraArgs = [], delayMs = 0) {
  setTimeout(() => {
    if (shuttingDown) return;

    const scriptPath = path.join(ROOT, scriptRelPath);
    console.log(`▶️  [${label}] Starting (${scriptRelPath})...`);

    const child = spawn(process.execPath, [scriptPath, ...extraArgs], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });

    children.add(child);

    child.on('exit', (code, signal) => {
      children.delete(child);
      if (shuttingDown) return;
      console.warn(`⚠️ [${label}] Exited (code=${code}, signal=${signal}). Restarting in 5 seconds...`);
      launchManaged(label, scriptRelPath, extraArgs, 5000);
    });
  }, delayMs);
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n📴 Stopping Lunch & Food Truck Bot services...');
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

const bannerTitle =
  hasLine && hasWhatsapp
    ? '🍱 Lunch & Food Truck Bot — LINE + WhatsApp + Discord'
    : hasLine || lineOnlyFlag
      ? '💚 Lunch Bot — LINE Multi-Channel Discord Relay (No WAHA Needed)'
      : '🍱🚚 Lunch & Food Truck Bot — All-in-One WhatsApp + Discord';

console.log('============================================================');
console.log(bannerTitle);
console.log('============================================================');

if (hasWhatsapp) {
  launchManaged('WAHA', 'scripts/localWahaServer.js', [], 0);
}
if (enableLineWebhook) {
  launchManaged('LINE-WEBHOOK', 'scripts/lineWebhookServer.js', [], 0);
}

const relayArgs = lineOnlyFlag ? ['--line-only'] : [];
launchManaged('RELAY', 'src/relay.js', relayArgs, hasWhatsapp ? 3000 : 0);

if (hasFoodTruck) {
  launchManaged('FOOD-TRUCK', 'src/foodTruckService.js', [], hasWhatsapp ? 4500 : 500);
}
