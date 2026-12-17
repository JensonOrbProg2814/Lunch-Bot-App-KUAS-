#!/usr/bin/env node
/**
 * scripts/publishLineNow.js
 *
 * Test-publishes sample or formatted menus directly to your configured LINE
 * channel(s) (`UZUMASA_EN`, `UZUMASA_JA`, `KAMEOKA_EN`, `KAMEOKA_JA`).
 *
 * Usage:
 *   npm run line:publish -- --sample --dry-run
 *   npm run line:publish -- --sample --slot UZUMASA_EN
 *   npm run line:publish -- --sample --slot KAMEOKA_EN
 *   npm run line:publish -- --sample --slot all
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const linePublisher = require('../src/publishers/linePublisher');
const {
  convertDiscordMenuToLine,
  translateLineMenuToJapaneseFallback,
  cacheSlotMenu,
} = require('../src/publishers/discordToLineRelay');
const { formatMenuMessage } = require('../src/utils/formatMenu');
const { todayCampus } = require('../src/utils/campusDate');

const SAMPLE_ITEMS = {
  Uzumasa: [
    {
      campus: 'Uzumasa',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Set Meals',
      subcategory: 'Campus Lunch (1)',
      dish_name: 'Chicken Nanban with Tartar Sauce',
      calories: 645,
      protein: 26.4,
      fat: 24.1,
      sodium: 2.8,
      allergens: 'Egg, Milk, Wheat, Chicken, Soy',
      price: 430,
    },
    {
      campus: 'Uzumasa',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Set Meals',
      subcategory: 'Campus Lunch (2)',
      dish_name: 'Miso-Glazed Grilled Mackerel',
      calories: 540,
      protein: 23.0,
      fat: 18.5,
      sodium: 2.4,
      allergens: 'Mackerel, Soy, Wheat',
      price: 430,
    },
    {
      campus: 'Uzumasa',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Halal',
      subcategory: 'Halal',
      dish_name: 'Butter Chicken Curry & Rice',
      calories: 610,
      protein: 22.0,
      fat: 19.0,
      sodium: 2.2,
      allergens: 'Milk, Chicken',
      price: 400,
    },
    {
      campus: 'Uzumasa',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Noodles',
      subcategory: 'Ramen',
      dish_name: 'Tonkotsu Shoyu Ramen',
      calories: 490,
      protein: 17.5,
      fat: 14.2,
      sodium: 5.1,
      allergens: 'Egg, Wheat, Pork, Soy',
      price: 300,
    },
  ],
  Kameoka: [
    {
      campus: 'Kameoka',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Set',
      subcategory: 'A',
      dish_name: 'Pork Loin Tonkatsu Set',
      calories: 690,
      protein: 27.1,
      fat: 28.0,
      sodium: 2.6,
      allergens: 'Egg, Wheat, Pork, Soy',
      price: 500,
    },
    {
      campus: 'Kameoka',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Live Kitchen',
      subcategory: 'Live Kitchen',
      dish_name: 'Beef Yakiniku Donburi',
      calories: 730,
      protein: 25.0,
      fat: 26.5,
      sodium: 2.9,
      allergens: 'Wheat, Beef, Soy, Sesame',
      price: 500,
    },
    {
      campus: 'Kameoka',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Curry',
      subcategory: 'A',
      dish_name: 'Original Cafeteria Curry',
      calories: 640,
      protein: 16.0,
      fat: 18.2,
      sodium: 2.7,
      allergens: 'Wheat, Soy, Pork',
      price: 350,
    },
    {
      campus: 'Kameoka',
      menu_date: todayCampus(),
      day_name: 'Sample Day',
      category: 'Ramen',
      subcategory: 'Ramen',
      dish_name: 'Shoyu Ramen',
      calories: 495,
      protein: 18.0,
      fat: 13.5,
      sodium: 4.9,
      allergens: 'Egg, Wheat, Pork, Soy',
      price: 380,
    },
  ],
};

function parseArgs(argv) {
  const opts = { dryRun: false, slot: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--slot' && argv[i + 1]) opts.slot = argv[++i];
    else if (arg.startsWith('--slot=')) opts.slot = arg.slice('--slot='.length);
  }
  return opts;
}

function buildSampleLineText(slotMeta) {
  const items = SAMPLE_ITEMS[slotMeta.campus] || SAMPLE_ITEMS.Uzumasa;
  const discordChunks = formatMenuMessage(items, new Map(), slotMeta.campus);
  const enLine = convertDiscordMenuToLine(discordChunks);
  return slotMeta.lang === 'ja' ? translateLineMenuToJapaneseFallback(enLine) : enLine;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = linePublisher.getConfig();

  let slotKeys;
  if (opts.slot && opts.slot.toLowerCase() === 'all') {
    slotKeys = opts.dryRun && cfg.targets.length === 0
      ? linePublisher.ALL_SLOT_KEYS
      : cfg.targets.map((t) => t.slotKey);
  } else if (opts.slot) {
    const norm = linePublisher.normaliseSlotKey(opts.slot);
    if (!norm) {
      console.error(`❌ Unknown --slot "${opts.slot}". Expected one of: ${linePublisher.ALL_SLOT_KEYS.join(', ')}, all`);
      process.exit(1);
    }
    slotKeys = [norm];
  } else {
    slotKeys = cfg.targets.length > 0 ? cfg.targets.map((t) => t.slotKey) : ['UZUMASA_EN', 'KAMEOKA_EN'];
  }

  for (const key of slotKeys) {
    const meta = linePublisher.LINE_SLOTS[key];
    const text = buildSampleLineText(meta);

    if (opts.dryRun) {
      console.log(`\n==================== [${key}] ${meta.label} (${text.length} chars) ====================`);
      console.log(text);
      continue;
    }

    const target = cfg.targets.find((t) => t.slotKey === key);
    if (!target) {
      console.warn(`⚠️  Skipping ${key} — not configured in .env`);
      continue;
    }

    cacheSlotMenu(key, todayCampus(), text);
    const res = await linePublisher.deliverToSlot(target, text);
    console.log(`✅ Delivered sample ${meta.label} menu via LINE (${res.mode})!`);
  }
}

main().catch((err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
});
