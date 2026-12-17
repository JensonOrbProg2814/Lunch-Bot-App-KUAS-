/**
 * src/utils/formatFoodTruck.js
 *
 * Bilingual (Japanese + English) message formatters for daily KUAS Food Truck
 * (Kitchen Car / キッチンカー) posts on Discord and WhatsApp Channels.
 */

const EN_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const JA_DAYS = ['日', '月', '火', '水', '木', '金', '土'];

const DEFAULT_CAMPUS_INFO = {
  Uzumasa: {
    campusEn: 'Uzumasa Campus',
    campusJa: '太秦キャンパス',
    hoursJa: '10:30 ～ 14:00（スイーツのみ 16:00）',
    hoursEn: '10:30 AM – 2:00 PM (Sweets until 4:00 PM)',
    noticeJa: '変更・出店中止、または売切次第終了となる場合があります。',
    noticeEn: 'Schedule is subject to change/cancellation. May close early if sold out.',
  },
  Kameoka: {
    campusEn: 'Kameoka Campus',
    campusJa: '亀岡キャンパス',
    hoursJa: '11:00 ～ 15:00',
    hoursEn: '11:00 AM – 3:00 PM',
    noticeJa: '変更・出店中止、または売切次第終了となる場合があります。',
    noticeEn: 'Schedule is subject to change/cancellation. May close early if sold out.',
  },
};

/**
 * Derive English and Japanese weekday names from a `YYYY-MM-DD` date string.
 *
 * @param {string} dateStr e.g. '2026-12-17'
 * @returns {{en: string, ja: string}}
 */
function getWeekdayLabels(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  const dow = utcDate.getUTCDay();
  return {
    en: EN_DAYS[dow] || '',
    ja: JA_DAYS[dow] || '',
  };
}

/**
 * Format a Food Truck schedule entry for Discord (using `#` big heading,
 * `##` medium truck headings, `**bold**` menu label, and `>` quote lists).
 *
 * @param {{
 *   campus: 'Uzumasa'|'Kameoka',
 *   date: string,
 *   truckNameJa: string,
 *   truckNameEn: string,
 *   items: Array<{emoji?: string, ja: string, en: string}>
 * }} entry
 * @param {object} [campusInfoMap]
 * @returns {string}
 */
function formatFoodTruckForDiscord(entry, campusInfoMap = DEFAULT_CAMPUS_INFO, options = {}) {
  const info = campusInfoMap?.[entry.campus] || DEFAULT_CAMPUS_INFO[entry.campus] || DEFAULT_CAMPUS_INFO.Uzumasa;
  const day = getWeekdayLabels(entry.date);

  const jaLines = (entry.items || []).map((it) => `> ${it.emoji ? `${it.emoji} ` : ''}**${it.ja}**`);
  const enLines = (entry.items || []).map((it) => `> ${it.emoji ? `${it.emoji} ` : ''}**${it.en}**`);

  const roleId = options?.roleId ? String(options.roleId).trim() : '';
  const headerLines = roleId
    ? [`<@&${roleId}>`, `# 🚚 ${info.campusEn} / ${info.campusJa} — ${day.en} (${day.ja}), ${entry.date}`]
    : [`# 🚚 ${info.campusEn} / ${info.campusJa} — ${day.en} (${day.ja}), ${entry.date}`];

  return [
    ...headerLines,
    '',
    `## 🚚 本日のキッチンカー：${entry.truckNameJa}`,
    '🔥 **メニュー：**',
    ...jaLines,
    '',
    '━━━━━━━━━━━━━━━━━━━━━━',
    '',
    `## 🚚 Food Truck Today: ${entry.truckNameEn}`,
    '🔥 **Menu is:**',
    ...enLines,
    '',
    '━━━━━━━━━━━━━━━━━━━━━━',
    `🕚 **営業時間：** ${info.hoursJa}`,
    `🕚 **Hours:** ${info.hoursEn}`,
    `⚠️ *${info.noticeJa}*`,
    `⚠️ *${info.noticeEn}*`,
  ].join('\n');
}

/**
 * Format a Food Truck schedule entry for WhatsApp Channels (using WhatsApp
 * `*bold*`, `_italic_`, and `>` quoted food items — no raw `#` heading tokens).
 *
 * @param {object} entry
 * @param {object} [campusInfoMap]
 * @returns {string}
 */
function formatFoodTruckForWhatsapp(entry, campusInfoMap = DEFAULT_CAMPUS_INFO) {
  const info = campusInfoMap?.[entry.campus] || DEFAULT_CAMPUS_INFO[entry.campus] || DEFAULT_CAMPUS_INFO.Uzumasa;
  const day = getWeekdayLabels(entry.date);

  const jaLines = (entry.items || []).map((it) => `> ${it.emoji ? `${it.emoji} ` : ''}*${it.ja}*`);
  const enLines = (entry.items || []).map((it) => `> ${it.emoji ? `${it.emoji} ` : ''}*${it.en}*`);

  return [
    `🚚 *${info.campusEn} / ${info.campusJa} — ${day.en} (${day.ja}), ${entry.date}*`,
    '',
    `🚚 *本日のキッチンカー：${entry.truckNameJa}*`,
    '🔥 *メニュー：*',
    ...jaLines,
    '',
    '━━━━━━━━━━━━━━━━━━━━━━',
    '',
    `🚚 *Food Truck Today: ${entry.truckNameEn}*`,
    '🔥 *Menu is:*',
    ...enLines,
    '',
    '━━━━━━━━━━━━━━━━━━━━━━',
    `🕚 *営業時間：* ${info.hoursJa}`,
    `🕚 *Hours:* ${info.hoursEn}`,
    `⚠️ _${info.noticeJa}_`,
    `⚠️ _${info.noticeEn}_`,
  ].join('\n');
}

module.exports = {
  DEFAULT_CAMPUS_INFO,
  getWeekdayLabels,
  formatFoodTruckForDiscord,
  formatFoodTruckForWhatsapp,
};
