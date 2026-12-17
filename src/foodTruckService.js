/**
 * src/foodTruckService.js
 *
 * Dedicated Food Truck Discord Bot + Automated 6:00 AM JST Scheduler & WhatsApp
 * Bridge Service:
 *   - Posts scheduled daily Food Trucks (with role pings) to:
 *       • Uzumasa → #food-trucks-uzumaza (1582956430934278164), ping <@&1583119266784223254>
 *       • Kameoka → #food-trucks-kameoka (1582956460873089094), ping <@&1583119534276091967>
 *   - Posts formatted Food Trucks to Uzumasa & Kameoka WhatsApp Channels via WAHA
 *   - Mirrors the WhatsApp Bot's health monitoring & responsibilities:
 *       • Live Discord presence (`🟢 WhatsApp: Online · 🚚 Food Trucks` / `🔴 WhatsApp: Offline`)
 *       • Owner DMs on ONLINE/OFFLINE transitions, scheduled offline reminders, & deliveries
 *       • Auto-registered guild slash commands: `/status`, `/preview`, `/dispatch`, `/dispatchtest`
 */

require('dotenv').config();

const schedule = require('node-schedule');
const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const logger = require('./utils/logger');
const whatsappPublisher = require('./publishers/whatsappPublisher');
const foodTruckPublisher = require('./publishers/foodTruckPublisher');
const { isWhatsappOfflineAlertSlot } = require('./publishers/discordToWhatsappRelay');
const {
  registerFoodTruckCommands,
  handleFoodTruckInteraction,
} = require('./interactions/foodTruckCommands');
const { todayCampus } = require('./utils/campusDate');

const DEFAULT_OWNER_DISCORD_ID = '747445428731117679';
const OWNER_ID = (process.env.BOT_ADMIN_ID || DEFAULT_OWNER_DISCORD_ID).trim();

const cfg = foodTruckPublisher.getConfig();
if (!cfg.discordToken) {
  console.error('❌ Missing FOOD_TRUCK_DISCORD_BOT_TOKEN (or DISCORD_BOT_TOKEN) in .env');
  process.exit(1);
}

const useSeparateDiscordClient = Boolean(process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN);
const client = useSeparateDiscordClient
  ? new Client({ intents: [GatewayIntentBits.Guilds] })
  : null;

let isChecking = false;
let lastKnownWhatsappOnline = null;
let lastAlertSlotKey = null;
let startupHealthChecks = 0;

async function notifyOwner(content) {
  if (!client || !client.isReady() || !OWNER_ID) return;
  try {
    const user = await client.users.fetch(OWNER_ID);
    if (user) await user.send({ content });
  } catch (err) {
    logger.warn(`[FoodTruck] Could not send DM to ${OWNER_ID}: ${err.message}`);
  }
}

async function checkWhatsappHealth() {
  startupHealthChecks++;
  let isOnline = false;
  let detail = 'Offline';

  try {
    const session = await whatsappPublisher.getSession({ apiUrl: cfg.wahaApiUrl });
    if (session && session.status === 'WORKING') {
      isOnline = true;
      detail = 'Online';
    } else {
      detail = session?.status || 'Disconnected';
    }
  } catch {
    isOnline = false;
    detail = 'WAHA not running';
  }

  if (!isOnline && lastKnownWhatsappOnline === null && startupHealthChecks === 1 && detail === 'STARTING') {
    setTimeout(checkWhatsappHealth, 4000);
    return;
  }

  if (client?.user && isOnline !== lastKnownWhatsappOnline) {
    try {
      client.user.setPresence({
        status: isOnline ? 'online' : 'dnd',
        activities: [
          {
            name: isOnline
              ? '🟢 WhatsApp: Online · 🚚 Food Trucks'
              : `🔴 WhatsApp: Offline (${detail})`,
            type: ActivityType.Watching,
          },
        ],
      });
    } catch {
      // ignore presence error
    }

    lastKnownWhatsappOnline = isOnline;

    if (isOnline) {
      await notifyOwner(
        '🟢 **Food Truck Bot is ONLINE!**\n' +
          'Connected to Discord & WhatsApp (6:00 AM JST daily schedule):\n' +
          `• **Uzumasa** → <#${cfg.discordChannels.Uzumasa}> & WhatsApp\n` +
          `• **Kameoka** → <#${cfg.discordChannels.Kameoka}> & WhatsApp`
      );
    } else if (process.env.FOOD_TRUCK_OFFLINE_DM !== 'false') {
      await notifyOwner(
        `🔴 **Food Truck Bot — WhatsApp Connection is OFFLINE** (\`${detail}\`)\n` +
          'Discord Food Truck posts will still run, but WhatsApp posts need `Start-Lunch-Relay.bat` running.'
      );
    }
  }

  if (isOnline || process.env.FOOD_TRUCK_OFFLINE_DM === 'false') return;

  const now = new Date();
  const hour = now.getHours();
  const minute = now.getMinutes();
  const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const slotKey = `${dateKey} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  if (isWhatsappOfflineAlertSlot(hour, minute) && lastAlertSlotKey !== slotKey) {
    lastAlertSlotKey = slotKey;
    const timeLabel = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    await notifyOwner(
      `🔴 **Food Truck Bot Reminder: WhatsApp is still OFFLINE** (${timeLabel})\n` +
        `Status: \`${detail}\``
    );
  }
}

async function isWahaReady() {
  try {
    const session = await whatsappPublisher.getSession({ apiUrl: cfg.wahaApiUrl });
    return Boolean(session && session.status === 'WORKING');
  } catch {
    return false;
  }
}

async function ensureTodaysFoodTrucksSent(triggerLabel = 'check', forceTime = false) {
  if (isChecking) return;
  isChecking = true;

  try {
    const nowJstHour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Tokyo',
        hour: '2-digit',
        hour12: false,
      }).format(new Date())
    );

    if (!forceTime && nowJstHour < 6) return;

    const today = todayCampus();
    const { entries } = foodTruckPublisher.getEntriesForDate(today);
    if (entries.length === 0) return;

    const wahaWorking = await isWahaReady();

    const needsDiscord = entries.some(
      (e) => !foodTruckPublisher.wasDelivered(today, e.campus, 'discord')
    );
    const needsWhatsapp =
      wahaWorking &&
      entries.some((e) => !foodTruckPublisher.wasDelivered(today, e.campus, 'whatsapp'));

    if (!needsDiscord && !needsWhatsapp) return;

    logger.info(
      `🚚 [FoodTruck] Running ${triggerLabel} for ${today} (discord=${needsDiscord}, whatsapp=${needsWhatsapp})`
    );

    const summary = await foodTruckPublisher.publishFoodTrucksForDate({
      date: today,
      discord: needsDiscord,
      whatsapp: needsWhatsapp,
      pingRole: true,
    });

    if (summary.discordSent > 0 || summary.whatsappSent > 0) {
      const sentLines = summary.results
        .filter((r) => r.discord === 'sent' || r.whatsapp === 'sent')
        .map((r) => {
          const targets = [
            r.discord === 'sent' ? 'Discord' : null,
            r.whatsapp === 'sent' ? 'WhatsApp' : null,
          ]
            .filter(Boolean)
            .join(' & ');
          return `• **${r.campus}**: ${r.truckNameJa} / ${r.truckNameEn} → **${targets}**`;
        });

      if (sentLines.length > 0) {
        await notifyOwner(
          `🚚 **Food Truck Update Sent (${today})!**\n${sentLines.join('\n')}`
        );
      }
    }
  } catch (err) {
    logger.error(`❌ [FoodTruck] Error during ${triggerLabel}: ${err.message}`);
  } finally {
    isChecking = false;
  }
}

async function start() {
  if (client) {
    client.on('interactionCreate', async (interaction) => {
      try {
        await handleFoodTruckInteraction(interaction);
      } catch (err) {
        logger.error(`❌ [FoodTruck] Command error: ${err.message}`);
      }
    });

    client.once('clientReady', async () => {
      logger.info(`🚚 Food Truck Discord Bot logged in as ${client.user.tag}`);
      await registerFoodTruckCommands(client, cfg.discordToken);
      await checkWhatsappHealth();
      setInterval(checkWhatsappHealth, 20 * 1000);
      await ensureTodaysFoodTrucksSent('startup-catchup');
    });

    await client.login(cfg.discordToken);
  } else {
    logger.info('🚚 Food Truck Service started (sharing main DISCORD_BOT_TOKEN via REST)');
    await ensureTodaysFoodTrucksSent('startup-catchup');
  }

  const rule = new schedule.RecurrenceRule();
  rule.tz = 'Asia/Tokyo';
  rule.hour = 6;
  rule.minute = 0;
  rule.second = 5;

  schedule.scheduleJob(rule, () => {
    ensureTodaysFoodTrucksSent('06:00-JST-cron', true);
  });

  logger.info('⏰ Food Truck scheduler active: checks daily at 06:00 AM JST (+ wake/WAHA catch-up)');

  setInterval(() => {
    ensureTodaysFoodTrucksSent('heartbeat');
  }, 45 * 1000);
}

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`📴 Stopping Food Truck Service (${sig})...`);
  try {
    await schedule.gracefulShutdown();
    if (client?.user) {
      client.user.setPresence({
        status: 'dnd',
        activities: [{ name: '🔴 Food Truck Bot: Offline', type: ActivityType.Watching }],
      });
      await notifyOwner('🔴 **Food Truck Bot is now OFFLINE** (service stopped).');
    }
    if (client) await client.destroy();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));

start().catch((err) => {
  logger.error(`❌ Failed to start Food Truck Service: ${err.message}`);
  process.exit(1);
});
