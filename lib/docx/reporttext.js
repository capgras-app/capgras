'use strict';

// レポートの文から値を読む小さな部品(書いた日付の形・和暦の換算・実在する日付・文字幅の正規化・診断名の整え)。
// DOCX・ファイル・様式の定義に依存しない。解析(lib/docx/parse.js)と記載チェック(lib/localchecks/)がそれぞれここを読む
// (lib/docx/parse.js から宣言を1字も変えずに動かした。記載チェックが解析器を読まなくてよいようにした)。
// 日付の計算(足し引き・日数・曜日)は lib/docx/datemath.js、report の値から計算する事実は lib/docx/reportfacts.js。

// 文書中の「YYYY年M月D日」形式。元号付きの「元年」も拾う(和暦だけで記載された日付を取りこぼさないため)。
// 日付の妥当性チェック(checkInvalidDates)と共有するため、パターンと年の換算をここに集約する。
const ERA_OFFSETS = Object.freeze({ 昭和: 1925, 平成: 1988, 令和: 2018 });
const WRITTEN_DATE_PATTERN = /(?:(西暦|昭和|平成|令和)\s*)?(\d{1,4}|元)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;

// 年表記を西暦の数値へ。日付として扱えないもの(元号なしの「3年」等の年数・相対表記)は null。
function westernYear(eraLabel, yearToken) {
  const offset = ERA_OFFSETS[eraLabel];
  if (yearToken === '元') return offset === undefined ? null : offset + 1;
  const year = Number(yearToken);
  if (!Number.isInteger(year)) return null;
  if (offset !== undefined) return offset + year;
  return year < 100 && eraLabel !== '西暦' ? null : year;
}

// 実在する日付なら ISO 文字列、実在しなければ(2月30日等) null。
function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const valid = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return valid ? date.toISOString().slice(0, 10) : null;
}

function parseDates(text) {
  const normalized = normalizeWidth(text);
  const dates = [];
  for (const match of normalized.matchAll(WRITTEN_DATE_PATTERN)) {
    const year = westernYear(match[1], match[2]);
    if (year === null) continue;
    const iso = isoDate(year, Number(match[3]), Number(match[4]));
    if (iso) dates.push(iso);
  }
  return dates;
}

function normalizeWidth(text) {
  return String(text || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

// 表紙②では診断名とICDコードが同じセルにあり、差分抽出値が「せん妄 05」のように
// コードの数字だけを診断名へ連結することがある。末尾のICDコードを診断名から分離する。
function cleanDiagnosis(valueToClean) {
  if (!valueToClean) return null;
  // 全角で書いたコード(「Ｆ３２」「３２．１」)も外す
  return String(valueToClean).replace(/\s*[FfＦｆ]?\s*[0-9０-９]\s*[0-9０-９](?:\s*[.．]\s*[0-9０-９]+)?\s*$/, '').trim() || null;
}

module.exports = { cleanDiagnosis, isoDate, normalizeWidth, parseDates, westernYear, WRITTEN_DATE_PATTERN };
