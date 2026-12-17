/**
 * src/foodTruckService.js
 *
 * Automated 6:00 AM JST Food Truck (Kitchen Car) Scheduler & Catch-Up Service
 * for Discord (`#food-trucks-uzumaza` & `#food-trucks-kameoka`) and WhatsApp
 * Channels (Uzumasa & Kameoka).
 *
 * Runs automatically alongside WAHA & the Lunch Relay inside `Start-Lunch-Relay.bat`
 * (`npm run start:all`), or standalone via `npm run foodtruck:service`.
 */

require('dotenv').config();

const schedule = require('node-schedule');
const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const logger = require('./utils/logger');
const whatsappPublisher = require('./publishers/whatsappPublisher');
const foodTruckPublisher = require('./publishers/foodTruckPublisher');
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

async function notifyOwner(content) {
  if (!client || !client.isReady() || !OWNER_ID) return;
  try {
    const user = await client.users.fetch(OWNER_ID);
    if (user) await user.send({ content });
  } catch {
    // ignore DM errors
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

/**
 * Check if today (after 06:00 JST, or on startup when `allowBeforeSix` is true
 * only after 06:00 JST) has any undelivered Food Trucks for Discord or WhatsApp,
 * and deliver whichever platforms have not yet received today's post.
 */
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

    // Don't send a new day's food truck between 00:00 and 05:59 AM JST — wait for 6:00 AM!
    if (!forceTime && nowJstHour < 6) return;

    const today = todayCampus();
    const { entries } = foodTruckPublisher.getEntriesForDate(today);
    if (entries.length === 0) return;

    const wahaWorking = await isWahaReady();

    // Check whether anything actually remains undelivered for today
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
    client.once('clientReady', () => {
      logger.info(`🚚 Food Truck Discord Bot logged in as ${client.user.tag}`);
      try {
        client.user.setPresence({
          status: 'online',
          activities: [{ name: '🚚 Food Trucks · 6:00 AM JST', type: ActivityType.Watching }],
        });
      } catch {
        // ignore presence error
      }
      ensureTodaysFoodTrucksSent('startup-catchup');
    });

    await client.login(cfg.discordToken);
  } else {
    logger.info('🚚 Food Truck Service started (sharing main DISCORD_BOT_TOKEN via REST)');
    await ensureTodaysFoodTrucksSent('startup-catchup');
  }

  // Primary daily 6:00 AM JST schedule (every day — skips days with no truck)
  const rule = new schedule.RecurrenceRule();
  rule.tz = 'Asia/Tokyo';
  rule.hour = 6;
  rule.minute = 0;
  rule.second = 5;

  schedule.scheduleJob(rule, () => {
    ensureTodaysFoodTrucksSent('06:00-JST-cron', true);
  });

  logger.info('⏰ Food Truck scheduler active: checks daily at 06:00 AM JST (+ wake/WAHA catch-up)');

  // 45-second catch-up heartbeat so if WAHA finishes connecting 10s after boot,
  // or the laptop wakes from sleep at 7:30 AM, pending posts go out right away.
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
