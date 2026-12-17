/**
 * src/publishers/foodTruckPublisher.js
 *
 * Reads the monthly Food Truck schedule JSON (`data/foodTruckSchedule.json`)
 * and publishes any scheduled Food Trucks for a given date (`YYYY-MM-DD`,
 * defaulting to today in JST) to:
 *   1. Discord:
 *      - Uzumasa → Channel 1582956430934278164 (`#food-trucks-uzumaza`)
 *      - Kameoka → Channel 1582956460873089094 (`#food-trucks-kameoka`)
 *      authenticated via `FOOD_TRUCK_DISCORD_BOT_TOKEN` (or `DISCORD_BOT_TOKEN`).
 *   2. WhatsApp Channels (via local WAHA gateway on `WAHA_API_URL`):
 *      - Uzumasa → https://whatsapp.com/channel/0029VbE9FA889indJQ1mO40L
 *      - Kameoka → https://whatsapp.com/channel/0029VbA0ROV59PwbdaCckQ3L
 *
 * If no Food Truck is scheduled for a campus on that date, nothing is sent.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const logger = require('../utils/logger');
const whatsappPublisher = require('./whatsappPublisher');
const { todayCampus } = require('../utils/campusDate');
const {
  formatFoodTruckForDiscord,
  formatFoodTruckForWhatsapp,
} = require('../utils/formatFoodTruck');

const DEFAULT_SCHEDULE_PATH = path.resolve(__dirname, '..', '..', 'data', 'foodTruckSchedule.json');
const DEFAULT_STATE_PATH = path.resolve(__dirname, '..', '..', '.food-truck-state.json');

const DEFAULT_DISCORD_CHANNELS = {
  Uzumasa: '1582956430934278164',
  Kameoka: '1582956460873089094',
};

const DEFAULT_DISCORD_ROLES = {
  Uzumasa: '1583119266784223254',
  Kameoka: '1583119534276091967',
};

const DEFAULT_WHATSAPP_CHANNELS = {
  Uzumasa: 'https://whatsapp.com/channel/0029VbE9FA889indJQ1mO40L',
  Kameoka: 'https://whatsapp.com/channel/0029VbA0ROV59PwbdaCckQ3L',
};

function getConfig() {
  const discordToken = (
    process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN ||
    process.env.DISCORD_BOT_TOKEN ||
    ''
  ).trim();

  const discordChannels = {
    Uzumasa: (process.env.FOOD_TRUCK_DISCORD_CHANNEL_ID_UZUMASA || DEFAULT_DISCORD_CHANNELS.Uzumasa).trim(),
    Kameoka: (process.env.FOOD_TRUCK_DISCORD_CHANNEL_ID_KAMEOKA || DEFAULT_DISCORD_CHANNELS.Kameoka).trim(),
  };

  const discordRoles = {
    Uzumasa: (process.env.FOOD_TRUCK_DISCORD_ROLE_ID_UZUMASA || DEFAULT_DISCORD_ROLES.Uzumasa).trim(),
    Kameoka: (process.env.FOOD_TRUCK_DISCORD_ROLE_ID_KAMEOKA || DEFAULT_DISCORD_ROLES.Kameoka).trim(),
  };

  const whatsappChannels = {
    Uzumasa: whatsappPublisher.normaliseChannelId(
      process.env.FOOD_TRUCK_WHATSAPP_CHANNEL_ID_UZUMASA || DEFAULT_WHATSAPP_CHANNELS.Uzumasa
    ),
    Kameoka: whatsappPublisher.normaliseChannelId(
      process.env.FOOD_TRUCK_WHATSAPP_CHANNEL_ID_KAMEOKA || DEFAULT_WHATSAPP_CHANNELS.Kameoka
    ),
  };

  const wahaApiUrl = (process.env.WAHA_API_URL || 'http://localhost:3001').trim().replace(/\/+$/, '');

  return {
    discordToken,
    discordChannels,
    discordRoles,
    whatsappChannels,
    wahaApiUrl,
  };
}

function loadSchedule(schedulePath = DEFAULT_SCHEDULE_PATH) {
  const raw = fs.readFileSync(schedulePath, 'utf8');
  return JSON.parse(raw);
}

/**
 * Return scheduled Food Truck entries for `dateStr` (`YYYY-MM-DD`), optionally
 * filtered to a single campus (`'Uzumasa'` or `'Kameoka'`).
 */
function getEntriesForDate(dateStr, campusFilter = null, schedulePath = DEFAULT_SCHEDULE_PATH) {
  const schedule = loadSchedule(schedulePath);
  const wantCampus = campusFilter && campusFilter.toLowerCase() !== 'all'
    ? campusFilter.trim().toLowerCase()
    : null;

  const entries = (schedule.entries || []).filter((e) => {
    if (e.date !== dateStr) return false;
    if (wantCampus && String(e.campus || '').toLowerCase() !== wantCampus) return false;
    return true;
  });

  return {
    campusInfo: schedule.campusInfo || {},
    entries,
  };
}

/**
 * Return the next scheduled Food Truck entry on or after `fromDate` for a campus.
 */
function getNextEntryForCampus(campus, fromDate = todayCampus(), schedulePath = DEFAULT_SCHEDULE_PATH) {
  const schedule = loadSchedule(schedulePath);
  const matching = (schedule.entries || [])
    .filter((e) => String(e.campus || '').toLowerCase() === String(campus || '').toLowerCase() && e.date >= fromDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    campusInfo: schedule.campusInfo || {},
    entry: matching[0] || null,
  };
}

function readState(statePath = DEFAULT_STATE_PATH) {
  try {
    if (!fs.existsSync(statePath)) return {};
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state, statePath = DEFAULT_STATE_PATH) {
  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    logger.warn(`[FoodTruck] Could not write state file: ${err.message}`);
  }
}

function wasDelivered(dateStr, campus, platform, statePath = DEFAULT_STATE_PATH) {
  const state = readState(statePath);
  return Boolean(state?.[dateStr]?.[campus]?.[platform]?.delivered);
}

function markDelivered(dateStr, campus, platform, meta = {}, statePath = DEFAULT_STATE_PATH) {
  const state = readState(statePath);
  if (!state[dateStr]) state[dateStr] = {};
  if (!state[dateStr][campus]) state[dateStr][campus] = {};
  state[dateStr][campus][platform] = {
    delivered: true,
    sentAt: new Date().toISOString(),
    ...meta,
  };
  writeState(state, statePath);
}

/**
 * Pure HTTPS helper for Discord REST v10 calls so CLI / GitHub Actions can post
 * without opening a WebSocket gateway session.
 */
function discordRest(method, endpoint, token, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = {
      Authorization: `Bot ${token}`,
      'User-Agent': 'KUASFoodTruckBot/1.0',
      Accept: 'application/json',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }

    const req = https.request(
      `https://discord.com/api/v10${endpoint}`,
      { method, headers, timeout: 15_000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            // keep raw
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
            return;
          }
          const err = new Error(`Discord REST ${method} ${endpoint} failed (HTTP ${res.statusCode}): ${raw.slice(0, 250)}`);
          err.statusCode = res.statusCode;
          reject(err);
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Discord REST ${method} ${endpoint} timed out`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Check recent Discord channel history so we never double-post the same date's
 * Food Truck even if triggered from another host or GitHub Action.
 */
async function discordChannelAlreadyHasDate(channelId, dateStr, token) {
  try {
    const msgs = await discordRest('GET', `/channels/${channelId}/messages?limit=15`, token);
    if (!Array.isArray(msgs)) return false;
    return msgs.some(
      (m) =>
        typeof m.content === 'string' &&
        m.content.includes(dateStr) &&
        (m.content.includes('本日のキッチンカー') || m.content.includes('Food Truck Today'))
    );
  } catch {
    return false;
  }
}

/**
 * Publish scheduled Food Trucks for `date` (`YYYY-MM-DD`, defaults to today JST)
 * to Discord and/or WhatsApp Channels.
 *
 * @param {{
 *   date?: string,
 *   campus?: string|null,
 *   discord?: boolean,
 *   whatsapp?: boolean,
 *   force?: boolean,
 *   dryRun?: boolean,
 *   schedulePath?: string,
 *   statePath?: string,
 *   discordRestFn?: Function,
 *   whatsappSendFn?: Function
 * }} [options]
 */
async function publishFoodTrucksForDate(options = {}) {
  const dateStr = options.date || todayCampus();
  const sendDiscord = options.discord !== false;
  const sendWhatsapp = options.whatsapp !== false;
  const pingRole = options.pingRole !== false;
  const force = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  const schedulePath = options.schedulePath || DEFAULT_SCHEDULE_PATH;
  const statePath = options.statePath || DEFAULT_STATE_PATH;
  const restFn = options.discordRestFn || discordRest;
  const waSendFn =
    options.whatsappSendFn ||
    ((chatId, text, apiUrl) => whatsappPublisher.sendText(chatId, text, { apiUrl }));

  const cfg = getConfig();
  const { campusInfo, entries } = getEntriesForDate(dateStr, options.campus || null, schedulePath);

  if (entries.length === 0) {
    logger.info(`🚚 [FoodTruck] No food trucks scheduled on ${dateStr}${options.campus ? ` (${options.campus})` : ''}.`);
    return {
      date: dateStr,
      scheduled: 0,
      discordSent: 0,
      whatsappSent: 0,
      skipped: 0,
      failed: 0,
      results: [],
    };
  }

  let discordSent = 0;
  let whatsappSent = 0;
  let skipped = 0;
  let failed = 0;
  const results = [];

  for (const entry of entries) {
    const roleId = pingRole ? cfg.discordRoles[entry.campus] || null : null;
    const discordText = formatFoodTruckForDiscord(entry, campusInfo, { roleId });
    const whatsappText = formatFoodTruckForWhatsapp(entry, campusInfo);

    if (dryRun) {
      results.push({
        campus: entry.campus,
        date: dateStr,
        truckNameEn: entry.truckNameEn,
        discordText,
        whatsappText,
      });
      continue;
    }

    const itemResult = {
      campus: entry.campus,
      date: dateStr,
      truckNameJa: entry.truckNameJa,
      truckNameEn: entry.truckNameEn,
      discord: null,
      whatsapp: null,
    };

    // 1. Discord delivery
    if (sendDiscord) {
      const channelId = options.channelIdOverride || cfg.discordChannels[entry.campus];
      if (!cfg.discordToken || !channelId) {
        logger.warn(`⚠️ [FoodTruck] Missing Discord token or channel ID for ${entry.campus}`);
        itemResult.discord = 'unconfigured';
      } else if (!force && wasDelivered(dateStr, entry.campus, 'discord', statePath)) {
        skipped++;
        itemResult.discord = 'skipped';
      } else {
        const alreadyInChannel =
          !force && options.discordRestFn === undefined
            ? await discordChannelAlreadyHasDate(channelId, dateStr, cfg.discordToken)
            : false;

        if (alreadyInChannel) {
          markDelivered(dateStr, entry.campus, 'discord', { note: 'detected_in_history' }, statePath);
          skipped++;
          itemResult.discord = 'skipped';
          logger.info(`⏭️  [FoodTruck] ${entry.campus} (${dateStr}) already present in Discord channel ${channelId} — skipping`);
        } else {
          try {
            const payload = {
              content: discordText,
              allowed_mentions: roleId ? { roles: [roleId] } : { parse: [] },
            };
            const msg = await restFn('POST', `/channels/${channelId}/messages`, cfg.discordToken, payload);
            markDelivered(dateStr, entry.campus, 'discord', { messageId: msg?.id || null }, statePath);
            discordSent++;
            itemResult.discord = 'sent';
            logger.info(`✅ [FoodTruck] Sent ${entry.campus} Food Truck (${dateStr} — ${entry.truckNameEn}) to Discord (${channelId})`);
          } catch (err) {
            failed++;
            itemResult.discord = `failed: ${err.message}`;
            logger.error(`❌ [FoodTruck] Discord send failed for ${entry.campus} (${dateStr}): ${err.message}`);
          }
        }
      }
    }

    // 2. WhatsApp Channel delivery
    if (sendWhatsapp) {
      const waChatId = cfg.whatsappChannels[entry.campus];
      if (!waChatId) {
        itemResult.whatsapp = 'unconfigured';
      } else if (!force && wasDelivered(dateStr, entry.campus, 'whatsapp', statePath)) {
        skipped++;
        itemResult.whatsapp = 'skipped';
      } else {
        try {
          await waSendFn(waChatId, whatsappText, cfg.wahaApiUrl);
          markDelivered(dateStr, entry.campus, 'whatsapp', { chatId: waChatId }, statePath);
          whatsappSent++;
          itemResult.whatsapp = 'sent';
          logger.info(`✅ [FoodTruck] Sent ${entry.campus} Food Truck (${dateStr} — ${entry.truckNameEn}) to WhatsApp (${waChatId})`);
        } catch (err) {
          failed++;
          itemResult.whatsapp = `failed: ${err.message}`;
          logger.warn(`⚠️ [FoodTruck] WhatsApp send deferred/failed for ${entry.campus} (${dateStr}): ${err.message}`);
        }
      }
    }

    results.push(itemResult);
  }

  return {
    date: dateStr,
    scheduled: entries.length,
    discordSent,
    whatsappSent,
    skipped,
    failed,
    results,
  };
}

module.exports = {
  DEFAULT_SCHEDULE_PATH,
  DEFAULT_STATE_PATH,
  DEFAULT_DISCORD_CHANNELS,
  DEFAULT_DISCORD_ROLES,
  DEFAULT_WHATSAPP_CHANNELS,
  getConfig,
  loadSchedule,
  getEntriesForDate,
  getNextEntryForCampus,
  wasDelivered,
  markDelivered,
  discordChannelAlreadyHasDate,
  publishFoodTrucksForDate,
};
