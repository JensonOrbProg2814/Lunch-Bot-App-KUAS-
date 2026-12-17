/**
 * src/interactions/foodTruckCommands.js
 *
 * Slash commands for the dedicated Food Truck Discord Bot (`Food Truck Bot`):
 *   - `/status`        — Live WhatsApp/WAHA status, channels, & next scheduled trucks
 *   - `/preview`       — Private (ephemeral) preview of today's or any date's truck post
 *   - `/dispatch`      — Admin-only manual send/retry (`send`) & diagnostics (`status`)
 *   - `/dispatchtest`  — Admin-only test post inside channel `1506473251919101972`
 *                        (`#cafeteria-maintenance`) WITHOUT any role ping!
 */

const {
  SlashCommandBuilder,
  PermissionsBitField,
  MessageFlags,
  REST,
  Routes,
} = require('discord.js');
const logger = require('../utils/logger');
const whatsappPublisher = require('../publishers/whatsappPublisher');
const foodTruckPublisher = require('../publishers/foodTruckPublisher');
const { formatFoodTruckForDiscord } = require('../utils/formatFoodTruck');
const { todayCampus } = require('../utils/campusDate');

const DEFAULT_ADMIN_ROLE_ID = '1312000457077686304';
const DEFAULT_OWNER_DISCORD_ID = '747445428731117679';
const DEFAULT_DISPATCH_TEST_CHANNEL_ID = '1506473251919101972';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function getAdminRoleIds() {
  const raw = (process.env.DASHBOARD_ADMIN_ROLE_ID || DEFAULT_ADMIN_ROLE_ID).trim();
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^\d{17,20}$/.test(id));
}

function getDispatchTestChannelId() {
  return (process.env.FOOD_TRUCK_DISPATCH_TEST_CHANNEL_ID || DEFAULT_DISPATCH_TEST_CHANNEL_ID).trim();
}

/**
 * Verify whether a Discord GuildMember is an authorised admin (holds role
 * `1312000457077686304` / `DASHBOARD_ADMIN_ROLE_ID`, matches `BOT_ADMIN_ID`,
 * or has Discord `Administrator` permission).
 */
function isFoodTruckAdmin(member) {
  if (!member) return false;

  const userId = String(member.id || member.user?.id || '');
  const ownerId = (process.env.BOT_ADMIN_ID || DEFAULT_OWNER_DISCORD_ID).trim();
  if (ownerId && userId === ownerId) return true;

  const allowedRoles = getAdminRoleIds();
  const cache = member.roles?.cache;
  if (cache && typeof cache.has === 'function') {
    if (allowedRoles.some((id) => cache.has(id))) return true;
  } else if (Array.isArray(member.roles)) {
    if (allowedRoles.some((id) => member.roles.includes(id))) return true;
  }

  const perms = member.permissions;
  if (perms && typeof perms.has === 'function') {
    return perms.has(PermissionsBitField.Flags.Administrator) || perms.has('Administrator');
  }
  return false;
}

/**
 * Slash command definitions registered by the Food Truck Bot.
 */
function buildFoodTruckCommands() {
  return [
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('Check Food Truck Bot status, WhatsApp bridge, and upcoming trucks'),

    new SlashCommandBuilder()
      .setName('preview')
      .setDescription('Privately preview today’s or any date’s Food Truck post')
      .addStringOption((opt) =>
        opt
          .setName('campus')
          .setDescription('Campus to preview')
          .setRequired(false)
          .addChoices(
            { name: 'Uzumasa Campus', value: 'Uzumasa' },
            { name: 'Kameoka Campus', value: 'Kameoka' }
          )
      )
      .addStringOption((opt) =>
        opt
          .setName('date')
          .setDescription('Optional date in YYYY-MM-DD (defaults to today JST)')
          .setRequired(false)
      ),

    new SlashCommandBuilder()
      .setName('dispatch')
      .setDescription('Admin controls: manually send Food Truck updates or inspect status')
      .addSubcommand((sub) =>
        sub
          .setName('send')
          .setDescription('Manually send Food Truck post(s) to Discord (with role ping) & WhatsApp')
          .addStringOption((opt) =>
            opt
              .setName('campus')
              .setDescription('Campus to send (omit for both)')
              .setRequired(false)
              .addChoices(
                { name: 'Uzumasa Campus', value: 'Uzumasa' },
                { name: 'Kameoka Campus', value: 'Kameoka' }
              )
          )
          .addStringOption((opt) =>
            opt
              .setName('date')
              .setDescription('Optional date in YYYY-MM-DD (defaults to today JST)')
              .setRequired(false)
          )
          .addBooleanOption((opt) =>
            opt
              .setName('force')
              .setDescription('Force re-send even if already posted today')
              .setRequired(false)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('status')
          .setDescription('View full Food Truck Bot diagnostic status (WhatsApp, channels, roles)')
      ),

    new SlashCommandBuilder()
      .setName('dispatchtest')
      .setDescription('Admin-only: send a test Food Truck post in #cafeteria-maintenance WITHOUT role ping')
      .addStringOption((opt) =>
        opt
          .setName('campus')
          .setDescription('Campus to test (defaults to both if scheduled)')
          .setRequired(false)
          .addChoices(
            { name: 'Uzumasa Campus', value: 'Uzumasa' },
            { name: 'Kameoka Campus', value: 'Kameoka' }
          )
      )
      .addStringOption((opt) =>
        opt
          .setName('date')
          .setDescription('Optional YYYY-MM-DD date (defaults to today JST or next scheduled truck)')
          .setRequired(false)
      ),
  ];
}

/**
 * Register all Food Truck Bot slash commands directly into each guild the bot
 * is in so they appear immediately (no 1-hour global propagation delay).
 */
async function registerFoodTruckCommands(client, token) {
  const appId = client.application?.id || client.user?.id;
  if (!appId || !token) return;

  const rest = new REST({ version: '10' }).setToken(token);
  const body = buildFoodTruckCommands().map((c) => c.toJSON());

  for (const guild of client.guilds.cache.values()) {
    try {
      await rest.put(Routes.applicationGuildCommands(appId, guild.id), { body });
      logger.info(`✅ [FoodTruck] Registered ${body.length} slash command(s) in ${guild.name} (${guild.id})`);
    } catch (err) {
      logger.warn(`⚠️ [FoodTruck] Could not register guild commands in ${guild.name}: ${err.message}`);
    }
  }
}

async function getWhatsappStatusText(apiUrl) {
  try {
    const session = await whatsappPublisher.getSession({ apiUrl });
    if (session && session.status === 'WORKING') {
      return `🟢 Online (${session.me?.pushName || 'Connected'})`;
    }
    return `🔴 Offline (${session?.status || 'Disconnected'})`;
  } catch {
    return '🔴 Offline (WAHA not running)';
  }
}

async function buildStatusReply() {
  const cfg = foodTruckPublisher.getConfig();
  const today = todayCampus();
  const waStatus = await getWhatsappStatusText(cfg.wahaApiUrl);

  const nextUzu = foodTruckPublisher.getNextEntryForCampus('Uzumasa', today).entry;
  const nextKam = foodTruckPublisher.getNextEntryForCampus('Kameoka', today).entry;

  const uzuDeliveredDc = foodTruckPublisher.wasDelivered(today, 'Uzumasa', 'discord');
  const uzuDeliveredWa = foodTruckPublisher.wasDelivered(today, 'Uzumasa', 'whatsapp');
  const kamDeliveredDc = foodTruckPublisher.wasDelivered(today, 'Kameoka', 'discord');
  const kamDeliveredWa = foodTruckPublisher.wasDelivered(today, 'Kameoka', 'whatsapp');

  const lines = [
    '🚚 **Food Truck Bot — Live Status**',
    '',
    `• **WhatsApp Bridge (WAHA):** ${waStatus}`,
    `• **Schedule:** Daily at **6:00 AM JST** (Today JST: \`${today}\`)`,
    '',
    '**Channels & Role Pings:**',
    `• **Uzumasa:** <#${cfg.discordChannels.Uzumasa}> · Role <@&${cfg.discordRoles.Uzumasa}> · WhatsApp configured`,
    `• **Kameoka:** <#${cfg.discordChannels.Kameoka}> · Role <@&${cfg.discordRoles.Kameoka}> · WhatsApp configured`,
    `• **Test Channel:** <#${getDispatchTestChannelId()}> (\`/dispatchtest\` — no ping)`,
    '',
    '**Next Scheduled Food Trucks:**',
    nextUzu
      ? `• **Uzumasa:** \`${nextUzu.date}\` — **${nextUzu.truckNameJa} / ${nextUzu.truckNameEn}**${nextUzu.date === today ? ` (Discord: ${uzuDeliveredDc ? '✅' : '⏳'}, WhatsApp: ${uzuDeliveredWa ? '✅' : '⏳'})` : ''}`
      : '• **Uzumasa:** None remaining in current monthly schedule',
    nextKam
      ? `• **Kameoka:** \`${nextKam.date}\` — **${nextKam.truckNameJa} / ${nextKam.truckNameEn}**${nextKam.date === today ? ` (Discord: ${kamDeliveredDc ? '✅' : '⏳'}, WhatsApp: ${kamDeliveredWa ? '✅' : '⏳'})` : ''}`
      : '• **Kameoka:** None remaining in current monthly schedule',
  ];

  return {
    content: lines.join('\n'),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

/**
 * Handle incoming slash commands on the Food Truck Discord Bot.
 */
async function handleFoodTruckInteraction(interaction, deps = {}) {
  if (!interaction?.isChatInputCommand?.()) return false;

  const cmd = interaction.commandName;
  const publisher = deps.publisher || foodTruckPublisher;

  // ── /status ──────────────────────────────────────────────────────────────
  if (cmd === 'status') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const reply = await buildStatusReply();
    await interaction.editReply({ content: reply.content, allowedMentions: { parse: [] } });
    return true;
  }

  // ── /preview ─────────────────────────────────────────────────────────────
  if (cmd === 'preview') {
    const campus = interaction.options.getString('campus') || null;
    const rawDate = interaction.options.getString('date')?.trim() || null;

    if (rawDate && !DATE_RE.test(rawDate)) {
      await interaction.reply({
        content: `❌ Invalid date \`${rawDate}\`. Use \`YYYY-MM-DD\` (e.g. \`${todayCampus()}\`).`,
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const targetDate = rawDate || todayCampus();
    let { campusInfo, entries } = publisher.getEntriesForDate(targetDate, campus);

    // If no date specified and nothing today, fall back to the next scheduled truck
    if (!rawDate && entries.length === 0) {
      const campuses = campus ? [campus] : ['Uzumasa', 'Kameoka'];
      const upcoming = [];
      for (const c of campuses) {
        const next = publisher.getNextEntryForCampus(c, targetDate);
        campusInfo = next.campusInfo;
        if (next.entry) upcoming.push(next.entry);
      }
      entries = upcoming;
    }

    if (entries.length === 0) {
      await interaction.reply({
        content: `📭 No Food Truck scheduled${rawDate ? ` on \`${rawDate}\`` : ' upcoming'} for ${campus || 'either campus'}.`,
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const rendered = entries
      .map((entry) => formatFoodTruckForDiscord(entry, campusInfo, { roleId: null }))
      .join('\n\n────────────────────────\n\n');

    await interaction.reply({
      content: rendered.slice(0, 1990),
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return true;
  }

  // ── Admin-only commands: /dispatch & /dispatchtest ───────────────────────
  if (cmd === 'dispatch' || cmd === 'dispatchtest') {
    if (!interaction.inGuild()) {
      await interaction.reply({
        content: `❌ Run \`/${cmd}\` inside the server so your admin role can be verified.`,
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    if (!isFoodTruckAdmin(interaction.member)) {
      const roles = getAdminRoleIds().map((id) => `<@&${id}>`).join(', ');
      await interaction.reply({
        content: `🔒 **Access Denied** — only admins (${roles || 'Administrator'}) can run \`/${cmd}\`.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return true;
    }

    // ── /dispatchtest (channel-locked to 1506473251919101972, NO role ping) ─
    if (cmd === 'dispatchtest') {
      const testChannelId = getDispatchTestChannelId();
      if (interaction.channelId !== testChannelId) {
        await interaction.reply({
          content: `❌ Please run \`/dispatchtest\` inside <#${testChannelId}> so test posts never clutter other channels.`,
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }

      const campus = interaction.options.getString('campus') || null;
      const rawDate = interaction.options.getString('date')?.trim() || null;

      if (rawDate && !DATE_RE.test(rawDate)) {
        await interaction.reply({
          content: `❌ Invalid date \`${rawDate}\`. Use \`YYYY-MM-DD\` (e.g. \`${todayCampus()}\`).`,
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const targetDate = rawDate || todayCampus();
      let { campusInfo, entries } = publisher.getEntriesForDate(targetDate, campus);
      let usedFallbackDate = false;

      if (!rawDate && entries.length === 0) {
        const campuses = campus ? [campus] : ['Uzumasa', 'Kameoka'];
        const upcoming = [];
        for (const c of campuses) {
          const next = publisher.getNextEntryForCampus(c, targetDate);
          campusInfo = next.campusInfo;
          if (next.entry) upcoming.push(next.entry);
        }
        entries = upcoming;
        usedFallbackDate = entries.length > 0;
      }

      if (entries.length === 0) {
        await interaction.editReply({
          content: `📭 No Food Truck scheduled${rawDate ? ` on \`${rawDate}\`` : ' upcoming'} for ${campus || 'either campus'}. Try specifying \`date:2026-12-22\`.`,
        });
        return true;
      }

      const targetChannel = interaction.channel || (await interaction.client.channels.fetch(testChannelId));
      const sentLabels = [];

      for (const entry of entries) {
        // Deliberately NO role ping and empty allowedMentions so nobody gets pinged!
        const textNoPing = formatFoodTruckForDiscord(entry, campusInfo, { roleId: null });
        await targetChannel.send({
          content: textNoPing,
          allowedMentions: { parse: [] },
        });
        sentLabels.push(`**${entry.campus}** (${entry.date} — ${entry.truckNameJa} / ${entry.truckNameEn})`);
      }

      await interaction.editReply({
        content:
          `✅ **Test post sent in <#${testChannelId}> WITHOUT role ping!**\n` +
          sentLabels.map((l) => `• ${l}`).join('\n') +
          (usedFallbackDate ? '\n*(No truck scheduled today, so the next scheduled date was previewed.)*' : ''),
      });
      return true;
    }

    // ── /dispatch (send / status) ───────────────────────────────────────────
    const sub = interaction.options.getSubcommand();
    if (sub === 'status') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const reply = await buildStatusReply();
      await interaction.editReply({ content: reply.content, allowedMentions: { parse: [] } });
      return true;
    }

    if (sub === 'send') {
      const campus = interaction.options.getString('campus') || null;
      const rawDate = interaction.options.getString('date')?.trim() || null;
      const force = Boolean(interaction.options.getBoolean('force'));

      if (rawDate && !DATE_RE.test(rawDate)) {
        await interaction.reply({
          content: `❌ Invalid date \`${rawDate}\`. Use \`YYYY-MM-DD\`.`,
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const targetDate = rawDate || todayCampus();

      const summary = await publisher.publishFoodTrucksForDate({
        date: targetDate,
        campus,
        force,
        pingRole: true,
      });

      if (summary.scheduled === 0) {
        await interaction.editReply({
          content: `📭 No Food Truck scheduled on \`${targetDate}\`${campus ? ` for ${campus}` : ''}.`,
        });
        return true;
      }

      const detailLines = summary.results.map(
        (r) => `• **${r.campus}** (${r.truckNameEn}): Discord=\`${r.discord}\`, WhatsApp=\`${r.whatsapp}\``
      );

      await interaction.editReply({
        content: [
          `🚚 **Food Truck Dispatch Summary (\`${summary.date}\`)**`,
          `• Discord sent: **${summary.discordSent}** · WhatsApp sent: **${summary.whatsappSent}** · Skipped: ${summary.skipped} · Failed: ${summary.failed}`,
          ...detailLines,
        ].join('\n'),
      });
      return true;
    }
  }

  return false;
}

module.exports = {
  DEFAULT_ADMIN_ROLE_ID,
  DEFAULT_DISPATCH_TEST_CHANNEL_ID,
  getAdminRoleIds,
  getDispatchTestChannelId,
  isFoodTruckAdmin,
  buildFoodTruckCommands,
  registerFoodTruckCommands,
  handleFoodTruckInteraction,
};
