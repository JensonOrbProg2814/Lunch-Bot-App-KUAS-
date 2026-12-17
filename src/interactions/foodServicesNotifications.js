/**
 * src/interactions/foodServicesNotifications.js
 *
 * Interactive 4-button "Food Services Notification" role-toggle panel posted
 * in `#food-services` (channel ID `1583120404925513758`) by the WhatsApp Bot.
 *
 * Buttons:
 *   - Uzumaza Cafeteria   → role 1506489425943592993
 *   - Kameoka Cafeteria   → role 1512354242768142416
 *   - Uzumaza Food Truck  → role 1583119266784223254
 *   - Kameoka Food Truck  → role 1583119534276091967
 *
 * Pressing a button toggles the role on the member and replies with an
 * ephemeral (only-visible-to-them, non-PM) confirmation message.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const logger = require('../utils/logger');

const DEFAULT_PANEL_CHANNEL_ID = '1583120404925513758';
const BUTTON_PREFIX = 'food_notify_role:';

const PANEL_CONTENT =
  '**Food Services Notification, press the button if you wish to be pinged for every update. To not get any notifications, press the button again.**';

const NOTIFICATION_ROLES = [
  {
    key: 'uzumasa_cafeteria',
    label: 'Uzumaza Cafeteria',
    emoji: '🍱',
    roleId: '1506489425943592993',
    style: ButtonStyle.Primary,
  },
  {
    key: 'kameoka_cafeteria',
    label: 'Kameoka Cafeteria',
    emoji: '🍱',
    roleId: '1512354242768142416',
    style: ButtonStyle.Primary,
  },
  {
    key: 'uzumasa_food_truck',
    label: 'Uzumaza Food Truck',
    emoji: '🚚',
    roleId: '1583119266784223254',
    style: ButtonStyle.Success,
  },
  {
    key: 'kameoka_food_truck',
    label: 'Kameoka Food Truck',
    emoji: '🚚',
    roleId: '1583119534276091967',
    style: ButtonStyle.Success,
  },
];

function getPanelChannelId() {
  return (process.env.FOOD_SERVICES_PANEL_CHANNEL_ID || DEFAULT_PANEL_CHANNEL_ID).trim();
}

/**
 * Build the Discord message payload containing the notification prompt and all
 * 4 role-toggle buttons.
 */
function buildNotificationPanelPayload() {
  const row = new ActionRowBuilder().addComponents(
    NOTIFICATION_ROLES.map((item) =>
      new ButtonBuilder()
        .setCustomId(`${BUTTON_PREFIX}${item.roleId}`)
        .setLabel(item.label)
        .setEmoji(item.emoji)
        .setStyle(item.style)
    )
  );

  return {
    content: PANEL_CONTENT,
    components: [row],
  };
}

/**
 * Ensure the 4-button notification panel exists in `#food-services`
 * (`1583120404925513758`). Skips posting if this bot has already posted the
 * panel there (so restarts never create duplicates).
 *
 * @param {import('discord.js').Client} client
 * @param {{force?: boolean, channelId?: string}} [options]
 * @returns {Promise<{posted: boolean, messageId?: string|null, reason?: string}>}
 */
async function ensureNotificationPanelPosted(client, options = {}) {
  const channelId = options.channelId || getPanelChannelId();
  if (!channelId) return { posted: false, reason: 'no_channel_id' };

  const channel = await client.channels.fetch(channelId).catch((err) => {
    logger.warn(`⚠️ [NotifyPanel] Could not fetch channel ${channelId}: ${err.message}`);
    return null;
  });

  if (!channel || typeof channel.send !== 'function') {
    return { posted: false, reason: 'channel_unavailable' };
  }

  if (!options.force && channel.messages) {
    const recent = await channel.messages.fetch({ limit: 25 }).catch(() => null);
    if (recent) {
      const existing = [...recent.values()].find(
        (m) =>
          m.author?.id === client.user?.id &&
          typeof m.content === 'string' &&
          m.content.includes('Food Services Notification') &&
          Array.isArray(m.components) &&
          m.components.length > 0
      );
      if (existing) {
        logger.debug(`ℹ️ [NotifyPanel] Panel already exists in #${channel.name || channelId} (${existing.id})`);
        return { posted: false, messageId: existing.id, reason: 'already_exists' };
      }
    }
  }

  const sent = await channel.send(buildNotificationPanelPayload());
  logger.info(`📢 [NotifyPanel] Posted 4-button Food Services Notification panel in #${channel.name || channelId} (${sent.id})`);
  return { posted: true, messageId: sent.id };
}

/**
 * Handle a click on one of the 4 Food Services Notification buttons.
 * Toggles the matching role and replies with an ephemeral (only visible to the
 * clicking user, NOT a DM) confirmation message.
 *
 * @param {import('discord.js').Interaction} interaction
 * @returns {Promise<boolean>} true if handled
 */
async function handleFoodNotificationButton(interaction) {
  if (!interaction?.isButton?.()) return false;
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(BUTTON_PREFIX)) return false;

  const roleId = customId.slice(BUTTON_PREFIX.length).trim();
  const roleDef = NOTIFICATION_ROLES.find((r) => r.roleId === roleId);
  if (!roleDef) return false;

  if (!interaction.inGuild() || !interaction.member) {
    await interaction.reply({
      content: '❌ Please press this button inside the server.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  try {
    const member = interaction.member;
    const hasRole = Boolean(
      member.roles?.cache?.has?.(roleId) ||
        (Array.isArray(member.roles) && member.roles.includes(roleId))
    );

    if (hasRole) {
      await member.roles.remove(roleId, 'Unsubscribed via Food Services Notification button');
      await interaction.reply({
        content:
          `🔕 **Unsubscribed from ${roleDef.label}!**\n` +
          `Removed <@&${roleId}> — you will no longer be pinged for **${roleDef.label}** updates.\n` +
          '*(Press the button again anytime to re-subscribe.)*',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    } else {
      await member.roles.add(roleId, 'Subscribed via Food Services Notification button');
      await interaction.reply({
        content:
          `🔔 **Subscribed to ${roleDef.label}!**\n` +
          `Added <@&${roleId}> — you will now be pinged for every **${roleDef.label}** update.\n` +
          '*(Press the button again anytime to unsubscribe.)*',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }
  } catch (err) {
    logger.error(`❌ [NotifyPanel] Failed toggling role ${roleId} for ${interaction.user?.tag}: ${err.message}`);
    const replyPayload = {
      content:
        `❌ Could not update your **${roleDef.label}** role (\`${err.message}\`).\n` +
        'Make sure the bot has **Manage Roles** permission above the notification roles.',
      flags: MessageFlags.Ephemeral,
    };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(replyPayload).catch(() => {});
    } else {
      await interaction.reply(replyPayload).catch(() => {});
    }
  }

  return true;
}

module.exports = {
  DEFAULT_PANEL_CHANNEL_ID,
  BUTTON_PREFIX,
  PANEL_CONTENT,
  NOTIFICATION_ROLES,
  getPanelChannelId,
  buildNotificationPanelPayload,
  ensureNotificationPanelPosted,
  handleFoodNotificationButton,
};
