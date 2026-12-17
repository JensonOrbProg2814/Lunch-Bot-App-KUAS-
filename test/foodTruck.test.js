const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getWeekdayLabels,
  formatFoodTruckForDiscord,
  formatFoodTruckForWhatsapp,
} = require('../src/utils/formatFoodTruck');
const foodTruckPublisher = require('../src/publishers/foodTruckPublisher');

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

test('formatFoodTruckForDiscord and formatFoodTruckForWhatsapp render bilingual Japanese & English layout', () => {
  const day = getWeekdayLabels('2026-12-17');
  assert.deepStrictEqual(day, { en: 'Thursday', ja: '木' });

  const { campusInfo, entries } = foodTruckPublisher.getEntriesForDate('2026-12-17', 'Uzumasa');
  const discordMsg = formatFoodTruckForDiscord(entries[0], campusInfo);
  const whatsappMsg = formatFoodTruckForWhatsapp(entries[0], campusInfo);

  assert.match(discordMsg, /^# 🚚 Uzumasa Campus \/ 太秦キャンパス — Thursday \(木\), 2026-12-17/);
  assert.match(discordMsg, /## 🚚 本日のキッチンカー：ゼロイチ/);
  assert.match(discordMsg, /🔥 \*\*メニュー：\*\*/);
  assert.match(discordMsg, /> 🍜 \*\*まぜそば\*\*/);
  assert.match(discordMsg, /> 🥣 \*\*アサイーボウル\*\*/);
  assert.match(discordMsg, /## 🚚 Food Truck Today: Zero Ichi/);
  assert.match(discordMsg, /🔥 \*\*Menu is:\*\*/);
  assert.match(discordMsg, /> 🍜 \*\*Maze Soba \(Soupless Mixed Noodles\)\*\*/);
  assert.match(discordMsg, /> 🥣 \*\*Acai Bowl\*\*/);

  // WhatsApp version uses *bold* instead of # headings
  assert.doesNotMatch(whatsappMsg, /^#/m);
  assert.match(whatsappMsg, /\*Uzumasa Campus \/ 太秦キャンパス — Thursday \(木\), 2026-12-17\*/);
  assert.match(whatsappMsg, /\*本日のキッチンカー：ゼロイチ\*/);
  assert.match(whatsappMsg, /\*Food Truck Today: Zero Ichi\*/);
});

test('publishFoodTrucksForDate sends to Discord & WhatsApp once and skips duplicates on re-run', async () => {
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
        discordCalls.push({ method, endpoint, content: body.content });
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

    // Check default channel routing
    assert.ok(discordCalls.some((c) => c.endpoint.includes('1582956430934278164')));
    assert.ok(discordCalls.some((c) => c.endpoint.includes('1582956460873089094')));
    assert.ok(whatsappCalls.some((c) => c.chatId === 'invite:0029VbE9FA889indJQ1mO40L'));
    assert.ok(whatsappCalls.some((c) => c.chatId === 'invite:0029VbA0ROV59PwbdaCckQ3L'));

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
