'use strict';

// 表紙の欄(⑥入退院年月日・⑦担当期間など)から読んだ値を確かめる部品

const { parseDates } = require('../docx/reporttext');
const { admissionTypeUnique, isIsoDate } = require('../docx/reportfacts');
const { addDaysIso } = require('../docx/datemath');

// ⑥の入院期間全体(最初の入院日〜最後の退院日)
function admissionSpan(cover) {
  if (!admissionsFullyRead(cover)) return null;
  const parsed = cover.admissions.parsed;
  return { start: parsed.map((item) => item.start).sort()[0], end: parsed.map((item) => item.end).sort().at(-1) };
}

// 指導医が交代したときは⑦-2・⑧-2 に期間が複数並ぶ。期間を合わせて、担当期間を空白なく覆うかで見る
// (つなぎ目は同じ日か翌日。1つ目の期間だけで比べると、正常な交代に必須を出すため)。
// 日付の数が奇数で期間の組が決まらないときは、確かめない(何も出さない)。
function supervisionCovers(field, care) {
  const dates = field?.dates?.length ? field.dates : (field?.parsed ? [field.parsed.start, field.parsed.end] : []);
  if (dates.length > 2 && dates.length % 2 === 1) return true;
  const all = [];
  for (let index = 0; index + 1 < dates.length; index += 2) all.push({ start: dates[index], end: dates[index + 1] });
  // 担当期間と重ならない指導期間(担当の前・後)は見ない。担当期間の中の空白だけを問う
  const periods = all
    .filter((period) => period.end >= care.start && period.start <= care.end)
    .sort((left, right) => (left.start < right.start ? -1 : 1));
  /** @type {string|null} */
  let coveredUntil = null;
  for (const period of periods) {
    if (coveredUntil === null) {
      if (period.start > care.start) return false;
      coveredUntil = period.end;
    } else if (period.start <= addDaysIso(coveredUntil, 1)) {
      if (period.end > coveredUntil) coveredUntil = period.end;
    } else break;
    if (coveredUntil !== null && coveredUntil >= care.end) return true;
  }
  return coveredUntil !== null && coveredUntil >= care.end;
}

// ⑥のすべての行を読めたか。一部の行だけ読めたときは、読めなかった行の入院形態を「ない」と確定しない。
function admissionsFullyRead(cover) {
  const parsed = cover.admissions?.parsed || [];
  if (cover.admissions?.complete === false) return false;
  if (!parsed.length || cover.admissions?.confidence === '解析不能') return false;
  if (!parsed.every((item) => item.start && item.end && admissionTypeUnique(item.type))) return false;
  const raw = String(cover.admissions?.raw || '').normalize('NFKC');
  if (!raw) return true;
  // 様式の空の行(「入院形態：　　」)は数えない。記入のある入院形態と日付の数が、読めた行の数と合うか
  const labelCount = (raw.match(/入院形態\s*[:：]\s*[^\s）)]/g) || []).length;
  return labelCount === parsed.length && parseDates(raw).length === parsed.length * 2;
}

// ⑥の生の文のうち、様式のまま何も書いていない行(「（西暦）　年　月　日～（西暦）　年　月　日（入院形態：　）」)の数。
// 年・月・日・入院形態の見出しと記号・空白のほかに文字がない記録だけを数える(日付か入院形態のどちらかを書いた記録は数えない)。
// 1件の記録が改行で分かれることがあるので、改行をつなぎ、「(入院形態:…)」の閉じかっこまでを1件とする
function admissionBlankRows(raw) {
  const text = String(raw || '').normalize('NFKC').replace(/\s+/g, '')
    .replace(/\((?:西暦|令和|平成|和暦)\)/g, '');
  return [...text.matchAll(/([^()]*)\(入院形態:([^()]*)\)/g)]
    .filter((m) => m[2] === '' && m[1].replace(/[年月日~〜～]/g, '') === '').length;
}

function isBlankValue(value) { return value === null || value === undefined || String(value).replace(/[●○・.\s]/g, '') === ''; }
function dateCovered(date, admissions) { return admissions.some((period) => period.start <= date && (!period.end || date <= period.end)); }
function latestCareEnd(cover) {
  const careEnds = [cover.inpatient_care_period?.parsed?.end, cover.outpatient_care_period?.parsed?.end].filter(isIsoDate).sort();
  if (careEnds.length) return careEnds.at(-1);
  return (cover.admissions?.parsed || []).map((item) => item.end).filter(isIsoDate).sort().at(-1) || null;
}

module.exports = { admissionSpan, supervisionCovers, admissionsFullyRead, admissionBlankRows, isBlankValue, dateCovered, latestCareEnd };
