'use strict';

// 文の中の年の書き方(西暦・和暦・和暦の頭文字・西暦と和暦の併記)を読み取る。マスキングにも Word 出力にも属さない共通の読み取りで、
// 日付・年の置き換え(lib/mask/)と、AI の引用を Word の文に照らすときの年の正規化(lib/export/comment-anchor.js)が使う。
// ほかのファイルを読まない(lib/docx/reporttext.js と同じく、DOCX・様式の定義に依存しない)。

const N = '[0-9０-９]';
// 数字と字の間に入りうる空白・ゼロ幅文字
const GAP = `[ \\t\\u00a0\\u3000\\u200b\\u200c\\u200d\\u2060\\ufeff]*`;
// 数字の途中に入りうるゼロ幅文字(見た目は「2015年」のままで、数字の並びが切れる)
const ZERO_WIDTH = '[\\u200b\\u200c\\u200d\\u2060\\ufeff]';
const ZERO_WIDTH_RE = /[\u200b\u200c\u200d\u2060\ufeff]/gu;
// 元号は合字(「㍻」「㋿」)も含む(NFKC にする前の文で照らすため、1字の形も書く)
const ERA_NAMES = ['大正', '昭和', '平成', '令和', '㍽', '㍼', '㍻', '㋿'];
const ERA = `(?:${ERA_NAMES.join('|')})`;
const ERA_BASE = { 大正: 1911, 昭和: 1925, 平成: 1988, 令和: 2018, '㍽': 1911, '㍼': 1925, '㍻': 1988, '㋿': 2018, T: 1911, S: 1925, H: 1988, R: 2018 };
// 年(西暦・西暦と和暦の併記・和暦・和暦の頭文字)。併記は和暦側から実年を逆算できないよう対ごと置き換える。
// 併記の「年」は前・括弧の中・後ろのどこかか、どこにもない(「2015年（平成27年）」「2015（平成27）年」「2015（平成27年）」「2015年（H27）」
// 「平成27（2015）年」「平成27（2015年）」「平成27（2015）」)。併記の形を先に置く(西暦だけ・和暦だけの形が先に当たると、括弧の片方の年が残るため)。
// 和暦の頭文字(H27年・H.27年・h27年)は英字・数字のすぐ後ろのもの(型番・略語の「IHS3年」、時間の「24h 3年」)を除く。
// 頭文字だけの年は、後ろが年数の言い方(「年前」「年後」「年間」「年ぶり」「年目」)なら除く(「HDS-R 2年前」「PANSS R 2年前」は
// 検査名と年数)。和暦の年は「H27年前半」「H27年後半」「H27年前後」「H27年後期」と書くので、これらは除かない。
// 前の「-」や空白では除かない(除くと「MRI-H27年」「MRI H27年」の年が実年のまま残るため)。
// 期間・並べた年(「2015～2016年」「平成27～28年」「平成27・28年」)の、「年」のない前の年も年とみる。
// 世紀・元号を略した後ろの年(「2015～16年」の「16年」)は findYears が前の年から読む。
// 区切りは期間の記号だけにする(「から」「、」のあとの「N年」は「令和元年頃から2年以上」「2000年に発症し、20年以上」のように年数が多く、
// 年か年数かを字面で決められないため。文の中の「、28年に転院」「同28年」は置き換えず、送る前に利用者が確かめる)。
// 実年を残すより年数を年と読み違えるほうを許す(読み違えても、送る文で年が相対年・伏せ字になるだけ)。
// 日付・年の置き換え(lib/mask/maskdates.js・lib/mask/maskyears.js)と、Word のコメントの位置決め(lib/export/comment-anchor.js)がこの形を使う
const WESTERN_FIRST_CHARS = '12１２';
const WESTERN = `[${WESTERN_FIRST_CHARS}](?:${ZERO_WIDTH}*${N}){3}`;
const TWO_DIGITS = `${N}(?:${ZERO_WIDTH}*${N})?`;
const ERA_NUMBER = `(?:${TWO_DIGITS}|元)`;
// 漢数字の和暦の年(「平成二十七年」「令和二年」)。元号の名を書いたときだけ読む(漢数字だけの「十年来」は年数)
const KANJI_NUMBER = '(?:[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])';
// 頭文字は大文字・小文字・全角(「h27年」「ｈ２７年」)
const INITIAL_CHARS = 'RHSTＲＨＳＴrhstｒｈｓｔ';
const ERA_INITIAL = `(?<![A-Za-zＡ-Ｚａ-ｚ0-9０-９])[${INITIAL_CHARS}](?:${GAP}[.．])?`;
const YEAR_COUNT_AFTER = `(?!${GAP}(?:前(?![半後期])|後(?![半期])|間|ぶり|目))`;
const ERA_YEAR = `(?:${ERA}${GAP}(?:${ERA_NUMBER}|${KANJI_NUMBER})|${ERA_INITIAL}${GAP}${ERA_NUMBER})`;
// 期間・並べた年の区切りの記号。長音符「ー」は語の一部に多いので含めない
const SEPARATOR_MARK = '[～〜~∼－\\-−‐–—―・･/／]';
const SEPARATOR = `${GAP}${SEPARATOR_MARK}${GAP}`;
// 期間・並べた年の前の、「年」のない年(「2015～2016年」の「2015」、「平成27～28年」の「平成27」)。区切りの後ろが年のときだけ年とみる。
// 後ろが年数の言い方なら除く(「HDS-R 1～2年前」は検査名と年数、「CK 1500～2年前」は検査の値と年数)
const SEPARATED_TO_YEAR = `(?=${SEPARATOR}(?:${WESTERN}|${ERA_YEAR}|${TWO_DIGITS}|${KANJI_NUMBER})${GAP}年${YEAR_COUNT_AFTER})`;
// どの形も西暦の1字目・元号の名の1字目・頭文字のどれかで始まる。先頭でその字だけを先に見る(見ないと、文の1字ごとに
// 下の形を全部試し、日付・曜日の置き換えでこの形を埋め込んだ照らしも重くなる。当たる所は変わらない)
const YEAR_FIRST_CHAR = `[${WESTERN_FIRST_CHARS}${ERA_NAMES.map((name) => name[0]).join('')}${INITIAL_CHARS}]`;
const YEAR_KANJI = `(?=${YEAR_FIRST_CHAR})(?:(?<w>${WESTERN})${GAP}年${GAP}[（(]${GAP}${ERA_YEAR}(?:${GAP}年)?${GAP}[）)]`
  + `|(?<w2>${WESTERN})${GAP}[（(]${GAP}${ERA_YEAR}(?:${GAP}年)?${GAP}[）)]${GAP}年`
  + `|(?<w6>${WESTERN})${GAP}[（(]${GAP}${ERA_YEAR}${GAP}年${GAP}[）)]`
  + `|${ERA_YEAR}${GAP}年${GAP}[（(]${GAP}(?<w3>${WESTERN})(?:${GAP}年)?${GAP}[）)]`
  + `|${ERA_YEAR}${GAP}[（(]${GAP}(?<w4>${WESTERN})(?:${GAP}年)?${GAP}[）)]${GAP}年`
  + `|${ERA_YEAR}${GAP}[（(]${GAP}(?<w7>${WESTERN})${GAP}年${GAP}[）)]`
  + `|(?<w9>${WESTERN})${GAP}[（(]${GAP}${ERA_YEAR}${GAP}[）)]`
  + `|${ERA_YEAR}${GAP}[（(]${GAP}(?<w10>${WESTERN})${GAP}[）)]`
  + `|(?<w5>${WESTERN})${GAP}年`
  + `|(?<era>${ERA})${GAP}(?<ey>${ERA_NUMBER}|${KANJI_NUMBER})${GAP}年`
  + `|(?<lt2>${ERA_INITIAL})${GAP}(?<ly2>${ERA_NUMBER})${GAP}年${YEAR_COUNT_AFTER}`
  + `|(?<w8>${WESTERN})${SEPARATED_TO_YEAR}`
  + `|(?<era2>${ERA})${GAP}(?<ey2>${ERA_NUMBER}|${KANJI_NUMBER})${SEPARATED_TO_YEAR}`
  + `|(?<lt3>${ERA_INITIAL})${GAP}(?<ly3>${ERA_NUMBER})${SEPARATED_TO_YEAR})`;

const KANJI_DIGIT = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 漢数字(KANJI_NUMBER の形。99まで)を数にする
const kanjiNumber = (text) => {
  if (!text.includes('十')) return KANJI_DIGIT[text] ?? NaN;
  const [tens, ones] = text.split('十');
  return (tens ? KANJI_DIGIT[tens] ?? NaN : 1) * 10 + (ones ? KANJI_DIGIT[ones] ?? NaN : 0);
};
const toNumber = (value) => {
  if (value === '元') return 1;
  const text = String(value).normalize('NFKC').replace(ZERO_WIDTH_RE, '');
  return /^[一二三四五六七八九十]+$/u.test(text) ? kanjiNumber(text) : Number(text);
};
// 頭文字の元年の前の年(後ろの点「H.27年」・小文字「h27年」も読む)
const initialBase = (initial) => ERA_BASE[String(initial).normalize('NFKC')[0].toUpperCase()];

function yearOf(groups) {
  for (const key of ['w', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 'w10']) if (groups[key]) return toNumber(groups[key]);
  if (groups.era) return ERA_BASE[groups.era] + toNumber(groups.ey);
  if (groups.era2) return ERA_BASE[groups.era2] + toNumber(groups.ey2);
  if (groups.lt) return initialBase(groups.lt) + toNumber(groups.ly);
  if (groups.lt2) return initialBase(groups.lt2) + toNumber(groups.ly2);
  if (groups.lt3) return initialBase(groups.lt3) + toNumber(groups.ly3);
  return null;
}

// 期間・並べた年の後ろの、世紀・元号を略した年(「2015～16年」の「16年」、「平成27年4月～28年3月」の「28年」、「平成27年度～28年度」)。
// 区切りの前の年(YEAR_KANJI で見つけた年)と区切りの間は、同じ文の短い語(月日・「度」「頃」「秋」など。ABBREVIATED_GAP 字まで)だけ。
// 区切りの字から照らす(前の空白から照らすと、長い空白の並びで照らし直しが字数の2乗に増える。前の空白は間の字に入る)
const ABBREVIATED_YEAR = new RegExp(`(?<sep>${SEPARATOR_MARK}${GAP})(?<n>${TWO_DIGITS}|${KANJI_NUMBER})${GAP}年${YEAR_COUNT_AFTER}`, 'gu');
const ABBREVIATED_GAP = 12;
// 西暦の前の年のあとの略した年が、前の年から離れてよい年数
const ABBREVIATED_SPAN = 30;
const ERA_IN_YEAR = new RegExp(`(?<era>${ERA})${GAP}(?<ey>${ERA_NUMBER}|${KANJI_NUMBER})|(?<lt>${ERA_INITIAL})${GAP}(?<ly>${ERA_NUMBER})`, 'u');

// 略した年 value の実年。前の年 previous(文の字 text と実年 year)に和暦があれば元号の年(併記「2015（平成27）～28年」も平成28年)、
// なければ世紀を略した年として読む。
// 西暦は2桁だけを年とみて(「2015年～3年」は年数)、前の年から ABBREVIATED_SPAN 年までにする。和暦は前の年の数以上だけ。
// どちらにも読めなければ null(年数とみる)
function abbreviatedYearOf(previous, number, isKanji) {
  const value = toNumber(number);
  const eraMatch = previous.text.match(ERA_IN_YEAR);
  const eraYear = () => {
    if (!eraMatch?.groups) return null;
    const base = eraMatch.groups.era ? ERA_BASE[eraMatch.groups.era] : initialBase(eraMatch.groups.lt);
    return value >= previous.year - base ? base + value : null;
  };
  const westernYear = () => {
    if (isKanji || !/[0-9０-９]{4}/u.test(previous.text.normalize('NFKC').replace(ZERO_WIDTH_RE, ''))) return null;
    if (String(number).normalize('NFKC').replace(ZERO_WIDTH_RE, '').length !== 2) return null;
    let year = Math.floor(previous.year / 100) * 100 + value;
    if (year < previous.year) year += 100;
    return year - previous.year <= ABBREVIATED_SPAN ? year : null;
  };
  return eraYear() ?? westernYear();
}

// 年の書き方 YEAR_KANJI に当たる所と、その後ろの略した年を、前から順に返す。year は実の年(西暦)。
// 読めない年(和暦の年の数字が大きすぎるなど)も範囲だけは返し、year を null にする(使う側が除く)
/** @param {string} text @returns {{ start: number, end: number, year: number|null }[]} */
function findYears(text) {
  const source = String(text);
  const found = [...source.matchAll(new RegExp(YEAR_KANJI, 'gu'))].map((match) => {
    const start = /** @type {number} */ (match.index);
    const year = yearOf(match.groups || {});
    return { start, end: start + match[0].length, year: Number.isInteger(year) ? year : null };
  });
  const abbreviated = [];
  let index = 0;
  for (const match of source.matchAll(ABBREVIATED_YEAR)) {
    const separatorStart = /** @type {number} */ (match.index);
    const groups = /** @type {Record<string, string>} */ (match.groups);
    const start = separatorStart + groups.sep.length;
    const end = separatorStart + match[0].length;
    while (index < found.length && found[index].end <= separatorStart) index += 1;
    // 見つけた年は重ならずに並ぶので、重なりうるのは区切りより後ろで最初の年だけ
    if (found[index] && found[index].start < end) continue;
    const previous = found[index - 1];
    if (!previous || previous.year === null) continue;
    const between = source.slice(previous.end, separatorStart);
    // 間が長い・文や読点をまたぐ・数で終わる(「2015年の20～25年」の「20～25年」は年数の幅)なら、前の年の続きとみない
    if (between.length > ABBREVIATED_GAP || /[。．！？!?\n、，,]/u.test(between) || /[0-9０-９]$/u.test(between)) continue;
    // 「X」のすぐ後ろの記号は期間の区切りでなく、医師が自分で書いた相対年(「2015年（X-16年）」の「X-16年」)の符号。
    // ほかの英字(「平成27年MRI～28年」)のあとは期間の区切りとみる
    if (new RegExp(`[XＸxｘ]${GAP}$`, 'u').test(between)) continue;
    const year = abbreviatedYearOf({ text: source.slice(previous.start, previous.end), year: previous.year }, groups.n, /[一二三四五六七八九十]/u.test(groups.n));
    if (Number.isInteger(year)) abbreviated.push({ start, end, year });
  }
  return [...found, ...abbreviated].sort((a, b) => a.start - b.start);
}

module.exports = { N, GAP, ERA, ERA_NUMBER, YEAR_KANJI, toNumber, yearOf, findYears };
