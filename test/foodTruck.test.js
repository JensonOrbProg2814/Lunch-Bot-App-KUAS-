const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MessageFlags } = require('discord.js');
const {
  getWeekdayLabels,
  formatFoodTruckForDiscord,
  formatFoodTruckForWhatsapp,
} = require('../src/utils/formatFoodTruck');
const foodTruckPublisher = require('../src/publishers/foodTruckPublisher');
const {
  PANEL_CONTENT,
  NOTIFICATION_ROLES,
  BUTTON_PREFIX,
  buildNotificationPanelPayload,
  ensureNotificationPanelPosted,
  handleFoodNotificationButton,
} = require('../src/interactions/foodServicesNotifications');
const {
  DEFAULT_ADMIN_ROLE_ID,
  DEFAULT_DISPATCH_TEST_CHANNEL_ID,
  handleFoodTruckInteraction,
} = require('../src/interactions/foodTruckCommands');

test('December 2026 schedule JSON loads all 18 Uzumasa and 6 Kameoka food truck dates cleanly', () => {
  const schedule = foodTruckPublisher.loadSchedule();
  assert.strictEqual(schedule.month, '2026-12');

  const uzu = schedule.entries.filter((e) => e.campus === 'Uzumasa');
  const kam = schedule.entries.filter((e) => e.campus === 'Kameoka');
  assert.strictEqual(uzu.length, 18);
  assert.strictEqual(kam.length, 6);

  // Verify Dec 17 Uzumasa (Zero Ichi: Maze Soba & Acai Bowl)
  const dec17 = foodTruckPublisher.getEntriesForDate('2026-12-17');
  assert.strictEqual(dec17.entries.length, 1);
  assert.strictEqual(dec17.entries[0].campus, 'Uzumasa');
  assert.strictEqual(dec17.entries[0].truckNameJa, 'ゼロイチ');
  assert.strictEqual(dec17.entries[0].truckNameEn, 'Zero Ichi');

  // Verify Dec 22 has BOTH Uzumasa (888kitchen) and Kameoka (HAMID FOOD)
  const dec22 = foodTruckPublisher.getEntriesForDate('2026-12-22');
  assert.strictEqual(dec22.entries.length, 2);

  // Verify Dec 25 has 0 food trucks on both campuses
  const dec25 = foodTruckPublisher.getEntriesForDate('2026-12-25');
  assert.strictEqual(dec25.entries.length, 0);
});

test('formatFoodTruckForDiscord and formatFoodTruckForWhatsapp render bilingual layout and optional role ping', () => {
  const day = getWeekdayLabels('2026-12-17');
  assert.deepStrictEqual(day, { en: 'Thursday', ja: '木' });

  const { campusInfo, entries } = foodTruckPublisher.getEntriesForDate('2026-12-17', 'Uzumasa');
  const discordMsg = formatFoodTruckForDiscord(entries[0], campusInfo);
  const discordPinged = formatFoodTruckForDiscord(entries[0], campusInfo, { roleId: '1583119266784223254' });
  const whatsappMsg = formatFoodTruckForWhatsapp(entries[0], campusInfo);

  assert.match(discordMsg, /^# 🚚 Uzumasa Campus \/ 太秦キャンパス — Thursday \(木\), 2026-12-17/);
  assert.doesNotMatch(discordMsg, /<@&/);
  assert.match(discordPinged, /^<@&1583119266784223254>\n# 🚚 Uzumasa Campus/);
  assert.match(discordMsg, /## 🚚 本日のキッチンカー：ゼロイチ/);
  assert.match(discordMsg, /🔥 \*\*メニュー：\*\*/);
  assert.match(discordMsg, /> 🍜 \*\*まぜそば\*\*/);
  assert.match(discordMsg, /> 🥣 \*\*アサイーボウル\*\*/);
  assert.match(discordMsg, /## 🚚 Food Truck Today: Zero Ichi/);
  assert.match(discordMsg, /🔥 \*\*Menu is:\*\*/);
  assert.match(discordMsg, /> 🍜 \*\*Maze Soba \(Soupless Mixed Noodles\)\*\*/);
  assert.match(discordMsg, /> 🥣 \*\*Acai Bowl\*\*/);

  // WhatsApp version uses *bold* instead of # headings and never contains Discord role pings
  assert.doesNotMatch(whatsappMsg, /^#/m);
  assert.doesNotMatch(whatsappMsg, /<@&/);
  assert.match(whatsappMsg, /\*Uzumasa Campus \/ 太秦キャンパス — Thursday \(木\), 2026-12-17\*/);
  assert.match(whatsappMsg, /\*本日のキッチンカー：ゼロイチ\*/);
  assert.match(whatsappMsg, /\*Food Truck Today: Zero Ichi\*/);
});

test('publishFoodTrucksForDate includes role pings on Discord (not WhatsApp) and skips duplicates on re-run', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foodtruck-test-'));
  const statePath = path.join(tmpDir, 'state.json');

  const prevToken = process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN;
  process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN = 'dummy_test_token';

  const discordCalls = [];
  const whatsappCalls = [];

  try {
    // 1. Day with both campuses (2026-12-22: Uzumasa + Kameoka)
    const firstRun = await foodTruckPublisher.publishFoodTrucksForDate({
      date: '2026-12-22',
      statePath,
      discordRestFn: async (method, endpoint, _tok, body) => {
        discordCalls.push({ method, endpoint, content: body.content, allowedMentions: body.allowed_mentions });
        return { id: 'msg123' };
      },
      whatsappSendFn: async (chatId, text) => {
        whatsappCalls.push({ chatId, text });
        return { id: 'wa123' };
      },
    });

    assert.strictEqual(firstRun.scheduled, 2);
    assert.strictEqual(firstRun.discordSent, 2);
    assert.strictEqual(firstRun.whatsappSent, 2);
    assert.strictEqual(discordCalls.length, 2);
    assert.strictEqual(whatsappCalls.length, 2);

    // Check default channel routing & role pings
    const uzuCall = discordCalls.find((c) => c.endpoint.includes('1582956430934278164'));
    const kamCall = discordCalls.find((c) => c.endpoint.includes('1582956460873089094'));
    assert.ok(uzuCall);
    assert.ok(kamCall);
    assert.ok(uzuCall.content.startsWith('<@&1583119266784223254>\n'));
    assert.deepStrictEqual(uzuCall.allowedMentions, { roles: ['1583119266784223254'] });
    assert.ok(kamCall.content.startsWith('<@&1583119534276091967>\n'));
    assert.deepStrictEqual(kamCall.allowedMentions, { roles: ['1583119534276091967'] });

    assert.ok(whatsappCalls.some((c) => c.chatId === 'invite:0029VbE9FA889indJQ1mO40L'));
    assert.ok(whatsappCalls.some((c) => c.chatId === 'invite:0029VbA0ROV59PwbdaCckQ3L'));
    for (const wa of whatsappCalls) {
      assert.doesNotMatch(wa.text, /<@&/);
    }

    // 2. Second run on the same date skips everything unless force=true
    const secondRun = await foodTruckPublisher.publishFoodTrucksForDate({
      date: '2026-12-22',
      statePath,
      discordRestFn: async () => {
        throw new Error('Should not re-send Discord');
      },
      whatsappSendFn: async () => {
        throw new Error('Should not re-send WhatsApp');
      },
    });

    assert.strictEqual(secondRun.discordSent, 0);
    assert.strictEqual(secondRun.whatsappSent, 0);
    assert.strictEqual(secondRun.skipped, 4);

    // 3. Date with no food trucks (2026-12-25) sends nothing
    const emptyDay = await foodTruckPublisher.publishFoodTrucksForDate({
      date: '2026-12-25',
      statePath,
    });
    assert.strictEqual(emptyDay.scheduled, 0);
    assert.strictEqual(emptyDay.discordSent, 0);
    assert.strictEqual(emptyDay.whatsappSent, 0);
  } finally {
    if (prevToken === undefined) delete process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN;
    else process.env.FOOD_TRUCK_DISCORD_BOT_TOKEN = prevToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Food Services Notification 4-button panel builds correctly, avoids duplicates, and toggles roles ephemerally', async () => {
  const payload = buildNotificationPanelPayload();
  assert.strictEqual(payload.content, PANEL_CONTENT);
  assert.strictEqual(payload.components.length, 1);

  const buttons = payload.components[0].toJSON().components;
  assert.strictEqual(buttons.length, 4);
  assert.deepStrictEqual(
    buttons.map((b) => ({ label: b.label, custom_id: b.custom_id })),
    [
      { label: 'Uzumaza Cafeteria', custom_id: `${BUTTON_PREFIX}1506489425943592993` },
      { label: 'Kameoka Cafeteria', custom_id: `${BUTTON_PREFIX}1512354242768142416` },
      { label: 'Uzumaza Food Truck', custom_id: `${BUTTON_PREFIX}1583119266784223254` },
      { label: 'Kameoka Food Truck', custom_id: `${BUTTON_PREFIX}1583119534276091967` },
    ]
  );

  // ensureNotificationPanelPosted posts once and skips when already present
  const sentMessages = [];
  const fakeChannel = {
    name: 'food-services',
    messages: {
      fetch: async () => new Map(sentMessages.map((m) => [m.id, m])),
    },
    send: async (msg) => {
      const created = { id: `m_${sentMessages.length + 1}`, author: { id: 'bot1' }, ...msg };
      sentMessages.push(created);
      return created;
    },
  };
  const fakeClient = {
    user: { id: 'bot1' },
    channels: { fetch: async () => fakeChannel },
  };

  const firstPost = await ensureNotificationPanelPosted(fakeClient);
  assert.strictEqual(firstPost.posted, true);
  assert.strictEqual(sentMessages.length, 1);

  const secondPost = await ensureNotificationPanelPosted(fakeClient);
  assert.strictEqual(secondPost.posted, false);
  assert.strictEqual(secondPost.reason, 'already_exists');
  assert.strictEqual(sentMessages.length, 1);

  // Test toggling each of the 4 roles ON then OFF with ephemeral (non-PM) replies
  const roleSet = new Set();
  for (const roleDef of NOTIFICATION_ROLES) {
    const replies = [];
    const makeInteraction = () => ({
      isButton: () => true,
      inGuild: () => true,
      customId: `${BUTTON_PREFIX}${roleDef.roleId}`,
      user: { tag: 'student#0001' },
      member: {
        roles: {
          cache: { has: (id) => roleSet.has(id) },
          add: async (id) => roleSet.add(id),
          remove: async (id) => roleSet.delete(id),
        },
      },
      reply: async (r) => replies.push(r),
    });

    // 1st click → subscribe
    const handled1 = await handleFoodNotificationButton(makeInteraction());
    assert.strictEqual(handled1, true);
    assert.strictEqual(roleSet.has(roleDef.roleId), true);
    assert.strictEqual(replies[0].flags, MessageFlags.Ephemeral);
    assert.match(replies[0].content, new RegExp(`Subscribed to ${roleDef.label}`));

    // 2nd click → unsubscribe
    const handled2 = await handleFoodNotificationButton(makeInteraction());
    assert.strictEqual(handled2, true);
    assert.strictEqual(roleSet.has(roleDef.roleId), false);
    assert.strictEqual(replies[1].flags, MessageFlags.Ephemeral);
    assert.match(replies[1].content, new RegExp(`Unsubscribed from ${roleDef.label}`));
  }
});

test('/dispatchtest enforces admin role, channel 1506473251919101972, and sends WITHOUT role ping', async () => {
  function makeCommandInteraction({ channelId, roles = [], userId = '999', campus = 'Uzumasa', date = '2026-12-17' }) {
    const replies = [];
    const edits = [];
    const channelPosts = [];
    return {
      replies,
      edits,
      channelPosts,
      interaction: {
        isChatInputCommand: () => true,
        inGuild: () => true,
        commandName: 'dispatchtest',
        channelId,
        member: {
          id: userId,
          roles: { cache: new Map(roles.map((r) => [r, true])) },
          permissions: { has: () => false },
        },
        options: {
          getString: (name) => (name === 'campus' ? campus : name === 'date' ? date : null),
        },
        channel: {
          send: async (payload) => {
            channelPosts.push(payload);
            return { id: 'testmsg' };
          },
        },
        reply: async (r) => replies.push(r),
        deferReply: async () => {},
        editReply: async (r) => edits.push(r),
      },
    };
  }

  // 1. Non-admin rejected
  const nonAdmin = makeCommandInteraction({ channelId: DEFAULT_DISPATCH_TEST_CHANNEL_ID, roles: [] });
  await handleFoodTruckInteraction(nonAdmin.interaction);
  assert.strictEqual(nonAdmin.replies.length, 1);
  assert.match(nonAdmin.replies[0].content, /Access Denied/);
  assert.strictEqual(nonAdmin.channelPosts.length, 0);

  // 2. Admin in wrong channel rejected
  const wrongChannel = makeCommandInteraction({ channelId: '1582956430934278164', roles: [DEFAULT_ADMIN_ROLE_ID] });
  await handleFoodTruckInteraction(wrongChannel.interaction);
  assert.strictEqual(wrongChannel.replies.length, 1);
  assert.match(wrongChannel.replies[0].content, new RegExp(DEFAULT_DISPATCH_TEST_CHANNEL_ID));
  assert.strictEqual(wrongChannel.channelPosts.length, 0);

  // 3. Admin in #cafeteria-maintenance (1506473251919101972) succeeds WITHOUT any role ping
  const validAdmin = makeCommandInteraction({ channelId: DEFAULT_DISPATCH_TEST_CHANNEL_ID, roles: [DEFAULT_ADMIN_ROLE_ID] });
  await handleFoodTruckInteraction(validAdmin.interaction);
  assert.strictEqual(validAdmin.channelPosts.length, 1);
  assert.doesNotMatch(validAdmin.channelPosts[0].content, /<@&/);
  assert.deepStrictEqual(validAdmin.channelPosts[0].allowedMentions, { parse: [] });
  assert.match(validAdmin.channelPosts[0].content, /Zero Ichi/);
  assert.strictEqual(validAdmin.edits.length, 1);
  assert.match(validAdmin.edits[0].content, /WITHOUT role ping/);
});
