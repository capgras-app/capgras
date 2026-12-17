'use strict';

// 本文の段落・文・日付を読む部品

const { isoDate, westernYear, WRITTEN_DATE_PATTERN } = require('../docx/reporttext');

const BODY_DATE_TOKEN = /(?:(西暦|昭和|平成|令和)\s*)?(\d{1,4}|元|[Xx])\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日|(\d{1,2})\s*月\s*(\d{1,2})\s*日|(\d{1,2})\s*時(?:\s*(\d{1,2})\s*分)?|(\d{1,2}):(\d{2})|(同日|同時刻|同時)|(翌|後日|日後|週間後|月後|日目|その後|数日)/g;

function resolveMonthDay(month, day, span) {
  const startYear = Number(span.start.slice(0, 4));
  const endYear = Number(span.end.slice(0, 4));
  const inside = [];
  for (let year = startYear; year <= endYear; year += 1) {
    const iso = isoDate(year, month, day);
    if (iso && iso >= span.start && iso <= span.end) inside.push(iso);
  }
  if (inside.length === 1) return inside[0];
  if (inside.length === 0 && startYear === endYear) return isoDate(startYear, month, day);
  return null;
}

function bodyDateTokens(sentence, span) {
  const tokens = [];
  for (const match of sentence.matchAll(BODY_DATE_TOKEN)) {
    const at = match.index;
    if (match[3] !== undefined) {
      const year = /^[Xx]$/.test(match[2]) ? null : westernYear(match[1], match[2]);
      const iso = year === null ? resolveMonthDay(Number(match[3]), Number(match[4]), span) : isoDate(year, Number(match[3]), Number(match[4]));
      tokens.push({ kind: 'date', at, iso });
    } else if (match[5] !== undefined) {
      tokens.push({ kind: 'date', at, iso: resolveMonthDay(Number(match[5]), Number(match[6]), span) });
    } else if (match[7] !== undefined) {
      tokens.push({ kind: 'time', at, minutes: Number(match[7]) * 60 + Number(match[8] || 0) });
    } else if (match[9] !== undefined) {
      tokens.push({ kind: 'time', at, minutes: Number(match[9]) * 60 + Number(match[10]) });
    } else if (match[11] !== undefined) {
      tokens.push({ kind: match[11] === '同日' ? 'sameDay' : 'sameTime', at });
    } else {
      tokens.push({ kind: 'relative', at });
    }
  }
  return tokens;
}

// 日付と、その直後の文脈(同じ文の終わりまで、60字まで。「…17時30分、後見人に説明の上、同意を得て医療保護入院とした」
// のように、入院の語が日付から離れることがあるため)
function writtenDatesWithContext(text) {
  const out = [];
  const normalized = String(text || '').normalize('NFKC');
  for (const match of normalized.matchAll(BODY_DATE_PATTERN)) {
    const year = westernYear(match[1], match[2]);
    const iso = year === null ? null : isoDate(year, Number(match[3]), Number(match[4]));
    if (!iso) continue;
    const rest = normalized.slice(match.index + match[0].length);
    out.push({ iso, after: rest.slice(0, Math.max(0, Math.min(60, rest.search(/[。\n]|$/)))) });
  }
  return out;
}

// 本文の書き方(層2・層4)。医師が書いた本文の行を見る。physician_text は差分の範囲を改行でつないだもので、原文にない
// 改行ができることがあるので、行は節の原文(text)の改行で分け、医師が書いた部分に含まれる行だけを残す
// bodySectionEntries は節の ID つき(指摘を body.<節の ID> に付けるとき)
function bodySectionEntries(report) {
  return Object.entries(report.body?.sections || {}).map(([id, section]) => {
    const physician = String(section?.physician_text || '').replace(/\s+/g, '');
    if (!physician) return { id, lines: [] };
    return { id, lines: String(section?.text || section?.physician_text || '').split(/\n/).map((line) => line.trim())
      .filter((line) => line && physician.includes(line.replace(/\s+/g, ''))) };
  }).filter((entry) => entry.lines.length);
}
function bodySections(report) { return bodySectionEntries(report).map((entry) => entry.lines); }
function bodyParagraphs(report) { return bodySections(report).flat(); }

// かぎ括弧・丸括弧の中の句点を〔に置き換える(会話文「…思った。」と言った。は1文。字数は変えない)
// 括弧の対応は、行をまたいで欄・節の全体で追う(会話文の途中で改行することがある)。括弧の種類ごとに対応を見て(全角・
// 半角は同じとみなす)、閉じ忘れ・種類の違う閉じがあれば null(対応が決まらない)
const QUOTE_PAIRS = { '「': '」', '『': '』', '(': ')' };
const QUOTE_CLOSERS = new Set(Object.values(QUOTE_PAIRS));
function maskQuotedPeriods(text) {
  const stack = [];
  let out = '';
  for (const ch of String(text || '')) {
    const n = ch.normalize('NFKC');
    if (QUOTE_PAIRS[n]) stack.push(QUOTE_PAIRS[n]);
    else if (QUOTE_CLOSERS.has(n) && stack.pop() !== n) return null;
    out += stack.length && ch === '。' ? '〔' : ch;
  }
  return stack.length ? null : out;
}

// 文の途中の改行は次の行とつなぐ: 行が読点・助詞(「より」は2字の語として)で終わるか、次の行が助詞で始まるとき。
// 見出しの行(【】・＜＞で始まる)とはつながない(見出しは呼び出し側がつないだあとで除く)
const BROKEN_LINE_END = /(?:[、,をにがはでとのへやも]|より)$/;
const BROKEN_LINE_START = /^(?:[をにがはでとのへやも、,]|より)/;
function joinBrokenLines(lines) {
  const out = [];
  const heading = (line) => /^[【<＜]/.test(String(line).normalize('NFKC'));
  for (const line of lines) {
    const previous = out.at(-1);
    const joins = previous != null && !heading(previous) && !heading(line)
      && (BROKEN_LINE_END.test(previous.normalize('NFKC').trim()) || BROKEN_LINE_START.test(String(line).normalize('NFKC').trim()));
    if (joins) out[out.length - 1] = previous + line;
    else out.push(line);
  }
  return out;
}

// 本文の文から、「提出」ごとに届の種類と提出日を取る。入院日と提出日が並ぶことがある
// (「6月20日に入院し、6月28日に入院届を提出した」「7月5日、6月20日に入院した患者の入院届を提出した」)ので、
// 直後に「入院」「退院」が続く日付は入退院の日付として除く。提出日の候補がちょうど1つでなければ判定しない。
const BODY_DATE_PATTERN = new RegExp(WRITTEN_DATE_PATTERN.source, 'g');
function bodySubmissions(sentence) {
  const text = String(sentence).normalize('NFKC');
  const out = [];
  let from = 0;
  for (const action of text.matchAll(/提出/g)) {
    const segment = text.slice(from, action.index);
    from = action.index + action[0].length;
    const kinds = [...segment.matchAll(/入院届|退院届/g)];
    if (!kinds.length) continue;
    const candidates = [];
    for (const match of segment.matchAll(BODY_DATE_PATTERN)) {
      const after = segment.slice(match.index + match[0].length, match.index + match[0].length + 6);
      if (/^\s*(?:に|の|から|より)?\s*(?:入院|退院)(?!届)/.test(after)) continue;
      const year = westernYear(match[1], match[2]);
      const iso = year === null ? null : isoDate(year, Number(match[3]), Number(match[4]));
      if (iso) candidates.push(iso);
    }
    out.push({ body: true, kind: kinds[kinds.length - 1][0] === '退院届' ? 'discharge' : 'admission', submitted: candidates.length === 1 ? candidates[0] : null });
  }
  return out;
}

module.exports = { bodyDateTokens, writtenDatesWithContext, bodySectionEntries, bodySections, bodyParagraphs, maskQuotedPeriods, joinBrokenLines, bodySubmissions };
