'use strict';

// Sign in with ChatGPT の利用規約は13歳未満の利用を認めないので、表紙から13歳未満の症例を見分け、13歳未満でないと
// 決められない症例を見つけるための確かめ。どの方式がこの確かめを使うかは lib/ai/providers/index.js が決める。決まりの正本は docs/要件/安全境界.md の D9。
//
// 決められないときは、何を読めなかったかを理由(reason)で返す。決められない症例は、利用者が送る内容の確認で
// 13歳以上だったと確かめれば送れる(lib/ai/review-service.js)。13歳未満と分かった症例は、確かめても送らない。
//   - 欄の文から日付らしい書き方を順に拾う。日付まで読めたものは、どれも境目の年齢(MIN_AGE)以上でなければならない
//   - いちばん早い日付は⑥の入院日にある(⑦-1 は⑥の入院期間のうち、⑧-1 は退院のあと)。⑥は、入院日を形から必ず読めるよう、
//     様式どおりの「始まり～終わり（入院形態：…）」の行だけを通す。添え書き(括弧の中・「※」「注」で始まる注書き・行の中の
//     ほかの文)や形の合わない行があれば決めない
//   - 始まりは、日付まで読めるか、年・月がそのどの日でも境目の年齢以上なら決める。終わりは始まりより後なので、
//     日付まで読めたときだけ見る(書きかけ・「現在」・年だけでも年齢は下がらない)
//   - ⑦-1・⑧-1 は、年だけ読めた始まりが境目の年齢未満でありうる年なら止める。年を読めない添え書きでは止めない

const { yearsBetween } = require('../docx/reportfacts');
const { westernYear, isoDate } = require('../docx/reporttext');
const { addedRanges } = require('../docx/diff');

// 送らない年齢の境目(この年齢未満の症例を送らない)。SIWC の利用規約の年齢。変えるときは、結果の名前(under13)・
// エラーの名前(SIWC_AGE_UNDER13)・画面の文(app/public/app-siwc.js・app-ai.js)・D9 の文も合わせる
const MIN_AGE = 13;

/**
 * 決められなかった理由。画面(app/public/app-siwc.js の SIWC_AGE_REASONS)が、理由ごとに何を読めなかったかを出す。
 * @typedef {'patient_birth'|'patient_other'|'body_age'|'body_age_unread'|'date_before_birth'|'admissions_blank'|'admissions_start'|'admissions_format'|'care_format'|'outpatient_format'|'cover_outside_fields'|'cover_date_partial'} AgeReason
 * @typedef {{ under13: true|false|null, reason: AgeReason|null }} AgeGateResult
 * @typedef {({ kind: 'date', date: string, monthOnly?: boolean } | { kind: 'year', year: number } | { kind: 'unreadable' }) & { index: number, length: number }} DateToken
 */

// 表紙の期間の欄。見出しの文(様式の固定の文)は日付として読まないよう、欄の文から除く
const FIELDS = Object.freeze([
  { key: 'admissions', cover: 'admissions', headings: [/^.*?当該症例の入院形態に係る入退院年月日/] },
  { key: 'care', cover: 'inpatient_care_period', headings: [/^.*?主治医又は担当医になった期間/] },
  { key: 'outpatient', cover: 'outpatient_care_period', headings: [/^.*?退院後の通院治療を行った症例/, /\(?\s*該当する症例として提出する場合のみ、?\s*期間を記載\s*\)?/] },
]);

// 期間の始まりと終わりのあいだの区切り(波線・ダッシュ・マイナス・長音・矢印・「…」・「から」「より」「至」)
const SEPARATOR = String.raw`(?:[~〜～∼〰⁓∽\-‐‑‒–—―−－ー→⇒➡⟶]|=>|\.{2,}|・{2,}|…|から|より|至)`;
const RANGE_SEPARATOR = new RegExp(SEPARATOR);
const SEPARATORS = new RegExp(SEPARATOR, 'g');
// ⑥の1件の区切り(様式の「（入院形態：…）」)
const ADMISSION_TYPE = /\(\s*入院形態\s*:\s*((?:[^()]|\([^()]*\))*)\)/g;
// 注書きの印(行の頭の「※」「＊」「注」)
const NOTE_MARK = /^\s*(?:[※*]|注\s*[:)]?)/;
// ⑥の行の形。行を、最初の日付らしい書き方(始まり)の前・始まりと次(終わり)のあいだ・終わりの後ろに分けて見る。
// 入院日を形から必ず読めるよう、始まりの前と、始まりと終わりのあいだには、入院日を隠しうる数や区切りを許さない。
// 終わりの後ろの数のない文(「退院」「入院形態：措置入院」など)は、入院日に関わらないので許す
//   始まりの前: 番号(「1.」「①」「No.1」「第1回：」)・箇条書きの印(「- 」「・」)のあとに、数・区切り・「退院」「不明」「まで」のない文
//   あいだ: 数がなく、期間の区切りがあってその前に「退院」「まで」がない(「入院～」「～同年」はよい)か、「入院、」「退院：」だけ
//   終わりがない(1つだけ)ときは、始まりのすぐ後ろ(「入院」を挟んでよい)に区切りがあり、その後ろに数がない(空欄・「現在」・書きかけ)
const ROW_NUMBERING = /^\s*(?:(?:No\.?\s*|第\s*)?\d{1,2}\s*(?:回目?)?\s*[.):]?|-(?=\s)|[*・])?/;
const NOT_START = /退院|不明|まで|迄/;
const NUMBER = /\p{N}/u;
// 時刻(「14:30」「13時」)は、日付でないので行の形を見る前に除く
const TIME = /\d{1,2}\s*:\s*\d{2}|\d{1,2}\s*時(?:\s*\d{1,2}\s*分)?/g;
// 日付らしい書き方のない行でも、入院形態の名前があれば入院の行
const TYPE_WORDS = /入院|措置|医療保護|医保|任意|応急/;
// 様式どおりの行に出てくる語と印(番号・箇条書きの印・「入院：」「退院」・入院形態の名前・曜日・時刻の語)。
// 行から日付らしい書き方とこれらを除いて文が残れば、添え書きがある
const PLAIN_WORDS = /入院形態|入院日|退院日|入院中|入院|退院|初回|再|回目|回|現在|継続中?|まで|期間|自|措置|医療保護|医保|任意|応急|緊急|西暦|午前|午後|[\s年月日●○■◆◇□•>・,、。:;/()]/g;
// 括弧の中に書いてよいもの: 様式の「（西暦）」、曜日、入院形態の名前1つ(「（措置入院）」)。行頭の番号「(1)」は先に除く
const PLAIN_PAREN = /^\s*(?:西暦|[月火水木金土日](?:曜日?)?|(?:入院形態\s*:?\s*)?(?:緊急措置|措置|医療保護|医保|任意|応急)(?:入院)?)?\s*$/;
// 「（入院形態：…）」の中に書いてよいもの: 入院形態の名前1つ(選んだ印「○」「☑」を付けてもよい。選んでいない空欄も)
const PLAIN_TYPE = /^\s*(?:[○●◯☑✓✔■]?\s*(?:緊急措置|措置|医療保護|医保|任意|応急)(?:入院)?)?\s*$/;
// 入院形態の名前(括弧の外に2つ書けば「任意入院→医療保護入院」のように、その前の入院がある)
const TYPE_NAMES = /緊急措置|措置|医療保護|医保|任意|応急/g;
// ⑦-1・⑧-1 の行頭の書き方のすぐ後ろ(書き方に入らない「年」「月」、「年度」の「度」、「入院」を挟んでよい)に期間の区切りがあれば、期間の始まり
const PERIOD_START_AFTER = new RegExp(`^\\s*[年月]?\\s*度?\\s*(?:入院)?\\s*${SEPARATOR}`);
// 行頭の括弧の番号「(1)」
const PAREN_NUMBERING = /^\s*\(\s*\d{1,2}\s*\)/;

/**
 * ⑥の1件の骨組み(括弧の中・「西暦」・時刻を除いた文)と、その日付らしい書き方から、形を確かめる。
 * @returns {'ok'|'admissions_start'|'admissions_format'}
 */
function rowShape(core, tokens) {
  const first = tokens[0];
  const lead = core.slice(0, first.index).replace(ROW_NUMBERING, '');
  // 区切りだけ(「年　月　日～」)なら始まりの空欄、ほかの文もあれば括弧の外の添え書き(「3-A病棟」「措置解除後→」)
  if (RANGE_SEPARATOR.test(lead)) return lead.replace(/[\s年月日●○]/g, '').replace(SEPARATORS, '') ? 'admissions_format' : 'admissions_start';
  if (NUMBER.test(lead)) return 'admissions_format';
  // 「入院日不明　退院日…」「退院日…」のように、最初の日付が退院日なら入院日の空欄
  if (NOT_START.test(lead)) return 'admissions_start';
  if (tokens.length > 2) return 'admissions_format';
  const after = core.slice(first.index + first.length, tokens[1]?.index ?? core.length);
  if (NUMBER.test(after)) return 'admissions_format';
  const at = after.search(RANGE_SEPARATOR);
  if (tokens.length === 1) {
    // 終わりがない: 始まりのすぐ後ろに区切り(書き方に入らない「年」「月」と「入院」を挟んでよい)。区切りがなければ、退院日だけかもしれない
    return at >= 0 && /^\s*[年月]?\s*(?:入院)?\s*$/.test(after.slice(0, at)) ? 'ok' : 'admissions_start';
  }
  const tail = core.slice(tokens[1].index + tokens[1].length);
  if (NUMBER.test(tail)) return 'admissions_format';
  if (at >= 0 && !NOT_START.test(after.slice(0, at))) return 'ok';
  // 「2024年5月1日入院、2024年9月30日退院」「入院：2024年5月1日　退院：2024年9月30日」
  return /^\s*入院\s*[、,]?\s*(?:退院日?\s*[:：]?)?\s*$|^\s*[、,]?\s*退院日?\s*[:：]\s*$/.test(after) ? 'ok' : 'admissions_format';
}

/** @returns {AgeGateResult} */
function ageGate(report) {
  const cover = report?.cover || {};
  const unknown = (/** @type {AgeReason} */ reason) => ({ under13: null, reason });
  const birth = isIsoDate(cover.patient?.dates?.[0]) ? cover.patient.dates[0] : null;
  if (!birth) return unknown('patient_birth');
  const fields = FIELDS.map((field) => ({ ...field, ...(field.key === 'admissions' ? readAdmissions(cover[field.cover], field) : readPeriod(cover[field.cover], field)) }));
  // 表紙の期間の欄で日付まで読めたもの(読み取りの結果と、欄の文から読み直したもの。和暦・略字・漢数字の日付も読む)
  const careDates = [...new Set([
    ...(cover.inpatient_care_period?.dates || []),
    ...(cover.outpatient_care_period?.dates || []),
    ...(cover.admissions?.parsed || []).flatMap((row) => [row.start, row.end]),
    ...fields.flatMap((field) => field.dates),
  ].filter(isIsoDate))];
  // 生年月日より前の日付は、どちらかの書き間違い(年齢を負に数えて境目未満としない)
  if (careDates.some((date) => date < birth)) return unknown('date_before_birth');
  if (careDates.some((date) => yearsBetween(birth, date) < MIN_AGE)) return { under13: true, reason: null };
  // 期間の始まりが年・月までしか読めなくても、その年(年度なら翌年の3月31日)・その月の終わりにまだ境目の年齢未満なら、
  // 13歳未満と分かる(決められないとすると、確認欄で送れてしまうため)。添え書きの年・月(「（2018年発症）」)は期間の始まり
  // でないので数えない
  if (fields.some((field) => field.startLatest.some((day) => day >= birth && yearsBetween(birth, day) < MIN_AGE))) return { under13: true, reason: null };

  // ⑤に生年月日のほかの候補(訂正・別の日付・年)があれば、いちばん若い候補でも境目以上のときだけ決める
  const patient = readPatient(cover.patient?.raw, birth, cover.patient?.dates || []);
  if (patient.unclear || careDates.some((date) => yearsBetween(patient.youngest, date) < MIN_AGE)) return unknown('patient_other');
  // 本文冒頭の年齢が満年齢と違えば、本文の年齢から逆算した生年月日でも境目以上のときだけ決める。年齢の不一致そのものは記載チェックが指摘する
  const stated = statedAgeReading(report, birth, fields);
  const statedReason = /** @type {AgeReason} */ (stated.reason);
  if (stated.unclear) return unknown(statedReason);
  if (stated.birth && careDates.some((date) => yearsBetween(stated.birth, date) < MIN_AGE)) return unknown(statedReason);

  // 日付まで読めない始まり(年・月)は、そのどの日でも、いちばん若い生年月日から数えて境目以上のときだけ決める
  const youngest = [patient.youngest, stated.birth || birth].sort().at(-1) || birth;
  const childDay = (/** @type {string} */ day) => day < youngest || yearsBetween(youngest, day) < MIN_AGE;
  const childYear = (/** @type {number} */ year) => childDay(`${String(year).padStart(4, '0')}-01-01`);
  for (const field of fields) {
    if (field.problem) return unknown(/** @type {AgeReason} */ (field.problem));
    if (field.unreadableStart || field.startYears.some(childYear) || field.months.some(childDay)) return unknown(/** @type {AgeReason} */ (`${field.key}_format`));
  }
  // 表紙の欄の外に数・日付の記入があれば、医師が表に足した行に書いた入院(⑥より早いかもしれない)の日付かもしれないので決めない。
  // 日付を書く欄の書きかけの日付(「2027年　月　日」)だけなら、画面で欄の外と言わないよう理由を分ける(決めないのは同じ)
  const coverKind = coverEntryKind(report, childDay);
  if (coverKind === 'outside') return unknown('cover_outside_fields');
  if (coverKind === 'partial') return unknown('cover_date_partial');
  return { under13: false, reason: null };
}

// 表紙の期間の始まり(⑦-1・⑥・⑧-1)に境目の年齢未満だったか。true / false、決められなければ null
function under13AtStart(report) {
  return ageGate(report).under13;
}

// ⑥を行ごと(1行に「（入院形態：…）」が2つあればその区切りでも分ける)に読む。行は次のどれか:
//   - 注書き(「※」「注」で始まる): 添え書きなので決めない(admissions_format)
//   - 日付らしい書き方のない行: 様式の空欄の行と括弧だけの行は記入なし。入院形態だけを選んだ行と、括弧の中に入院形態を書いた
//     行は入院日が分からない(admissions_start)。括弧の外に文がある行は、入院日の分からない入院かもしれない(admissions_format)
//   - 期間の行: 括弧の中が「（西暦）」・曜日・入院形態の名前1つだけで、ほかの文がなく、行の形(rowShape)に合えば、
//     最初のものを始まりとして読む
// 1件をセルの中で改行して書いた(行が期間の区切りで終わる)ときは、次の行とつなぐ。「同年」「前年」「同日」は、その前に書いた
// 年・日付で読む
function readAdmissions(fieldValue, field) {
  const read = emptyRead();
  let entries = 0;
  const flag = (/** @type {AgeReason} */ reason) => { read.problem = read.problem || reason; };
  /** @type {{ year: number|null, date: string|null }} */
  const carry = { year: null, date: null };
  for (const rawLine of joinContinuedLines(removeHeadings(textOf(fieldValue?.raw), field.headings).split('\n'))) {
    const line = resolveRelative(rawLine, carry);
    if (NOTE_MARK.test(line)) {
      if (line.replace(NOTE_MARK, '').trim()) flag('admissions_format');
      continue;
    }
    splitRows(line).forEach((row, index) => {
      // 添え書き・形の違う行の年・月は、期間の始まりと読み分けられないので、13歳未満と言い切る始まりに数えない
      let rowFlagged = false;
      const flagRow = () => { flag('admissions_format'); rowFlagged = true; };
      // 「（入院形態：…）」の中は入院形態の名前1つだけ(「任意入院→医療保護入院」「2024年5月1日任意入院」は添え書き)
      if (!PLAIN_TYPE.test(row.type)) flagRow();
      // 行頭の括弧の番号「(1)」は番号として除く(行の途中の括弧の数は、年齢かもしれないので添え書き)
      let core = row.text.replace(PAREN_NUMBERING, (match) => ' '.repeat(match.length));
      let inside = '';
      for (let previous = ''; previous !== core;) {
        previous = core;
        core = core.replace(/\(([^()]*)\)/g, (match, inner) => {
          inside += ` ${inner}`;
          if (!PLAIN_PAREN.test(inner)) flagRow();
          return ' '.repeat(match.length);
        });
      }
      core = core.replace(/西暦/g, '  ').replace(TIME, (match) => ' '.repeat(match.length));
      // 同じ行の前の件からの続き(「…（入院形態：措置入院）→2024年7月1日～」)の「→」「、」
      if (index > 0) core = core.replace(/^\s*[→、,;]/, (match) => ' '.repeat(match.length));
      const tokens = dateTokens(core);
      if (!tokens.length) {
        const words = core.replace(/[\s年月日●○・,、。:;/]/g, '').replace(SEPARATORS, '');
        if (words) { entries += 1; flag('admissions_format'); } else if (row.typeFilled || TYPE_WORDS.test(inside)) { entries += 1; flag('admissions_start'); }
        return;
      }
      entries += 1;
      tokens.forEach((token) => { addDate(read, token); addBound(read, token); });
      // 日付らしい書き方と様式どおりの語のほかに文があれば、添え書き(「任意入院より切替」「A病棟」)
      let rest = core;
      for (const token of [...tokens].reverse()) rest = rest.slice(0, token.index) + rest.slice(token.index + token.length);
      if (rest.replace(ROW_NUMBERING, '').replace(PLAIN_WORDS, '').replace(SEPARATORS, '')) flagRow();
      // 括弧の外に入院形態の名前を2つ書いた(「任意入院→医療保護入院」)なら、その前の入院の日が分からない
      if (new Set((rest.match(TYPE_NAMES) || []).map((name) => (name === '医保' ? '医療保護' : name))).size > 1) flagRow();
      const shape = rowShape(core, tokens);
      if (shape !== 'ok') { flag(shape); return; }
      const start = tokens[0];
      if (start.kind === 'year') read.startYears.push(start.year);
      else if (start.kind === 'unreadable') read.unreadableStart = true;
      if (!rowFlagged) addStartLatest(read, start, core.slice(start.index + start.length));
      // 終わりが日付・月・年まで読めなければ(「現在」・空欄・書きかけ)、入院期間の終わりの日は分からない
      if (tokens.length < 2 || tokens[1].kind === 'unreadable') read.openEnded = true;
    });
  }
  if (!entries) read.problem = 'admissions_blank';
  return read;
}

// 1件をセルの中で改行して書いた行(括弧と「西暦」を除いて期間の区切りで終わる行)を、次の行とつなぐ
function joinContinuedLines(lines) {
  const joined = [];
  for (const line of lines) {
    const previous = joined.at(-1);
    const open = previous !== undefined && !NOTE_MARK.test(previous)
      && new RegExp(`${SEPARATOR}\\s*$`).test(previous.replace(/\([^()]*\)/g, ' ').replace(/西暦/g, ' ').trimEnd());
    if (open) joined[joined.length - 1] = `${previous} ${line}`;
    else joined.push(line);
  }
  return joined;
}

// 「同年」「前年」「翌年」「同日」を、その前に書いた年・日付(同じ文の中になければ、前の行のもの)で読みかえる。
// 読みかえたあとの文の最後の年・日付を carry に残す
function resolveRelative(text, carry) {
  let out = '';
  let rest = text;
  for (let match = rest.match(/同年|前年|翌年|同日/); match; match = rest.match(/同年|前年|翌年|同日/)) {
    out += rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    const known = lastYearAndDate(dateTokens(out), carry);
    if (match[0] === '同日') out += known.date ? `${known.date.slice(0, 4)}年${Number(known.date.slice(5, 7))}月${Number(known.date.slice(8, 10))}日` : match[0];
    else if (known.year === null) out += match[0];
    else out += `${known.year + (match[0] === '前年' ? -1 : match[0] === '翌年' ? 1 : 0)}年`;
  }
  out += rest;
  const final = lastYearAndDate(dateTokens(out), carry);
  carry.year = final.year;
  carry.date = final.date;
  return out;
}

function lastYearAndDate(tokens, carry) {
  let { year, date } = carry;
  for (const token of tokens) {
    if (token.kind === 'date') { year = Number(token.date.slice(0, 4)); if (!token.monthOnly) date = token.date; }
    else if (token.kind === 'year') year = token.year;
  }
  return { year, date };
}

// 1行を「（入院形態：…）」の区切りで件に分ける(区切りのあとに件が続く「…（入院形態：措置入院）→2024年7月1日～…」)
function splitRows(line) {
  const rows = [];
  let last = 0;
  for (const match of line.matchAll(ADMISSION_TYPE)) {
    rows.push({ text: line.slice(last, match.index), typeFilled: Boolean(match[1].trim()), type: match[1] });
    last = match.index + match[0].length;
  }
  rows.push({ text: line.slice(last), typeFilled: false, type: '' });
  return rows;
}

// ⑦-1・⑧-1 を行ごとに読む。期間の区切りのすぐ後ろのものを終わり、ほかを始まりとみなす。
// ⑥より後の期間なので、年を読めない書き方と始まりの書き忘れでは止めない(年だけ読めた始まりと、日付まで読めたものを見る)
function readPeriod(fieldValue, field) {
  const read = emptyRead();
  for (const line of removeHeadings(textOf(fieldValue?.raw), field.headings).split('\n')) {
    const tokens = dateTokens(line);
    // 行頭の期間の始まり(前に「（西暦）」のほかの文がなく、すぐ後ろに期間の区切りがある)
    const first = tokens[0];
    if (first && !line.slice(0, first.index).replace(/\(\s*西暦\s*\)|西暦/g, '').trim() && PERIOD_START_AFTER.test(line.slice(first.index + first.length))) {
      addStartLatest(read, first, line.slice(first.index + first.length));
    }
    let previousIsEnd = true;
    tokens.forEach((token, k) => {
      const isEnd = k > 0 && !previousIsEnd && RANGE_SEPARATOR.test(line.slice(tokens[k - 1].index + tokens[k - 1].length, token.index));
      previousIsEnd = isEnd;
      addDate(read, token);
      if (!isEnd && token.kind === 'year') read.startYears.push(token.year);
    });
  }
  return read;
}

function emptyRead() {
  return { dates: /** @type {string[]} */ ([]), months: /** @type {string[]} */ ([]), startYears: /** @type {number[]} */ ([]), startLatest: /** @type {string[]} */ ([]), bounds: /** @type {string[]} */ ([]), unreadableStart: false, openEnded: false, problem: /** @type {AgeReason|null} */ (null) };
}

// 期間の始まりが年・月までのとき、ありうるいちばん遅い日(年はその年の終わり、「年度」なら翌年の3月31日、月はその月の終わり)
function addStartLatest(read, token, after) {
  if (token.kind === 'year') read.startLatest.push(/^\s*年?\s*度/.test(after) ? `${String(token.year + 1).padStart(4, '0')}-03-31` : `${String(token.year).padStart(4, '0')}-12-31`);
  else if (token.kind === 'date' && token.monthOnly) read.startLatest.push(monthEnd(token.date));
}

// 日付まで読めたものは dates、年と月までのものはその月の1日を months に入れる
function addDate(read, token) {
  if (token.kind !== 'date') return;
  (token.monthOnly ? read.months : read.dates).push(token.date);
}

// ⑥の期間の行で、日付らしい書き方がありうるいちばん遅い日(日付はその日、月はその月の終わり、年はその年の終わり)。
// ⑦-1 から担当開始日が分からないときの、いちばん若い側の開始日に使う
function addBound(read, token) {
  if (token.kind === 'date') read.bounds.push(token.monthOnly ? monthEnd(token.date) : token.date);
  else if (token.kind === 'year') read.bounds.push(`${String(token.year).padStart(4, '0')}-12-31`);
}

// 文の中の日付らしい書き方を、出てくる順に拾う。拾った所は同じ長さの空白にして、次の書き方で二度拾わない
//   1. 8桁の「20240401」と、「2024年4月1日」「令和6年4月1日」(年が読めなければ年を読めない書き方)
//   2. 年から始まる書き方「2024/4/1」「R6.4.1」「平24.4.1」「H.24.4.1」「2024年」(月日まで読めれば日付、なければ年だけ)。
//      略字の元号(令・平・昭・R・H・S)は、後ろに「年」か区切りと数が続くときだけ年と読む(「S2病棟」を昭和2年と読まない)
//   3. 年のない書き方「4月1日」「12年4月」「15・1・1」「4/1」(年を読めない)
const EIGHT_DIGITS = /(?<!\d)(19\d{2}|20\d{2})(\d{2})(\d{2})(?!\d)/g;
const FULL_DATE = /(?:(西暦|昭和|平成|令和)\s*)?(?<![令平昭A-Za-z]\s{0,2}\.?\s{0,2})(\d{1,4}|元)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
const YEAR_LED = /(?:(令和|平成|昭和)\s*(元|\d{1,2})(?!\d)|(令|平|昭|(?<![A-Za-z])[RHS])\s*\.?\s*(元|\d{1,2})(?!\d)(?=\s*(?:年|[/.\-・]\s*\d))|(?<!\d)(19\d{2}|20\d{2})(?!\d))(?:\s*[年/.\-・]\s*(\d{1,2})(?:\s*[月/.\-・]\s*(\d{1,2})\s*日?)?)?/g;
const NO_YEAR = [
  /(?<!\d)\d{1,2}\s*年\s*\d{1,2}\s*月/g,
  /\d{1,2}\s*月\s*\d{1,2}\s*日?/g,
  /(?<![\p{N}.])\p{N}{1,2}\s*[/.・]\s*\p{N}{1,2}\s*[/.・]\s*\p{N}{1,2}/gu,
  /(?<![\d/])\d{1,2}\s*\/\s*\d{1,2}(?![\d/])/g,
];
const ERA_START = Object.freeze({ 令和: 2018, 令: 2018, R: 2018, 平成: 1988, 平: 1988, H: 1988, 昭和: 1925, 昭: 1925, S: 1925 });

/** @returns {DateToken[]} */
function dateTokens(text) {
  /** @type {DateToken[]} */
  const tokens = [];
  let rest = text;
  const take = (pattern, toToken) => {
    rest = rest.replace(pattern, (...args) => {
      const match = args[0];
      const index = args.find((value) => typeof value === 'number');
      tokens.push({ ...toToken(args), index, length: match.length });
      return ' '.repeat(match.length);
    });
  };
  const dateOrUnreadable = (year, month, day) => {
    const iso = year === null ? null : isoDate(year, Number(month), Number(day));
    return iso ? { kind: 'date', date: iso } : { kind: 'unreadable' };
  };
  take(EIGHT_DIGITS, ([, year, month, day]) => dateOrUnreadable(Number(year), month, day));
  take(FULL_DATE, ([, era, year, month, day]) => dateOrUnreadable(westernYear(era, year), month, day));
  take(YEAR_LED, ([, era, eraYear, abbrev, abbrevYear, western, month, day]) => {
    const name = era || abbrev;
    const number = eraYear || abbrevYear;
    const year = name ? ERA_START[name] + (number === '元' ? 1 : Number(number)) : Number(western);
    if (month && day) return dateOrUnreadable(year, month, day);
    // 年と月まで読めれば、その月の1日(月のうちいちばん早い日)の日付とする。⑤の候補ではその月の終わり(readPatient)
    if (month && Number(month) >= 1 && Number(month) <= 12) return { ...dateOrUnreadable(year, month, 1), monthOnly: true };
    return { kind: 'year', year };
  });
  for (const pattern of NO_YEAR) take(pattern, () => ({ kind: 'unreadable' }));
  return tokens.sort((a, b) => a.index - b.index);
}

function removeHeadings(text, headings) {
  return text.replace(/\(\s*※\s*\d+\s*\)/g, '').split('\n')
    .map((line) => headings.reduce((rest, heading) => rest.replace(heading, ''), line))
    .join('\n');
}

// NFKC にそろえ、漢数字を算用数字にした文。丸数字(⑥ など)は NFKC で数字になるので、欄の番号は見出しといっしょに除く
function textOf(raw) {
  return kanjiNumbers(asciiDigits(String(raw || '').normalize('NFKC')));
}

// NFKC で数字にならない囲み数字・黒丸数字・ほかの文字の数字(「⓶⓪⓶⓸」「❶」「٢٠٢٤」)を、算用数字にする
function asciiDigits(text) {
  return text.replace(/[\u24EB-\u24FF\u2776-\u2793\u0660-\u0669\u06F0-\u06F9]/g, (char) => {
    const code = char.codePointAt(0) || 0;
    if (code >= 0x24F5 && code <= 0x24FE) return String(code - 0x24F4);
    if (code === 0x24FF) return '0';
    if (code >= 0x24EB && code <= 0x24F4) return String(code - 0x24EB + 11);
    if (code >= 0x2776 && code <= 0x2793) return String(((code - 0x2776) % 10) + 1);
    if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660);
    return String(code - 0x06F0);
  });
}

// ⑤の文の生年月日の候補。見出し(欄の番号・「患者情報」「生年月日」「年齢」)と年齢(25歳)を除き、日付まで読めたものと、
// 生まれた年と違う年だけ読めたもの(その年の終わりに生まれたとみなす。いちばん若い側)を候補にする。年を読めない日付らしい書き方
// (「15・1・1」「⓯・❶・❶」)が残れば、どの年か分からないので unclear
function readPatient(raw, birth, dates) {
  const text = textOf(raw).replace(/^\s*\(?\s*\p{N}{1,2}\s*[.)、:]?\s*(?=患者情報)/u, '')
    .replace(/患者情報|生年月日|年齢/g, ' ')
    .replace(/\d{1,3}\s*歳/g, ' ');
  const tokens = dateTokens(text);
  const candidates = [birth, ...dates, ...tokens.flatMap((token) => {
    if (token.kind === 'date') return [token.monthOnly ? monthEnd(token.date) : token.date];
    if (token.kind === 'year') return [`${String(token.year).padStart(4, '0')}-12-31`];
    return [];
  })].filter(isIsoDate);
  // 拾ったあとに残る、年や月らしい数(「12年生まれ」「同年12月生」「⓶⓪⓵⓹年」)も、どの日か分からない(学年の「中学2年」「2年生」、
  // 「1年間」「10ヶ月」は除く)
  let rest = text;
  for (const token of tokens) rest = rest.slice(0, token.index) + ' '.repeat(token.length) + rest.slice(token.index + token.length);
  const unclear = tokens.some((token) => token.kind === 'unreadable') || /(?<![\p{N}学中高小大校])\p{N}+\s*(?:年(?!\s*(?:生(?!ま)|次|間|目|前|後|制))|月(?!\s*(?:間|目)))/u.test(rest);
  return { youngest: candidates.sort().at(-1) || birth, unclear };
}

// 本文冒頭の年齢の読み。本文の年齢から逆算した生年月日(担当開始日のちょうどその年数前。いちばん若い側)を birth に返す。
// 担当開始日は、読み取りの結果がなければ⑦-1 の欄の文のいちばん早い日付(年だけならその年の終わり)。⑦-1 から分かり、
// 満年齢と合えば null。⑦-1 から分からなければ、⑥のいちばん遅い日(日付・月・年。終わりを含む)を開始日とみなし
// (担当は⑥の入院期間のうちなので、いちばん若い側)、そのときは⑦-1 の理由(care_format)で決めない。⑥の終わりが分からなければ決めない
function statedAgeReading(report, birth, fields) {
  const statedAge = readStatedAge(report);
  if (Number.isNaN(statedAge)) return { birth: null, reason: 'body_age_unread', unclear: true };
  if (!Number.isInteger(statedAge) || statedAge < 0) return { birth: null, reason: 'body_age' };
  const care = fields.find((field) => field.key === 'care');
  const admissions = fields.find((field) => field.key === 'admissions');
  const yearEnd = (years) => (years.length ? `${Math.max(...years)}-12-31` : null);
  const careStart = report.cover?.inpatient_care_period?.parsed?.start || [...care.dates].sort()[0] || yearEnd(care.startYears);
  /** @type {AgeReason} */
  let reason = 'body_age';
  let start = careStart;
  if (!isIsoDate(start)) {
    // ⑥の終わりが「現在」・空欄・書きかけなら、担当開始日はいくらでも遅くありうるので決めない
    reason = 'care_format';
    if (admissions.openEnded) return { birth: null, reason, unclear: true };
    start = [...admissions.bounds].sort().at(-1) || null;
    if (!isIsoDate(start)) return { birth: null, reason };
  } else if (statedAge === yearsBetween(birth, start)) {
    return { birth: null, reason };
  }
  const fromAge = `${String(Number(start.slice(0, 4)) - statedAge).padStart(4, '0')}${start.slice(4)}`;
  // 2月29日から逆算して平年に当たれば3月1日とする(若い側に倒す)
  return { birth: isRealDate(fromAge) ? fromAge : `${fromAge.slice(0, 4)}-03-01`, reason };
}

// その月の終わりの日
function monthEnd(iso) {
  return new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), 0)).toISOString().slice(0, 10);
}

// 本文冒頭の年齢。読み取りの結果(数字の「12歳」)がなければ、年齢の段落の文から「満12歳」「十二歳」「12才」も読む。
// 段落に数があるのに年齢として読めなければ NaN(決めない)。空欄なら null
function readStatedAge(report) {
  const field = report.body?.patient_age;
  if (Number.isInteger(field?.value)) return field.value;
  const paragraph = (report.document?.paragraphs || []).find((item) => item.id && item.id === field?.internal_id);
  const text = textOf(paragraph?.text).replace(/^.*?担当医になった時の患者の年齢/, '');
  const age = text.match(/(?<!\d)(\d{1,3})\s*(?:歳|才)/)?.[1];
  if (age) return Number(age);
  return /\p{N}/u.test(text) ? Number.NaN : null;
}

function isIsoDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isRealDate(iso) {
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso;
}

// 漢数字を算用数字にする(「二十四」→24、「二〇一二」→2012、「二千十五」→2015)
const KANJI_DIGITS = Object.freeze({ 〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });
const KANJI_UNITS = Object.freeze({ 十: 10, 百: 100, 千: 1000 });
function kanjiNumbers(text) {
  return text.replace(/[〇零一二三四五六七八九十百千]+/g, (kanji) => {
    let total = 0;
    let current = null;
    for (const char of kanji) {
      if (char in KANJI_UNITS) {
        total += (current ?? 1) * KANJI_UNITS[char];
        current = null;
      } else {
        current = (current ?? 0) * 10 + KANJI_DIGITS[char];
      }
    }
    return String(total + (current ?? 0));
  });
}

// 表紙(関係法規欄・本文の見出しより前)に、年齢の確かめで読んでいない所の、数や日付の記入があるか。
// 医師が表紙に入院を書き足す書き方(表に行を足す・欄の中に段落を足す・表を分けるなど)は、様式との対応がいくらでも変わり、
// プログラムで追い切れない。そこで、年齢の確かめで読む欄の外に数や日付があれば、入院の日付かもしれないとして、13歳以上と
// 決めない(利用者が送る内容の確認で確かめれば送れる)・⑥の全行を読めたとはみなさない(lib/ai/aiplan-conditions.js の点を外す条件)。
// - 医師の記入は、空の様式の対応する所との差分で取る(欄ごとの読み取りの差分は、チェックの印など欄の値だけを取るので使わない)
// - 年齢の確かめで読む欄(⑤・⑥・⑦-1・⑧-1)は、ほかの確かめが書き方まで見るので数えない
// - 日付を書く欄(申請日・⑦-2・⑧-2)は、childDate を渡したときだけ見て、13歳未満でありうる日付か、年までしか読めない日付があれば数える
//   (⑦-2 の指導期間は⑦-1 より前に始まってよいので、日付があるだけでは数えない。年のない日付は数えない)。渡さないとき(点を外す条件)は数えない。
//   年までしか読めない日付のうち、その年の1月1日にも13歳以上のもの(月日を空けた書きかけ)だけなら 'partial'、ほかは 'outside'
// - ほかの欄(②の ICD の番号・④の電話番号など、数を書く欄)は、日付や年齢らしい書き方が空の様式の同じ所より多いときだけ数える
//   (様式の「F　　」の後ろに書いた「20.0」のように、差分だけでは ICD の番号と分からないので、セルの文全体で数える)
// - どの欄にも入らない記入は、数があれば数える(①〜⑳などの丸数字は欄の番号なので数えない。漢数字は年・月・日などが続くときだけ)
const READ_FIELDS = Object.freeze(['patient', 'admissions', 'inpatient_care_period', 'outpatient_care_period']);
const DATED_FIELDS = Object.freeze(['application_date', 'inpatient_supervisor', 'outpatient_supervisor']);
const CIRCLED = /[\u2460-\u2473\u24EA\u24F5-\u24FE\u2776-\u2793\u3251-\u325F\u32B1-\u32BF]/gu;
const KANJI_NUMBER = '〇一二三四五六七八九十百千元壱弐参肆伍陸漆捌玖拾廿卅';
// 数(漢数字を含む)のすぐ後ろに年・月・日・歳か、日付の区切りが続く
const DATE_HINT = new RegExp(`[\\p{N}${KANJI_NUMBER}]\\s*(?:年|月|日|歳|才|[/／.．])`, 'u');
const DATE_HINTS = new RegExp(DATE_HINT.source, 'gu');
// ICD の番号(F20・F32.1・6A20.0)は日付の区切りに見えるので除く
// (様式の「F　　」の空白を残して書いても除く)
const ICD_CODE = /\b(?:F\s*\d{1,2}|\d[A-Z]\d{2})(?:\s*\.\s*[0-9A-Z]+)*\b/giu;
// 電話番号・郵便番号(4桁の区切りを西暦の年と読まないよう除く)
const PHONE_OR_POSTAL = /(?:\d{2,5}\s?[-(]\s?\d{1,4}\s?[-)]\s?\d{3,4})|(?:〒\s?\d{3}\s?-\s?\d{4})/g;
/**
 * @param {any} report
 * @param {((date: string) => boolean)|null} [childDate] 日付が境目の年齢未満でありうるか(年齢の確かめから渡す)
 */
function coverEntriesOutsideFields(report, childDate = null) {
  return coverEntryKind(report, childDate) !== null;
}

/**
 * @param {any} report
 * @param {((date: string) => boolean)|null} [childDate]
 * @returns {'outside'|'partial'|null}
 */
function coverEntryKind(report, childDate = null) {
  const units = report?.document?.units;
  if (!Array.isArray(units)) return null;
  // 表紙の終わり: 空の様式で関係法規欄が始まる所(最初の節の見出しの段落)以後に対応する段落・セルか、本文の見出しのうち最初のもの
  // (どれも見つからなければ文書の終わりまで)。文書の中の関係法規欄の見出しは、見出しの語を含む最初の段落なので、医師が表紙の下に
  // 書き足した段落(「※ ＜任意入院＞の期間は前医」)を見出しと取り違えうる。空の様式との対応で決め、足した段落は表紙に含める
  const position = new Map(units.map((unit, index) => [unit.id, index]));
  const blankUnits = report.diff?.blank?.units || [];
  const blankIndex = new Map(blankUnits.map((unit, index) => [unit.id, index]));
  const blankText = new Map(blankUnits.map((unit) => [unit.id, String(unit.text || '')]));
  const templateOf = new Map((report.diff?.entries || []).map((entry) => [entry.internal_id, entry.template_internal_id]));
  const legalHeadings = new Set((report.legal || []).map((section) => String(section?.heading || '').trim()).filter(Boolean));
  const blankLegalStart = blankUnits.findIndex((unit) => unit.type === 'paragraph' && !unit.parentCellId && legalHeadings.has(String(unit.text || '').trim()));
  const legalStart = blankLegalStart < 0 ? -1 : units.findIndex((unit) => (blankIndex.get(templateOf.get(unit.id)) ?? -1) >= blankLegalStart);
  const bodyHeadings = Object.values(report.body?.sections || {}).filter((section) => section?.present).map((section) => position.get(section.internal_id));
  const end = Math.min(...bodyHeadings.filter((index) => index != null), legalStart < 0 ? units.length : legalStart);
  const scanned = units.slice(0, end);
  const cover = report.cover || {};
  // 欄の読み取りに使ったセル: 値を取ったセルか、欄の文(セルの文を改行でつないだもの)の中にセル1つ分の文としてそのまま入るセル
  // (ほかのセルの文の一部と同じ短い文(「年」など)を、欄の内としないため)
  const fieldOf = (unit) => {
    const text = String(unit.text || '');
    const holds = (name) => {
      if (cover[name]?.internal_id === unit.id) return true;
      const raw = String(cover[name]?.raw || '');
      return Boolean(text.trim()) && `\n${raw}\n`.includes(`\n${text}\n`);
    };
    if (READ_FIELDS.some(holds)) return 'read';
    if (DATED_FIELDS.some(holds)) return 'dated';
    return Object.keys(cover).some(holds) ? 'other' : null;
  };
  // 空の様式の対応する所との差分(対応がなければ全部)
  const writtenOf = (unit) => {
    const template = templateOf.get(unit.id);
    const text = String(unit.text || '');
    if (!template || !blankText.has(template)) return text;
    return addedRanges(blankText.get(template), text).map((range) => range.text).join(' ');
  };
  // 欄の番号の丸数字を除き、全角・漢数字の数を算用数字にそろえる(年齢の確かめで欄の文を読むときと同じ)。
  // 元号の略字の小文字(「r6.4.1」)も大文字にそろえる
  const normalized = (text) => textOf(String(text || '').replace(CIRCLED, ' ')).replace(/(?<![A-Za-z])[rhs](?=\s*\d)/g, (letter) => letter.toUpperCase());
  // ICD の番号・電話番号・郵便番号を除いたうえの、日付や年齢らしい書き方の数
  const dateLikeCount = (text) => {
    const plain = normalized(text).replace(ICD_CODE, ' ').replace(PHONE_OR_POSTAL, ' ');
    return (plain.match(DATE_HINTS) || []).length + dateTokens(plain).filter((token) => token.kind !== 'unreadable').length;
  };
  let partial = false;
  const outside = scanned.some((unit) => {
    const written = writtenOf(unit).replace(CIRCLED, ' ');
    const field = fieldOf(unit);
    if (field === 'read') return false;
    // 欄の中の記入は漢数字もそろえて数があるかを見る(様式の年・月・日を残して漢数字だけを書くと、差分は「令和六」「四」に分かれる)。
    // どの欄にも入らない記入の漢数字は、年・月・日などが続くときだけ数える(「一部」で止めないため)
    if (!/\p{N}/u.test(field ? normalized(written) : written) && !DATE_HINT.test(written)) return false;
    if (field === 'dated') {
      if (!childDate) return false;
      // 差分は日付の途中で切れる(「2025 7 1」)ので、日付はセルの文全体から読む
      const tokens = dateTokens(normalized(unit.text));
      const childYear = (/** @type {number} */ year) => childDate(`${String(year).padStart(4, '0')}-01-01`);
      if (tokens.some((token) => (token.kind === 'year' && childYear(token.year)) || (token.kind === 'date' && childDate(token.date)))) return true;
      if (tokens.some((token) => token.kind === 'year')) partial = true;
      return false;
    }
    if (field === 'other') {
      const template = templateOf.get(unit.id);
      return dateLikeCount(unit.text) > dateLikeCount(template ? blankText.get(template) : '');
    }
    return true;
  });
  if (outside) return 'outside';
  return partial ? 'partial' : null;
}

module.exports = { ageGate, coverEntriesOutsideFields, under13AtStart };
