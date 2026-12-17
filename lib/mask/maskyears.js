'use strict';

// 置き換えの計画: 年を基準の年からの差(X年・X+1年)か伏せ字(〔年1〕)にする置き換えと、その戻し
const { YEAR_KANJI, findYears } = require('../docx/years');

// 日付の直後の曜日(「5月3日（金）」「5/3(金・祝)」「5月3日金曜日」)と、日付の前に書いた曜日(「金曜日の5月3日」)。
// 月日と曜日の組から実の年が絞れるため伏せる。
// 曜日の1字だけを置き換える(「（〔曜日〕）」「〔曜日〕曜日」)。日付と離れた曜日(「毎週金曜」)と、回数の「週3日（月・水・金）」は
// 年を絞らないので伏せない。伏せた生年月日の後ろの曜日(「〔生年月日〕（火）」)も伏せる(mask は実値を伏せたあとの文で探すため)
const WEEKDAY_DATE_END = '(?:(?<!週[ \t　]*[0-9０-９]*)[0-9０-９][ \t　]*日|[0-9０-９][ \t　]*[/／][ \t　]*[0-9０-９]{1,2}|(?:[RHSTＲＨＳＴ][ \t　]*[0-9０-９]{1,2}|[0-9０-９]{2,4})[ \t　]*[.．\\-－][ \t　]*[0-9０-９]{1,2}[ \t　]*[.．\\-－][ \t　]*[0-9０-９]{1,2}|〔生年月日〕)[ \t　]*';
// 英字の曜日の略し方と全部の綴り(大文字・小文字を問わない。正規表現の i の修飾子は Node 22 で読めないので字ごとに書く)
const caseless = (word) => [...word].map((char) => `[${char}${char.toUpperCase()}]`).join('');
const ENGLISH_WEEKDAY = `(?:${caseless('mon')}(?:${caseless('day')})?|${caseless('tue')}(?:${caseless('sday')}|${caseless('s')})?|${caseless('wed')}(?:${caseless('nesday')})?`
  + `|${caseless('thu')}(?:${caseless('rsday')}|${caseless('rs')}|${caseless('r')})?|${caseless('fri')}(?:${caseless('day')})?|${caseless('sat')}(?:${caseless('urday')})?|${caseless('sun')}(?:${caseless('day')})?)`;
// 括弧の中に並べた曜日・祝日(「（土・日）」「（日祝）」「（金・祝）」)
const WEEKDAY_IN_PAREN = '(?:[月火水木金土日](?:曜日?)?|祝日?|休日?|祭日?)';
// どの形も曜日の字(漢字1字か英字の綴りの1字目)で始まる。先頭でその字だけを先に見る(見ないと、文の1字ごとに重い後読みを試す。
// 当たる所は変わらない)
const WEEKDAY_FIRST_CHAR = '[月火水木金土日MmTtWwFfSs]';
const WEEKDAY_PATTERN = new RegExp(`(?=${WEEKDAY_FIRST_CHAR})(?:${[
  // 括弧の中は2つまで(「（月・水・金）」のような3つ以上は、通う曜日の予定のことが多い)
  `(?<=${WEEKDAY_DATE_END}[（(［【\\[][ \t　]*)[月火水木金土日](?=(?:曜日?)?(?:[ \t　]*[・･、]?[ \t　]*${WEEKDAY_IN_PAREN})?[ \t　]*[）)］】\\]])`,
  `(?<=${WEEKDAY_DATE_END}[（(［【\\[][ \t　]*${WEEKDAY_IN_PAREN}[ \t　]*[・･、]?[ \t　]*)[月火水木金土日](?=(?:曜日?)?[ \t　]*[）)］】\\]])`,
  `(?<=${WEEKDAY_DATE_END})[月火水木金土日](?=曜)`,
  // 読点・中点・「の」「は」「が」を挟んだ曜日(「5月24日、金曜日に」「5月24日の金曜日」「5月24日は金曜で」)
  `(?<=${WEEKDAY_DATE_END}(?:[、，,・･]|の|は|が)[ \t　]*)[月火水木金土日](?=曜)`,
  // 英字の曜日(「5月24日(Fri)」「5/24 (FRIDAY)」)。略し方と全部の綴りだけ(「(Monitoring)」は曜日でない)
  `(?<=${WEEKDAY_DATE_END}[（(［【\\[][ \t　]*)${ENGLISH_WEEKDAY}\\.?(?=[ \t　]*[）)］】\\]])`,
  // 日付の前に書いた曜日(「金曜日の5月24日」「金曜、5/24」「金曜日の2024年5月24日」)。後ろが薬の量・点数(「月曜日 1/2錠」「金曜日、3.5点」)なら日付でない
  `[月火水木金土日](?=曜日?[ \t　]*(?:の|[、，,])?[ \t　]*(?:(?:${YEAR_KANJI})[ \t　]*|(?:[0-9０-９]{4}|(?:大正|昭和|平成|令和|㍽|㍼|㍻|㋿)[ \t　]*(?:[0-9０-９]{1,2}|元)|[RHSTＲＨＳＴrhstｒｈｓｔ][ \t　]*[.．]?[ \t　]*[0-9０-９]{1,2})[ \t　]*[/／.．][ \t　]*)?[0-9０-９]{1,2}[ \t　]*(?:月[ \t　]*[0-9０-９]{1,2}[ \t　]*日|[/／][ \t　]*[0-9０-９]{1,2}(?![0-9０-９.．]|[ \t　]*(?:錠|包|量|mg|ｍｇ|g|ｇ|点|に減|に増))))`,
].join('|')})`, 'gu');

// 年を相対にする基準の年(X年)。⑥の最初の入院日 → ⑦-1 の始まり → 申請日 の順に探す。
// どれも読めなければ null で、そのときは医師が書いた年を伏せ字にする(buildMask の hiddenYearToken)
function findYearBase(report) {
  const admissionStart = report.cover?.admissions?.parsed?.find((item) => item?.start)?.start;
  const careStart = report.cover?.inpatient_care_period?.parsed?.start;
  const applicationDate = report.cover?.application_date?.value;
  for (const [source, value] of [['admission', admissionStart], ['care_period', careStart], ['application_date', applicationDate]]) {
    const match = String(value || '').match(/^(\d{4})-/);
    if (match) return { year: Number(match[1]), source };
  }
  return null;
}

// 日付の基準日(XYZ 式の X年Y月Z日)。基準の年(findYearBase)と同じ所の日(YYYY-MM-DD)
function findDateBase(report) {
  const admissionStart = report.cover?.admissions?.parsed?.find((item) => item?.start)?.start;
  const careStart = report.cover?.inpatient_care_period?.parsed?.start;
  const applicationDate = report.cover?.application_date?.value;
  for (const [source, value] of [['admission', admissionStart], ['care_period', careStart], ['application_date', applicationDate]]) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return { iso: String(value), source };
  }
  return null;
}

// 年を「X年」「X+1年」の相対年にする置き換え
const relativeYearLabel = (admissionYear) => (year) => {
  const delta = year - admissionYear;
  return delta === 0 ? 'X年' : `X${delta > 0 ? '+' : ''}${delta}年`;
};

// 文の中の年(西暦・和暦だけ・和暦の頭文字・西暦と和暦の併記)を見つけ、label(実年) の文に置き換える範囲を返す。
// 併記は和暦側から実年を逆算できないよう対全体を置き換える。
// ranges があれば、医師が書いた範囲の年だけを置き換える。差分抽出では「年」「（令和　年）」の字は様式の側と一致し、
// 数字だけが医師の範囲になるので、年の数字(と「元」・漢数字)のどれかが医師の範囲に入るかで見る。様式の固定文の年はそのまま残る
/**
 * @param {string} text
 * @param {Function} label
 * @param {any[]|null} [ranges]
 * @param {number} [documentOffset]
 */
function collectYearOperations(text, label, ranges = null, documentOffset = 0) {
  const source = String(text);
  const operations = [];
  const physician = (start, end) => {
    if (!ranges) return true;
    for (const digits of source.slice(start, end).matchAll(/[0-9０-９]+|元|[一二三四五六七八九十]+/gu)) {
      const from = documentOffset + start + /** @type {number} */ (digits.index);
      const to = from + digits[0].length;
      if (ranges.some((range) => from >= range.start && to <= range.end)) return true;
    }
    return false;
  };
  // 年の書き方(西暦・和暦・和暦の頭文字・西暦と和暦の併記)の読み取りは lib/docx/years.js(日付の置き換えと同じ形)
  for (const { start, end, year } of findYears(source)) {
    if (year === null || !physician(start, end)) continue;
    operations.push({ start, end, replacement: label(year), kind: 'year', year });
  }
  return operations;
}

// 日付に添えた曜日(WEEKDAY_PATTERN)を token の伏せ字(どの曜日も同じ〔曜日〕)に置き換える範囲。ranges があれば、医師が書いた範囲の曜日だけ
/**
 * @param {string} text
 * @param {(day: string) => string} token
 * @param {any[]|null} [ranges]
 * @param {number} [documentOffset]
 */
function collectWeekdayOperations(text, token, ranges = null, documentOffset = 0) {
  const operations = [];
  for (const match of String(text).matchAll(WEEKDAY_PATTERN)) {
    const start = /** @type {number} */ (match.index);
    const end = start + match[0].length;
    if (ranges && !ranges.some((range) => documentOffset + start >= range.start && documentOffset + end <= range.end)) continue;
    operations.push({ start, end, replacement: token(match[0]), kind: 'weekday' });
  }
  return operations;
}

function collectPhysicianDocumentRanges(report) {
  const offsets = new Map((report.document?.offsets || []).map((item) => [item.internal_id, item]));
  const ranges = [];
  for (const range of report.diff?.physicianRanges || []) {
    const unit = offsets.get(range.internal_id);
    if (!unit || !Number.isInteger(range.start) || !Number.isInteger(range.end)) continue;
    ranges.push({ start: unit.start + range.start, end: unit.start + range.end });
  }
  return ranges;
}

function unmaskRelativeYears(text, admissionYear) {
  return String(text).replace(/X(?:([+-])(\d+))?年/g, (whole, sign, amount) => {
    const delta = amount ? Number(amount) * (sign === '-' ? -1 : 1) : 0;
    return `${admissionYear + delta}年`;
  });
}

module.exports = { collectPhysicianDocumentRanges, collectWeekdayOperations, collectYearOperations, findDateBase, findYearBase, relativeYearLabel, unmaskRelativeYears };
