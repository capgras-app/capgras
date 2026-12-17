'use strict';

// 祝日・休日の計算と、届出の期限が休日に当たるときの延ばし方

const { addDaysIso, dayOfWeek, isoOf } = require('../docx/datemath');

// 10日期限の数え方(厚労省Q&A Q3-8): 初日不算入で翌日から起算した10日以内(=基準日+10日の日付まで)。
// 到達主義(自治体への到達日で判断)。10日目が土日祝日・年末年始(12月29日〜1月3日)の場合は直後の平日まで可。
// 年末年始は、自治体への届出の期限が自治体の休日に当たれば翌日に延びる(地方自治法第4条の2第4項)ためで、
// 都道府県の休日の条例は年末年始を休日に含めている。
// 祝日は国民の祝日を計算で求める(振替休日・国民の休日、2019年の即位の祝日、2020・2021年の五輪の移動を含む)。
function deadlineWithHolidayExtension(referenceIso) {
  let deadline = addDaysIso(referenceIso, 10);
  while (isNonBusinessDay(deadline)) deadline = addDaysIso(deadline, 1);
  return deadline;
}

function isNonBusinessDay(iso) { const dow = dayOfWeek(iso); return dow === 0 || dow === 6 || isYearEndHoliday(iso) || japaneseHolidays(Number(iso.slice(0, 4))).has(iso); }

function isYearEndHoliday(iso) { const monthDay = iso.slice(5); return monthDay >= '12-29' || monthDay <= '01-03'; }

const HOLIDAY_CACHE = new Map();
function japaneseHolidays(year) {
  if (HOLIDAY_CACHE.has(year)) return HOLIDAY_CACHE.get(year);
  const dates = [];
  const fixed = [[1, 1], [2, 11], [4, 29], [5, 3], [5, 4], [5, 5], [11, 3], [11, 23]];
  if (year >= 2020) fixed.push([2, 23]); // 天皇誕生日
  else if (year <= 2018) fixed.push([12, 23]);
  // 2019年は天皇の即位の日(5月1日)と即位礼正殿の儀の日(10月22日)。4月30日・5月2日は下の国民の休日で入る
  if (year === 2019) fixed.push([5, 1], [10, 22]);
  // 2020・2021年は東京五輪の特別措置法で海の日・スポーツの日・山の日を移した
  const olympic = { 2020: [[7, 23], [7, 24], [8, 10]], 2021: [[7, 22], [7, 23], [8, 8]] }[year];
  if (olympic) fixed.push(...olympic);
  else {
    if (year >= 2016) fixed.push([8, 11]); // 山の日
    dates.push(nthMonday(year, 7, 3));  // 海の日
    dates.push(nthMonday(year, 10, 2)); // スポーツの日
  }
  for (const [month, day] of fixed) dates.push(isoOf(year, month, day));
  dates.push(nthMonday(year, 1, 2));  // 成人の日
  dates.push(nthMonday(year, 9, 3));  // 敬老の日
  dates.push(isoOf(year, 3, equinoxDay(year, 'spring'))); // 春分の日(略算)
  dates.push(isoOf(year, 9, equinoxDay(year, 'autumn'))); // 秋分の日(略算)
  const base = new Set(dates);
  // 振替休日: 祝日が日曜のとき、その後の最初の祝日でない日
  for (const iso of [...base]) {
    if (dayOfWeek(iso) !== 0) continue;
    let substitute = addDaysIso(iso, 1);
    while (base.has(substitute)) substitute = addDaysIso(substitute, 1);
    base.add(substitute);
  }
  // 国民の休日: 前日と翌日が祝日である平日(敬老の日と秋分の日の間で発生しうる)
  for (const iso of [...base]) {
    const middle = addDaysIso(iso, 1);
    if (!base.has(middle) && base.has(addDaysIso(iso, 2)) && dayOfWeek(middle) !== 0) base.add(middle);
  }
  HOLIDAY_CACHE.set(year, base);
  return base;
}
function nthMonday(year, month, nth) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (8 - first.getUTCDay()) % 7;
  return isoOf(year, month, 1 + offset + (nth - 1) * 7);
}

// 春分・秋分の略算式(1980〜2099年で有効とされる一般式)
function equinoxDay(year, type) {
  const base = type === 'spring' ? 20.8431 : 23.2488;
  return Math.floor(base + 0.242194 * (year - 1980)) - Math.floor((year - 1980) / 4);
}

module.exports = { deadlineWithHolidayExtension };
