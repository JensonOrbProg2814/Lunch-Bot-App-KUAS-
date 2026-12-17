#!/usr/bin/env node
/**
 * scripts/publishFoodTruckNow.js
 *
 * CLI publisher & preview tool for KUAS Food Trucks (Discord + WhatsApp).
 *
 * Flags:
 *   (default)                    — publish today's (JST) scheduled food trucks
 *   --date YYYY-MM-DD            — publish or preview a specific date (e.g. 2026-12-17)
 *   --campus Uzumasa|Kameoka|all — filter to a single campus
 *   --discord-only               — send only to Discord
 *   --whatsapp-only              — send only to WhatsApp
 *   --force                      — send even if already delivered today
 *   --dry-run                    — print formatted Discord & WhatsApp posts without sending
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const foodTruckPublisher = require('../src/publishers/foodTruckPublisher');
const { todayCampus } = require('../src/utils/campusDate');

function parseArgs(argv) {
  const opts = {
    date: null,
    campus: null,
    discord: true,
    whatsapp: true,
    force: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--date' || arg === '-d') && argv[i + 1]) opts.date = argv[++i];
    else if (arg.startsWith('--date=')) opts.date = arg.slice('--date='.length);
    else if ((arg === '--campus' || arg === '-c') && argv[i + 1]) opts.campus = argv[++i];
    else if (arg.startsWith('--campus=')) opts.campus = arg.slice('--campus='.length);
    else if (arg === '--discord-only') {
      opts.discord = true;
      opts.whatsapp = false;
    } else if (arg === '--whatsapp-only') {
      opts.discord = false;
      opts.whatsapp = true;
    } else if (arg === '--force' || arg === '-f') opts.force = true;
    else if (arg === '--dry-run') opts.dryRun = true;
  }

  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targetDate = opts.date || todayCampus();

  const summary = await foodTruckPublisher.publishFoodTrucksForDate({
    date: targetDate,
    campus: opts.campus,
    discord: opts.discord,
    whatsapp: opts.whatsapp,
    force: opts.force,
    dryRun: opts.dryRun,
  });

  if (summary.scheduled === 0) {
    console.log(`ℹ️  No food trucks scheduled on ${targetDate}${opts.campus ? ` (${opts.campus})` : ''}.`);
    return;
  }

  if (opts.dryRun) {
    for (const r of summary.results) {
      console.log(`\n==================== [${r.campus} · ${r.date}] DISCORD ====================`);
      console.log(r.discordText);
      console.log(`\n==================== [${r.campus} · ${r.date}] WHATSAPP ===================`);
      console.log(r.whatsappText);
    }
    return;
  }

  console.log(
    `✅ Food Truck publish summary (${summary.date}): ` +
      `Discord sent=${summary.discordSent}, WhatsApp sent=${summary.whatsappSent}, ` +
      `skipped=${summary.skipped}, failed=${summary.failed}`
  );
}

main().catch((err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
});
