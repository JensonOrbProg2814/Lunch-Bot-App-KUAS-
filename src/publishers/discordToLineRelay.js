/**
 * src/publishers/discordToLineRelay.js
 *
 * Independent Discord → LINE 4-Channel Relay:
 *   - UZUMASA_EN  (Uzumasa English)
 *   - UZUMASA_JA  (Uzumasa Japanese / 太秦キャンパス)
 *   - KAMEOKA_EN  (Kameoka English)
 *   - KAMEOKA_JA  (Kameoka Japanese / 亀岡キャンパス)
 *
 * Watches Discord menu channels, reassembles multi-chunk Discord posts, strips
 * Discord-only mentions and rating prompts, formats the menu cleanly for LINE
 * (no raw Markdown asterisks or `>` blockquotes), caches each slot's latest
 * menu for 0-quota Reply API lookups, and delivers to the matching LINE channel.
 */

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const linePublisher = require('./linePublisher');

const DEFAULT_LINE_STATE_FILE = path.resolve(__dirname, '..', '..', '.line-relay-state.json');
const DEFAULT_LINE_CACHE_FILE = path.resolve(__dirname, '..', '..', '.line-menu-cache.json');
const FOOTER_SEPARATOR = '━━━━━━━━━━━━━━━━━━━━━━';

// English header: `# Uzumasa Campus — Thursday, 2026-12-17`
const EN_HEADER_REGEX = /^#\s+(Uzumasa|Kameoka)\s+Campus\s+[—–-]\s*([^,\n]+),\s*(\d{4}-\d{2}-\d{2})/im;

// Japanese header variants:
//   `# 太秦キャンパス — 2026-12-17 (木)`
//   `# 太秦キャンパス — 木曜日, 2026-12-17`
//   `# 亀岡キャンパス — 2026年12月17日`
const JA_HEADER_REGEX = /^#\s*(太秦|亀岡)\s*(?:キャンパス|Campus)?[^\n]*?(\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月\d{1,2}日)/m;

/**
 * Strip leading Discord mentions (`<@&...>`) and interactive rating button prompts.
 *
 * @param {string} rawText
 * @returns {string}
 */
function stripDiscordArtifacts(rawText) {
  return String(rawText || '')
    .replace(/^(?:<@&?\d+>\s*)+/, '')
    .replace(/\n*##\s+\*\*Tap below to rate the menu\*\*\s*/gi, '\n')
    .replace(/\n*##\s+\*\*メニューを評価[^\n]*\*\*\s*/g, '\n')
    .trim();
}

function normaliseJaDate(rawDate) {
  const jpMatch = String(rawDate).match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
  if (!jpMatch) return rawDate.trim();
  return `${jpMatch[1]}-${jpMatch[2].padStart(2, '0')}-${jpMatch[3].padStart(2, '0')}`;
}

/**
 * Heuristic check for whether a menu body is written in Japanese (beyond the
 * standard bilingual allergy disclaimer that appears on English menus too).
 */
function hasJapaneseMenuBody(cleanedText) {
  // Remove the standing bilingual allergy line before checking for Japanese sections
  const withoutDisclaimer = cleanedText.replace(
    /\*?食物アレルギーをお持ちの方は[^\n]+\*?/g,
    ''
  );
  return /(?:定食|日替わり|カレー|麺類|ラーメン|うどん・そば|小鉢|サイド|ライブキッチン|太秦キャンパス|亀岡キャンパス)/.test(
    withoutDisclaimer
  );
}

/**
 * Resolve which slot (`UZUMASA_EN`, `UZUMASA_JA`, `KAMEOKA_EN`, `KAMEOKA_JA`)
 * an explicitly configured Discord channel ID is pinned to in `.env`.
 *
 * @param {string|null|undefined} channelId
 * @returns {string|null}
 */
function slotPinnedToDiscordChannel(channelId) {
  if (!channelId) return null;
  const id = String(channelId).trim();
  if (!id) return null;

  for (const slotKey of linePublisher.ALL_SLOT_KEYS) {
    const ids = (process.env[`RELAY_DISCORD_CHANNEL_ID_${slotKey}`] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.includes(id)) return slotKey;
  }
  return null;
}

/**
 * Parse a Discord message's opening chunk to detect campus, language (`en`|`ja`),
 * date (`YYYY-MM-DD`), and canonical 4-channel `slotKey`.
 *
 * @param {string} content
 * @param {{channelId?: string|null, channelName?: string|null}} [context]
 * @returns {{campus: string, lang: 'en'|'ja', dayName: string, menuDate: string, slotKey: string}|null}
 */
function parseMenuHeader(content, context = {}) {
  if (!content) return null;
  const cleaned = stripDiscordArtifacts(content);

  const pinnedSlot = slotPinnedToDiscordChannel(context.channelId);
  const chName = String(context.channelName || '').toLowerCase();
  const channelHintsJa = /(?:^|[-_])(ja|jp|jpn|japanese)(?:$|[-_])|日本語|太秦|亀岡|学食/.test(chName);

  // 1. Check Japanese header first (`# 太秦キャンパス ...` / `# 亀岡キャンパス ...`)
  const jaMatch = cleaned.match(JA_HEADER_REGEX);
  if (jaMatch) {
    const campus = jaMatch[1] === '亀岡' ? 'Kameoka' : 'Uzumasa';
    const menuDate = normaliseJaDate(jaMatch[2]);
    const slotKey = pinnedSlot || linePublisher.slotKeyFor(campus, 'ja');
    return {
      campus,
      lang: 'ja',
      dayName: '',
      menuDate,
      slotKey,
    };
  }

  // 2. Check standard `# Uzumasa Campus — Day, YYYY-MM-DD` header
  const enMatch = cleaned.match(EN_HEADER_REGEX);
  if (!enMatch) return null;

  const rawCampus = enMatch[1].trim().toLowerCase();
  const campus = rawCampus === 'kameoka' ? 'Kameoka' : 'Uzumasa';
  const dayName = enMatch[2].trim();
  const menuDate = enMatch[3].trim();

  let lang = 'en';
  if (pinnedSlot) {
    lang = linePublisher.LINE_SLOTS[pinnedSlot]?.lang || 'en';
  } else if (channelHintsJa || hasJapaneseMenuBody(cleaned)) {
    lang = 'ja';
  }

  const slotKey = pinnedSlot || linePublisher.slotKeyFor(campus, lang);
  return {
    campus,
    lang,
    dayName,
    menuDate,
    slotKey,
  };
}

/**
 * Convert one or more Discord menu chunks into clean, native-looking LINE text.
 * (LINE does not parse Markdown `**bold**`, `*italic*`, `#`, or `>` blockquotes.)
 *
 * @param {string|string[]} chunksOrText
 * @returns {string}
 */
function convertDiscordMenuToLine(chunksOrText) {
  const chunks = Array.isArray(chunksOrText) ? chunksOrText : [chunksOrText];
  const cleanedChunks = chunks.map((c) => stripDiscordArtifacts(c)).filter(Boolean);
  if (cleanedChunks.length === 0) return '';

  const combined = cleanedChunks.join('\n\n');

  const formatted = combined
    // Top-level `# Uzumasa Campus — Day, YYYY-MM-DD`
    .replace(/^#\s+(.+)$/gm, '🍽️ $1')
    // Category header `## 🍱 Set Meals  ·  ¥260`
    .replace(/^##\s+(.+)$/gm, '━━━━━━━━━━━━━━\n$1\n━━━━━━━━━━━━━━')
    // Subcategory `**— Campus Lunch (1) —**` or `**— Ramen  ·  ¥230 —**`
    .replace(/^\*\*—\s*(.+?)\s*—\*\*$/gm, '【$1】')
    // Quoted dish title line `> 🥘 **Chicken Nanban** ⭐ 4.8 *(22)*`
    .replace(/^>\s*([^\n*]+?)\*\*([^*]+)\*\*(.*)$/gm, (_m, prefix, dish, tail) => {
      const cleanTail = tail.replace(/\*([^*]+)\*/g, '$1');
      return `${prefix}${dish}${cleanTail}`;
    })
    // Quoted nutrition / allergen detail lines `> 📊 ...` or `> ⚠️ *Wheat*`
    .replace(/^>\s*(.+)$/gm, (_m, inner) => `   ${inner.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1')}`)
    // Remaining bold `**text**` -> `text`
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    // Remaining single-asterisk italics `*text*` -> `text`
    .replace(/(?<!\*)\*(?!\*)([^*\n]+)(?<!\*)\*(?!\*)/g, '$1')
    // Tidy excess blank lines
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return formatted;
}

/**
 * Optional structural fallback converter (`LINE_AUTO_FALLBACK_JA=true`) so
 * Japanese LINE channels (`UZUMASA_JA`, `KAMEOKA_JA`) can render Japanese
 * headers, categories, allergens, nutrition labels, and cafeteria notices even
 * before dedicated Japanese Discord channels are live.
 *
 * @param {string} lineText
 * @returns {string}
 */
function translateLineMenuToJapaneseFallback(lineText) {
  let out = String(lineText || '');

  // Remove the English half of the bilingual allergy disclaimer since Japanese is right below it
  out = out.replace(
    /⚠️ If you have any food allergies,[^\n]+\n(食物アレルギーをお持ちの方は[^\n]+)/,
    '⚠️ $1'
  );

  const replacements = [
    [/🍽️ Uzumasa Campus — ([^,\n]+), (\d{4}-\d{2}-\d{2})/g, '🍽️ 太秦キャンパス 学食メニュー — $2 ($1)'],
    [/🍽️ Kameoka Campus — ([^,\n]+), (\d{4}-\d{2}-\d{2})/g, '🍽️ 亀岡キャンパス 学食メニュー — $2 ($1)'],
    [/\(Monday\)/g, '(月)'],
    [/\(Tuesday\)/g, '(火)'],
    [/\(Wednesday\)/g, '(水)'],
    [/\(Thursday\)/g, '(木)'],
    [/\(Friday\)/g, '(金)'],
    [/\(Saturday\)/g, '(土)'],
    [/\(Sunday\)/g, '(日)'],
    [/🍱 Set Meals/g, '🍱 定食セット'],
    [/\(\+ 1 side\/salad\)/g, '(小鉢またはサラダ1品付き)'],
    [/🟢 Halal/g, '🟢 ハラル'],
    [/🍛 A La Carte/g, '🍛 アラカルト (単品)'],
    [/🍛 Curry Set/g, '🍛 カレーセット'],
    [/🍛 Curry/g, '🍛 カレー'],
    [/🍳 Live Kitchen/g, '🍳 ライブキッチン'],
    [/🍜 Noodles/g, '🍜 麺類'],
    [/🥗 Sides/g, '🥗 小鉢・サイドメニュー'],
    [/【Campus Lunch \(1\)([^】]*)】/g, '【日替わりランチ①$1】'],
    [/【Campus Lunch \(2\)([^】]*)】/g, '【日替わりランチ②$1】'],
    [/【Set A([^】]*)】/g, '【Aセット$1】'],
    [/【Set B([^】]*)】/g, '【Bセット$1】'],
    [/【Curry A([^】]*)】/g, '【カレーA$1】'],
    [/【Curry B([^】]*)】/g, '【カレーB$1】'],
    [/【Curry C([^】]*)】/g, '【カレーC$1】'],
    [/【Ramen([^】]*)】/g, '【ラーメン$1】'],
    [/【Udon and Soba([^】]*)】/g, '【うどん・そば$1】'],
    [/【Side Dish A([^】]*)】/g, '【小鉢A$1】'],
    [/【Side Dish B([^】]*)】/g, '【小鉢B$1】'],
    [/【Side Dish C([^】]*)】/g, '【小鉢C$1】'],
    [/【Side A([^】]*)】/g, '【小鉢A$1】'],
    [/【Side B([^】]*)】/g, '【小鉢B$1】'],
    [/【Side C([^】]*)】/g, '【小鉢C$1】'],
    [/【Salad([^】]*)】/g, '【サラダ$1】'],
    [/Protein /g, 'たんぱく質 '],
    [/Fat /g, '脂質 '],
    [/Sodium /g, '塩分 '],
    [
      /🎫 Tickets from ([^·]+?)\s*·\s*🕚 Open (.+)/g,
      '🎫 食券販売: $1〜  ·  🕚 営業時間: $2',
    ],
    [
      /Prices are part of a cafeteria discount campaign[^\n]+/g,
      '※表示価格は保護者会支援による学生割引価格です（教職員・一般の方は対象外）。',
    ],
    [
      /Main dishes carry a further ¥70 off under a Kyoto Prefecture subsidy campaign[^\n]+/g,
      '※主菜は京都府補助金キャンペーンによりさらに70円引きとなっています（学生限定／小鉢・ハラルは対象外）。',
    ],
  ];

  for (const [pattern, replacement] of replacements) {
    out = out.replace(pattern, replacement);
  }

  // Translate allergen keywords strictly on `   ⚠️ ...` allergen lines
  const allergenPairs = [
    [/\bEggs?\b/g, '卵'],
    [/\bMilk\b/g, '乳'],
    [/\bWheat\b/g, '小麦'],
    [/\bSoba\b/g, 'そば'],
    [/\bBuckwheat\b/g, 'そば'],
    [/\bPeanuts?\b/g, '落花生'],
    [/\bShrimp\b/g, 'えび'],
    [/\bCrab\b/g, 'かに'],
    [/\bChicken\b/g, '鶏肉'],
    [/\bPork\b/g, '豚肉'],
    [/\bBeef\b/g, '牛肉'],
    [/\bSoy(?:beans?)?\b/g, '大豆'],
    [/\bSesame\b/g, 'ごま'],
    [/\bMackerel\b/g, 'さば'],
    [/\bSalmon\b/g, 'さけ'],
    [/\bFish\b/g, '魚介'],
  ];

  out = out.replace(/^(\s*⚠️\s+)(.+)$/gm, (_line, prefix, rest) => {
    if (/食物アレルギー/.test(rest)) return `${prefix}${rest}`;
    let translated = rest;
    for (const [pat, rep] of allergenPairs) {
      translated = translated.replace(pat, rep);
    }
    return `${prefix}${translated}`;
  });

  return out;
}

/**
 * Extract the latest complete menu post matching a target slot (or campus)
 * from a newest-first array of Discord messages.
 *
 * @param {Array<object>} messagesNewestFirst
 * @param {string} targetSlotOrCampus e.g. 'UZUMASA_EN' or 'Uzumasa'
 * @param {{channelId?: string|null, channelName?: string|null, allowEnglishFallbackForJa?: boolean}} [context]
 */
function extractLatestMenuForSlot(messagesNewestFirst, targetSlotOrCampus, context = {}) {
  if (!Array.isArray(messagesNewestFirst) || messagesNewestFirst.length === 0) {
    return null;
  }

  const slotKey = linePublisher.normaliseSlotKey(targetSlotOrCampus);
  const slotMeta = slotKey ? linePublisher.LINE_SLOTS[slotKey] : null;
  const wantCampus = slotMeta ? slotMeta.campus : targetSlotOrCampus;
  const wantLang = slotMeta ? slotMeta.lang : null;

  const chronological = [...messagesNewestFirst].reverse();
  let latestExact = null;
  let latestFallbackEn = null;

  for (let i = 0; i < chronological.length; i++) {
    const msg = chronological[i];
    const header = parseMenuHeader(msg?.content, context);
    if (!header) continue;
    if (wantCampus && header.campus.toLowerCase() !== wantCampus.toLowerCase()) continue;

    const chunks = [msg.content];
    const authorId = msg.author?.id;
    const baseTime = msg.createdTimestamp || 0;

    for (let j = i + 1; j < chronological.length; j++) {
      const next = chronological[j];
      if (!next?.content) continue;
      if (parseMenuHeader(next.content, context)) break;
      if (authorId && next.author?.id && next.author.id !== authorId) continue;
      if (baseTime && next.createdTimestamp && next.createdTimestamp - baseTime > 60_000) break;

      chunks.push(next.content);
      if (next.content.includes(FOOTER_SEPARATOR)) break;
    }

    const entry = {
      header,
      chunks,
      messageId: msg.id || null,
      messageObj: msg,
      isFallbackTranslation: false,
    };

    if (!wantLang || header.lang === wantLang) {
      latestExact = entry;
    } else if (wantLang === 'ja' && header.lang === 'en' && context.allowEnglishFallbackForJa) {
      latestFallbackEn = { ...entry, isFallbackTranslation: true };
    }
  }

  return latestExact || latestFallbackEn;
}

// ── State & Reply Cache Helpers ──────────────────────────────────────────────

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeJsonFile(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    logger.warn(`Could not write ${path.basename(filePath)}: ${err.message}`);
  }
}

function wasSlotRelayed(slotKey, menuDate, stateFile = DEFAULT_LINE_STATE_FILE) {
  const state = readJsonFile(stateFile);
  return state[slotKey]?.menuDate === menuDate;
}

function markSlotRelayed(slotKey, menuDate, messageId = null, stateFile = DEFAULT_LINE_STATE_FILE) {
  const state = readJsonFile(stateFile);
  state[slotKey] = {
    menuDate,
    messageId,
    relayedAt: new Date().toISOString(),
  };
  writeJsonFile(stateFile, state);
}

/**
 * Save formatted LINE menu text to `.line-menu-cache.json` so the optional
 * free-reply webhook (`scripts/lineWebhookServer.js`) can serve student Rich
 * Menu taps for 0 monthly message quota.
 */
function cacheSlotMenu(slotKey, menuDate, text, cacheFile = DEFAULT_LINE_CACHE_FILE) {
  const cache = readJsonFile(cacheFile);
  cache[slotKey] = {
    slotKey,
    menuDate,
    text,
    updatedAt: new Date().toISOString(),
  };
  writeJsonFile(cacheFile, cache);
}

function getCachedSlotMenu(slotKey, cacheFile = DEFAULT_LINE_CACHE_FILE) {
  const key = linePublisher.normaliseSlotKey(slotKey);
  if (!key) return null;
  const cache = readJsonFile(cacheFile);
  return cache[key] || null;
}

// ── Discord Source Channel Resolution & Discovery ───────────────────────────

/**
 * Resolve configured Discord channel IDs for a specific LINE slot (or all slots).
 * Supports:
 *   - RELAY_DISCORD_CHANNEL_ID_UZUMASA_EN
 *   - RELAY_DISCORD_CHANNEL_ID_UZUMASA_JA
 *   - RELAY_DISCORD_CHANNEL_ID_KAMEOKA_EN
 *   - RELAY_DISCORD_CHANNEL_ID_KAMEOKA_JA
 *   - plus backward-compatible fallback to RELAY_DISCORD_CHANNEL_ID_UZUMASA /
 *     RELAY_DISCORD_CHANNEL_ID_KAMEOKA / RELAY_DISCORD_CHANNEL_ID.
 *
 * @param {string|null} [slotKey]
 * @returns {string[]}
 */
function resolveLineDiscordChannelIds(slotKey = null) {
  const splitIds = (val) =>
    String(val || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const shared = splitIds(process.env.RELAY_DISCORD_CHANNEL_ID);

  if (slotKey) {
    const norm = linePublisher.normaliseSlotKey(slotKey);
    const meta = norm ? linePublisher.LINE_SLOTS[norm] : null;
    if (!meta) return shared;

    const exact = splitIds(process.env[`RELAY_DISCORD_CHANNEL_ID_${norm}`]);
    if (exact.length > 0) return [...new Set(exact)];

    // For English slots (or fallback JA mode), also check campus-level vars
    const campusIds = splitIds(process.env[`RELAY_DISCORD_CHANNEL_ID_${meta.campus.toUpperCase()}`]);
    if (meta.lang === 'en' || process.env.LINE_AUTO_FALLBACK_JA === 'true') {
      return [...new Set([...campusIds, ...shared])];
    }
    return [];
  }

  const all = [...shared];
  for (const key of linePublisher.ALL_SLOT_KEYS) {
    all.push(...splitIds(process.env[`RELAY_DISCORD_CHANNEL_ID_${key}`]));
  }
  all.push(...splitIds(process.env.RELAY_DISCORD_CHANNEL_ID_UZUMASA));
  all.push(...splitIds(process.env.RELAY_DISCORD_CHANNEL_ID_KAMEOKA));
  return [...new Set(all)];
}

/**
 * Discover candidate Discord channels for a LINE slot (`UZUMASA_EN`,
 * `UZUMASA_JA`, `KAMEOKA_EN`, `KAMEOKA_JA`), ranking exact configured IDs first
 * followed by matching channel names in the Discord server.
 */
function discoverLineCandidateChannelIds(client, slotKey) {
  const norm = linePublisher.normaliseSlotKey(slotKey);
  const meta = norm ? linePublisher.LINE_SLOTS[norm] : null;
  const configured = resolveLineDiscordChannelIds(norm);
  const seen = new Set(configured);

  if (!client?.guilds?.cache || !meta) return configured;

  const campusLower = meta.campus.toLowerCase();
  const campusKanji = meta.campus === 'Kameoka' ? '亀岡' : '太秦';
  const wantJa = meta.lang === 'ja';
  const allowFallback = process.env.LINE_AUTO_FALLBACK_JA === 'true';

  const scored = [];
  for (const guild of client.guilds.cache.values()) {
    if (!guild?.channels?.cache) continue;
    for (const ch of guild.channels.cache.values()) {
      if (!ch?.id || seen.has(ch.id)) continue;
      if (typeof ch.isTextBased === 'function' && !ch.isTextBased()) continue;

      const name = String(ch.name || '').toLowerCase();
      const isJaName = /(?:^|[-_])(ja|jp|jpn|japanese)(?:$|[-_])|日本語|学食|太秦|亀岡/.test(name);
      const hasCampus = name.includes(campusLower) || name.includes(campusKanji);
      const hasFoodKeyword = /cafeteria|lunch|menu|学食|メニュー/.test(name);

      if (!hasCampus && !hasFoodKeyword) continue;

      let score = 0;
      if (hasCampus) score += 10;
      if (hasFoodKeyword) score += 5;

      if (wantJa) {
        if (isJaName) score += 12;
        else if (!allowFallback) continue;
      } else {
        if (isJaName) continue;
        if (/(?:^|[-_])(en|eng|english)(?:$|[-_])/.test(name)) score += 6;
      }

      if (score > 0) scored.push({ id: ch.id, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return [...configured, ...scored.map((s) => s.id)];
}

/**
 * Attach a live `messageCreate` listener to a Discord client that watches for
 * English & Japanese Uzumasa/Kameoka menu posts and forwards them to the
 * configured LINE channels (`UZUMASA_EN`, `UZUMASA_JA`, `KAMEOKA_EN`, `KAMEOKA_JA`).
 */
function attachLineRelayListener(client, options = {}) {
  const configuredWatchIds = options.watchChannelIds || resolveLineDiscordChannelIds();
  const strictChannelFilter = process.env.RELAY_STRICT_CHANNEL_FILTER === 'true';
  const sourceBotId = options.sourceBotId || (process.env.RELAY_SOURCE_BOT_ID || '').trim() || null;
  const chunkWaitMs = options.chunkWaitMs ?? 2500;
  const stateFile = options.stateFile || DEFAULT_LINE_STATE_FILE;
  const cacheFile = options.cacheFile || DEFAULT_LINE_CACHE_FILE;

  const pendingByChannel = new Map();

  async function flushPending(channelId) {
    const entry = pendingByChannel.get(channelId);
    if (!entry) return;
    pendingByChannel.delete(channelId);

    const { header, chunks, firstMessageId, firstMessage } = entry;
    const cfg = linePublisher.getConfig();

    // Determine which configured LINE slot(s) should receive this post
    const matchingTargets = cfg.targets.filter((t) => {
      if (t.slotKey === header.slotKey) return true;
      // Optional auto-fallback: if an English post arrived and `<CAMPUS>_JA` is
      // enabled with `LINE_AUTO_FALLBACK_JA=true`, deliver the Japanese fallback too!
      if (
        cfg.autoFallbackJa &&
        header.lang === 'en' &&
        t.campus === header.campus &&
        t.lang === 'ja'
      ) {
        return true;
      }
      return false;
    });

    if (matchingTargets.length === 0) {
      logger.debug(`⏭️  [LINE Relay] Detected ${header.slotKey} menu (${header.menuDate}), but that LINE slot is not enabled`);
      return;
    }

    const baseLineText = convertDiscordMenuToLine(chunks);
    if (!baseLineText) return;

    let anyDelivered = false;
    for (const target of matchingTargets) {
      if (!options.force && wasSlotRelayed(target.slotKey, header.menuDate, stateFile)) {
        logger.info(`⏭️  [LINE Relay] ${target.label} menu for ${header.menuDate} already sent — skipping`);
        continue;
      }

      const finalText =
        target.lang === 'ja' && header.lang === 'en'
          ? translateLineMenuToJapaneseFallback(baseLineText)
          : baseLineText;

      try {
        cacheSlotMenu(target.slotKey, header.menuDate, finalText, cacheFile);
        const result = await linePublisher.deliverToSlot(target, finalText);
        markSlotRelayed(target.slotKey, header.menuDate, firstMessageId, stateFile);
        anyDelivered = true;

        logger.info(
          `✅ [LINE Relay] Delivered ${target.label} menu (${header.menuDate}) via LINE ${result.mode}`
        );

        if (typeof options.onRelayed === 'function') {
          await Promise.resolve(
            options.onRelayed({
              slotKey: target.slotKey,
              label: target.label,
              campus: target.campus,
              lang: target.lang,
              menuDate: header.menuDate,
              mode: result.mode,
            })
          ).catch(() => {});
        }
      } catch (err) {
        logger.error(`❌ [LINE Relay] Failed to deliver ${target.label} menu to LINE: ${err.message}`);
      }
    }

    if (anyDelivered && firstMessage && typeof firstMessage.react === 'function') {
      await firstMessage.react('✅').catch(() => {});
    }
  }

  const handler = (message) => {
    if (!message || !message.channelId || !message.content) return;
    if (message.author?.id && client.user?.id && message.author.id === client.user.id) return;

    const isExplicitlyWatched = configuredWatchIds.includes(message.channelId);
    if (!isExplicitlyWatched) {
      if (strictChannelFilter && configuredWatchIds.length > 0) return;
      if (!message.author?.bot && !sourceBotId) return;
    }

    if (sourceBotId && message.author?.id !== sourceBotId) return;

    const context = {
      channelId: message.channelId,
      channelName: message.channel?.name || null,
    };
    const header = parseMenuHeader(message.content, context);
    const existing = pendingByChannel.get(message.channelId);

    if (header) {
      if (existing) {
        clearTimeout(existing.timer);
        flushPending(message.channelId);
      }

      if (message.content.includes(FOOTER_SEPARATOR)) {
        pendingByChannel.set(message.channelId, {
          header,
          chunks: [message.content],
          authorId: message.author?.id || null,
          firstMessageId: message.id || null,
          firstMessage: message,
          timer: null,
        });
        flushPending(message.channelId);
        return;
      }

      const timer = setTimeout(() => flushPending(message.channelId), chunkWaitMs);
      pendingByChannel.set(message.channelId, {
        header,
        chunks: [message.content],
        authorId: message.author?.id || null,
        firstMessageId: message.id || null,
        firstMessage: message,
        timer,
      });
      return;
    }

    if (existing) {
      if (existing.authorId && message.author?.id && existing.authorId !== message.author.id) {
        return;
      }
      existing.chunks.push(message.content);
      clearTimeout(existing.timer);

      if (message.content.includes(FOOTER_SEPARATOR)) {
        flushPending(message.channelId);
      } else {
        existing.timer = setTimeout(() => flushPending(message.channelId), chunkWaitMs);
      }
    }
  };

  client.on('messageCreate', handler);
  return () => {
    client.off('messageCreate', handler);
    for (const entry of pendingByChannel.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingByChannel.clear();
  };
}

module.exports = {
  DEFAULT_LINE_STATE_FILE,
  DEFAULT_LINE_CACHE_FILE,
  stripDiscordArtifacts,
  parseMenuHeader,
  convertDiscordMenuToLine,
  translateLineMenuToJapaneseFallback,
  extractLatestMenuForSlot,
  wasSlotRelayed,
  markSlotRelayed,
  cacheSlotMenu,
  getCachedSlotMenu,
  resolveLineDiscordChannelIds,
  discoverLineCandidateChannelIds,
  attachLineRelayListener,
};
