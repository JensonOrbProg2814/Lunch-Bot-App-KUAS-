/**
 * src/relay.js
 *
 * Standalone Discord → LINE (4-Channel) & WhatsApp Relay Service.
 *
 * Supports:
 *   - LINE-only mode (pivoted off WhatsApp — zero WAHA/QR needed!)
 *     4 slots: UZUMASA_EN, UZUMASA_JA, KAMEOKA_EN, KAMEOKA_JA
 *     (Start with UZUMASA_EN + KAMEOKA_EN, or enable all 4!)
 *   - WhatsApp-only mode (legacy WAHA bridge)
 *   - Dual LINE + WhatsApp mode (when both are configured in .env)
 *
 * Monitors health, updates Discord bot status, catches up missed menus from
 * Discord history on startup, reacts with `✅`, and DMs the bot owner
 * (747445428731117679) on online/offline transitions and deliveries.
 */

require('dotenv').config();

const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const logger = require('./utils/logger');
const whatsappPublisher = require('./publishers/whatsappPublisher');
const linePublisher = require('./publishers/linePublisher');
const {
  attachRelayListener,
  extractLatestMenuFromMessages,
  convertDiscordMenuToWhatsapp,
  wasAlreadyRelayed,
  markRelayed,
  resolveRelayChannelIds,
  discoverCandidateChannelIds,
  isWhatsappOfflineAlertSlot,
} = require('./publishers/discordToWhatsappRelay');
const {
  attachLineRelayListener,
  extractLatestMenuForSlot,
  convertDiscordMenuToLine,
  translateLineMenuToJapaneseFallback,
  wasSlotRelayed,
  markSlotRelayed,
  cacheSlotMenu,
  resolveLineDiscordChannelIds,
  discoverLineCandidateChannelIds,
} = require('./publishers/discordToLineRelay');
const { todayCampus } = require('./utils/campusDate');
const {
  ensureNotificationPanelPosted,
  handleFoodNotificationButton,
} = require('./interactions/foodServicesNotifications');

if (!process.env.DISCORD_BOT_TOKEN) {
  console.error('❌ Missing required environment variable: DISCORD_BOT_TOKEN');
  process.exit(1);
}

const lineOnlyFlag =
  process.argv.includes('--line-only') ||
  (process.env.RELAY_PLATFORMS || '').trim().toLowerCase() === 'line';

if (!lineOnlyFlag && !process.env.WAHA_API_URL && (process.env.WHATSAPP_CHANNEL_ID || process.env.WHATSAPP_CHANNEL_ID_UZUMASA || process.env.WHATSAPP_CHANNEL_ID_KAMEOKA)) {
  process.env.WAHA_API_URL = 'http://localhost:3001';
}

const lineCfg = linePublisher.getConfig();
const waCfg = lineOnlyFlag ? { targets: [] } : whatsappPublisher.getConfig();

const useLine = lineCfg.targets.length > 0;
const useWhatsapp = !lineOnlyFlag && waCfg.targets.length > 0;

if (!useLine && !useWhatsapp) {
  console.error('❌ No LINE or WhatsApp target channels configured in .env!');
  console.error('   For LINE (4 channels / English channels), add to .env:');
  console.error('     LINE_CHANNELS=UZUMASA_EN,KAMEOKA_EN,UZUMASA_JA,KAMEOKA_JA');
  console.error('     LINE_CHANNEL_ACCESS_TOKEN_UZUMASA_EN=...');
  console.error('     LINE_CHANNEL_ACCESS_TOKEN_KAMEOKA_EN=...');
  console.error('   Then run `npm run line:status` to verify.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const DEFAULT_OWNER_DISCORD_ID = '747445428731117679';
let resolvedAdminUserId = process.env.BOT_ADMIN_ID || DEFAULT_OWNER_DISCORD_ID;
let lastKnownOnlineState = null;
let lastAlertSlotKey = null;
let startupCheckCount = 0;

async function resolveOwnerUserId() {
  if (resolvedAdminUserId) return resolvedAdminUserId;
  try {
    await client.application?.fetch();
    const owner = client.application?.owner;
    resolvedAdminUserId = owner?.id || owner?.ownerId || DEFAULT_OWNER_DISCORD_ID;
  } catch {
    resolvedAdminUserId = DEFAULT_OWNER_DISCORD_ID;
  }
  return resolvedAdminUserId;
}

async function notifyOwner(content) {
  const userId = await resolveOwnerUserId();
  if (!userId) return;
  try {
    const user = await client.users.fetch(userId);
    if (user) {
      await user.send({ content });
    }
  } catch (err) {
    logger.warn(`Could not send status DM to ${userId}: ${err.message}`);
  }
}

function buildLinePresenceLabel(targets) {
  if (targets.length === 4) return '4 channels';
  return targets.map((t) => t.shortLabel).join(' + ');
}

/**
 * Verify LINE Messaging API credentials (and optional WAHA status if WhatsApp
 * is also enabled), update Discord bot presence, and send owner DMs on state
 * changes or scheduled offline reminder slots.
 */
async function checkPlatformHealth() {
  startupCheckCount++;

  let lineOk = true;
  let lineDetail = 'Online';
  const lineSummaries = [];

  if (useLine) {
    const currentTargets = linePublisher.getConfig().targets;
    const seenTokens = new Map();

    for (const t of currentTargets) {
      try {
        let info = seenTokens.get(t.accessToken);
        if (!info) {
          const [botInfo, quota] = await Promise.all([
            linePublisher.getBotInfo(t.accessToken),
            linePublisher.getQuota(t.accessToken).catch(() => null),
          ]);
          info = { botInfo, quota };
          seenTokens.set(t.accessToken, info);
        }
        const qStr =
          info.quota && info.quota.limit !== null
            ? ` · quota ${info.quota.used}/${info.quota.limit}`
            : '';
        lineSummaries.push(
          `• **${t.label}** (\`${t.slotKey}\`) → **${info.botInfo.displayName || 'LINE OA'}** (${t.mode}${qStr})`
        );
      } catch (err) {
        lineOk = false;
        lineDetail = `${t.shortLabel}: ${err.statusCode ? `HTTP ${err.statusCode}` : 'Unreachable'}`;
      }
    }
  }

  let waOk = true;
  let waDetail = 'Online';
  if (useWhatsapp) {
    try {
      const session = await whatsappPublisher.getSession();
      if (session && session.status === 'WORKING') {
        waOk = true;
        waDetail = 'Online';
      } else {
        waOk = false;
        waDetail = session?.status || 'Disconnected';
      }
    } catch {
      waOk = false;
      waDetail = 'WAHA not running';
    }

    if (!waOk && lastKnownOnlineState === null && startupCheckCount === 1 && waDetail === 'STARTING') {
      setTimeout(checkPlatformHealth, 4000);
      return;
    }
  }

  const isOnline = (useLine ? lineOk : true) && (useWhatsapp ? waOk : true);
  const platformName = useLine && useWhatsapp ? 'LINE + WhatsApp' : useLine ? 'LINE' : 'WhatsApp';
  const failureDetail = !lineOk ? lineDetail : waDetail;

  if (client.user && isOnline !== lastKnownOnlineState) {
    let presenceText;
    if (isOnline) {
      if (useLine && !useWhatsapp) {
        presenceText = `🟢 LINE: Online (${buildLinePresenceLabel(linePublisher.getConfig().targets)})`;
      } else if (useLine && useWhatsapp) {
        presenceText = `🟢 LINE (${linePublisher.getConfig().targets.length}) + WhatsApp: Online`;
      } else {
        const activeCampuses = whatsappPublisher.getConfig().targets.map((t) => t.campus);
        const campusLabel = activeCampuses.length > 0 ? ` (${activeCampuses.join(' + ')})` : '';
        presenceText = `🟢 WhatsApp: Online${campusLabel}`;
      }
    } else {
      presenceText = `🔴 ${platformName}: Offline (${failureDetail})`;
    }

    try {
      client.user.setPresence({
        status: isOnline ? 'online' : 'dnd',
        activities: [{ name: presenceText, type: ActivityType.Watching }],
      });
    } catch {
      // ignore presence error
    }

    lastKnownOnlineState = isOnline;

    if (isOnline) {
      const blocks = [];
      if (useLine) {
        blocks.push(
          '🟢 **LINE Channel Bot is ONLINE!**\n' +
            'Connected to LINE Messaging API and watching Discord for menus:\n' +
            lineSummaries.join('\n')
        );
      }
      if (useWhatsapp) {
        const waSummary = whatsappPublisher
          .getConfig()
          .targets.map((t) => `• **${t.campus}** → \`${t.chatId}\``)
          .join('\n');
        blocks.push(
          '🟢 **WhatsApp Channel Bot is ONLINE!**\n' +
            'Watching Discord for menus:\n' +
            waSummary
        );
      }
      await notifyOwner(blocks.join('\n\n'));
    } else {
      await notifyOwner(
        `🔴 **${platformName} Connection is OFFLINE** (\`${failureDetail}\`)\n` +
          (useLine
            ? 'Check your `LINE_CHANNEL_ACCESS_TOKEN_*` values with `npm run line:status` or restart `Start-Line-Relay.bat`.'
            : 'To turn it back on, run `Start-Lunch-Relay.bat` (or `npm run waha`).')
      );
    }
  }

  if (isOnline) return;

  const now = new Date();
  const hour = now.getHours();
  const minute = now.getMinutes();
  const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const slotKey = `${dateKey} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  if (isWhatsappOfflineAlertSlot(hour, minute) && lastAlertSlotKey !== slotKey) {
    lastAlertSlotKey = slotKey;
    const timeLabel = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    logger.warn(`🚨 ${platformName} is offline (${failureDetail}) at ${timeLabel} — sending alert DM to owner`);
    await notifyOwner(
      `🔴 **Reminder: ${platformName} Connection is still OFFLINE** (${timeLabel})\n` +
        `Status: \`${failureDetail}\``
    );
  }
}

/**
 * Startup catch-up for all configured LINE channel slots (`UZUMASA_EN`,
 * `UZUMASA_JA`, `KAMEOKA_EN`, `KAMEOKA_JA`).
 */
async function catchUpLineFromDiscordHistory() {
  if (!useLine) return;
  const today = todayCampus();
  const cfg = linePublisher.getConfig();
  const fetchedChannelCache = new Map();

  async function getRecentMessages(channelId) {
    if (fetchedChannelCache.has(channelId)) return fetchedChannelCache.get(channelId);
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.messages) {
      fetchedChannelCache.set(channelId, null);
      return null;
    }
    const fetched = await channel.messages.fetch({ limit: 35 }).catch((err) => {
      logger.warn(`⚠️ [LINE Relay] Could not read history in #${channel.name || channelId}: ${err.message}`);
      return null;
    });
    const entry = fetched ? { name: channel.name || null, list: [...fetched.values()] } : null;
    fetchedChannelCache.set(channelId, entry);
    return entry;
  }

  for (const target of cfg.targets) {
    if (wasSlotRelayed(target.slotKey, today)) continue;

    const candidateChannelIds = discoverLineCandidateChannelIds(client, target.slotKey);
    for (const channelId of candidateChannelIds) {
      const chData = await getRecentMessages(channelId);
      if (!chData) continue;

      const found = extractLatestMenuForSlot(chData.list, target.slotKey, {
        channelId,
        channelName: chData.name,
        allowEnglishFallbackForJa: cfg.autoFallbackJa,
      });

      if (found && found.header.menuDate === today) {
        logger.info(`⏰ [LINE Relay] Found today's ${target.label} menu (${today}) in Discord channel ${channelId} — relaying now`);
        const baseLineText = convertDiscordMenuToLine(found.chunks);
        const finalText = found.isFallbackTranslation
          ? translateLineMenuToJapaneseFallback(baseLineText)
          : baseLineText;

        try {
          cacheSlotMenu(target.slotKey, today, finalText);
          const res = await linePublisher.deliverToSlot(target, finalText);
          markSlotRelayed(target.slotKey, today, found.messageId);
          if (found.messageObj && typeof found.messageObj.react === 'function') {
            await found.messageObj.react('✅').catch(() => {});
          }
          await notifyOwner(`✅ **Sent ${target.label} menu (${today}) to LINE!** (${res.mode})`);
          logger.info(`✅ [LINE Relay] Startup catch-up delivered ${target.label} (${today}) via LINE (${res.mode})`);
        } catch (err) {
          logger.error(`❌ [LINE Relay] Startup catch-up failed for ${target.label}: ${err.message}`);
        }
        break;
      }
    }
  }
}

/**
 * Startup catch-up for WhatsApp channels (when WhatsApp remains configured).
 */
async function catchUpWhatsappFromDiscordHistory() {
  if (!useWhatsapp) return;
  const today = todayCampus();
  const fetchedChannelCache = new Map();

  async function getRecentMessages(channelId) {
    if (fetchedChannelCache.has(channelId)) return fetchedChannelCache.get(channelId);
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.messages) {
      fetchedChannelCache.set(channelId, null);
      return null;
    }
    const fetched = await channel.messages.fetch({ limit: 30 }).catch(() => null);
    const list = fetched ? [...fetched.values()] : null;
    fetchedChannelCache.set(channelId, list);
    return list;
  }

  for (const target of whatsappPublisher.getConfig().targets) {
    if (wasAlreadyRelayed(target.campus, today)) continue;

    const candidateChannelIds = discoverCandidateChannelIds(client, target.campus);
    for (const channelId of candidateChannelIds) {
      const messages = await getRecentMessages(channelId);
      if (!messages) continue;

      const found = extractLatestMenuFromMessages(messages, target.campus);
      if (found && found.header.menuDate === today) {
        const whatsappText = convertDiscordMenuToWhatsapp(found.chunks);
        try {
          await whatsappPublisher.sendText(target.chatId, whatsappText);
          markRelayed(target.campus, today, found.messageId);
          if (found.messageObj && typeof found.messageObj.react === 'function') {
            await found.messageObj.react('✅').catch(() => {});
          }
          await notifyOwner(`✅ **Sent ${target.campus} Campus menu (${today}) to WhatsApp Channel!**`);
        } catch (err) {
          logger.error(`❌ [WhatsApp Relay] Startup catch-up failed for ${target.campus}: ${err.message}`);
        }
        break;
      }
    }
  }
}

client.on('interactionCreate', async (interaction) => {
  try {
    await handleFoodNotificationButton(interaction);
  } catch (err) {
    logger.error(`❌ [NotifyPanel] Interaction error: ${err.message}`);
  }
});

client.once('clientReady', async () => {
  const platformName = useLine && useWhatsapp ? 'LINE + WhatsApp' : useLine ? 'LINE' : 'WhatsApp';
  logger.info(`🤖 Discord → ${platformName} Relay logged in as ${client.user.tag}`);

  if (useLine) {
    const lineWatchIds = resolveLineDiscordChannelIds();
    const activeLine = linePublisher.getConfig().targets;
    logger.info(
      `💚 LINE target channel(s): ${activeLine.map((t) => `${t.slotKey} (${t.mode})`).join(', ')}`
    );
    logger.info(
      `👀 Watching Discord channel(s) for LINE: ${lineWatchIds.length > 0 ? lineWatchIds.join(', ') + ' (+ auto-discovery)' : 'auto-discovered cafeteria channels'}`
    );
  }

  if (useWhatsapp) {
    const waWatchIds = resolveRelayChannelIds();
    const activeWa = whatsappPublisher.getConfig().targets;
    logger.info(
      `📱 WhatsApp target(s): ${activeWa.map((t) => `${t.campus} → ${t.chatId}`).join(', ')} (watching ${waWatchIds.join(', ') || 'auto'})`
    );
  }

  await resolveOwnerUserId();

  // Auto-post the 4-button Food Services Notification panel once in #food-services
  if ((process.env.FOOD_SERVICES_PANEL_ENABLED || 'true').trim().toLowerCase() !== 'false') {
    await ensureNotificationPanelPosted(client).catch((err) => {
      logger.warn(`⚠️ [NotifyPanel] Could not auto-post panel: ${err.message}`);
    });
  }

  if (useLine) {
    attachLineRelayListener(client, {
      onRelayed: async ({ label, menuDate, mode }) => {
        await notifyOwner(`✅ **Sent ${label} menu (${menuDate}) to LINE!** (${mode})`);
      },
    });
  }

  if (useWhatsapp) {
    attachRelayListener(client, {
      onRelayed: async ({ campus, menuDate }) => {
        await notifyOwner(`✅ **Sent ${campus} Campus menu (${menuDate}) to WhatsApp Channel!**`);
      },
    });
  }

  const pollIntervalMs = useWhatsapp ? 20 * 1000 : 60 * 1000;
  await checkPlatformHealth();
  setInterval(checkPlatformHealth, pollIntervalMs);

  await catchUpLineFromDiscordHistory();
  await catchUpWhatsappFromDiscordHistory();
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const platformName = useLine && useWhatsapp ? 'LINE + WhatsApp' : useLine ? 'LINE' : 'WhatsApp';
  logger.info(`📴 Shutting down Discord → ${platformName} Relay (${signal})...`);
  try {
    if (client.user) {
      client.user.setPresence({
        status: 'dnd',
        activities: [{ name: `🔴 ${platformName}: Offline`, type: ActivityType.Watching }],
      });
      await notifyOwner(`🔴 **${platformName} Channel Bot is now OFFLINE** (relay process stopped).`);
    }
    await client.destroy();
  } catch {
    // ignore errors during shutdown
  }
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));

client.login(process.env.DISCORD_BOT_TOKEN).catch((err) => {
  logger.error(`❌ Failed to log in to Discord: ${err.message}`);
  process.exit(1);
});
