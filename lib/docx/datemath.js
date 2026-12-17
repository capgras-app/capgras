'use strict';

// 日付(YYYY-MM-DD の文字列)の計算。日・月・年の足し引き、日数、曜日。どれも UTC で数え、時刻と時差は関わらない。
// 記載チェック・AI 添削の計画(lib/ai/aiplan.js)・申請セットの確認(lib/application-set/application-set.js)が共通で使う日付の計算。受け取るのは実在する日付の YYYY-MM-DD だけ(形の確かめは呼ぶ側。lib/docx/reportfacts.js の isIsoDate)。
// 年齢のように意味のある数え方(満年齢・N歳に達する日)は lib/docx/reportfacts.js、実在する日付かどうかは lib/docx/reporttext.js の isoDate。

function isoOf(year, month, day) { return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; }

function addDaysIso(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// 曜日(0 = 日曜 〜 6 = 土曜)
function dayOfWeek(iso) { return new Date(`${iso}T00:00:00Z`).getUTCDay(); }

// Nヶ月後の同じ日。その月に同じ日がない(1月31日の1ヶ月後など)ときは月末にし、clamped を立てる
function addMonthsIso(iso, months) {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return { iso: isoOf(target.getUTCFullYear(), target.getUTCMonth() + 1, Math.min(d, last)), clamped: d > last };
}

// 同じ月日の n 年前。2月29日は前の年が平年なら2月28日にする。
function subtractYears(isoDate, years) {
  const [year, month, day] = isoDate.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year - years, month, 0)).getUTCDate();
  return `${year - years}-${String(month).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}

// start から end までの日数(同じ日は 0。end が前なら負)
function daysBetween(start, end) { return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000); }

module.exports = { addDaysIso, addMonthsIso, dayOfWeek, daysBetween, isoOf, subtractYears };
