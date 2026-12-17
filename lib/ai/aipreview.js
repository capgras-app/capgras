'use strict';

// 送信内容の確認(画面のダイアログ)に出す文。AI へ送る文(reportText)は変えず、確認しやすい形にして返す。
// - 関係法規欄は、医師が記入した文の行だけを、入院形態の見出しと設問の頭の下に並べる。個人情報は医師の記入にしか
//   出てこず、欄の大半は様式の文とチェック欄で、確かめる量だけを増やしていたため。チェックの印だけの記入は出さない
// - 表紙・本文は送る文のまま、行頭の字下げと続いた空白を詰める(様式の書き込み欄のための空白で、左端がそろわないため)
// 伏せ字は送る文と同じ操作(documentMaskOperations)を元の文の位置で当てる。隠すのは空の様式の行と一字一句同じ行
// (チェックの印の違いは見ない)だけで、それ以外の行はすべて出す(誤るときは多く出す側に倒れる)

const { BODY_START_MARKERS } = require('./aiplan');

const LEGAL_START = '【関係法規に定める手続への対応】';
const CHECK_MARKS = /[☐☑☒🗹□■✓✔✅\s　]/gu;
const QUESTION_HEAD_MAX = 30;
const QUESTION_NUMBER = /^[0-9０-９]+(?:[－\-‐][0-9０-９]+)?[．.]/u;

// 開始の目印から、文書でいちばん前に出る本文の目印の前まで。どちらかがない、または並びが様式と違えば null。
// skipped(位置, 長さ) に当たる目印(伏せ字に置き換わる値・送らない固定文の中)は数えない。送る文ではその目印が
// 消えるので、文書の文で数えると送る文と範囲が食い違い、記入が表示から消えたり表紙が重なったりするため
const NEVER = () => false;

function occurrences(text, marker, skipped) {
  const found = [];
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
    if (!skipped(at, marker.length)) found.push(at);
  }
  return found;
}

function legalRegion(text, skipped = NEVER) {
  const start = occurrences(text, LEGAL_START, skipped)[0];
  if (start === undefined) return null;
  const ends = BODY_START_MARKERS.map((marker) => ({ marker, at: occurrences(text, marker, skipped)[0] })).filter((item) => item.at !== undefined);
  if (!ends.length) return null;
  const end = ends.reduce((first, item) => (item.at < first.at ? item : first));
  return end.at > start ? { start, end: end.at } : null;
}

// 文書の文で数えた目印(数えないものを除く)と送る文の目印が、種類ごとに同じ数あるか。同じなら、どちらの文でも
// いちばん前の目印は同じ目印で、範囲が対応する。数えない範囲の見落としなどで合わなければ、絞らずに出す
function markersCorrespond(documentText, documentSkipped, sent) {
  return [LEGAL_START, ...BODY_START_MARKERS].every((marker) => occurrences(documentText, marker, documentSkipped).length === occurrences(sent, marker, NEVER).length);
}

// 行頭・行末の空白を取り、続いた空白を1つにする(全角を含むときは全角1つ)
function tidyLine(line) {
  return String(line)
    .replace(/^[\s　]+|[\s　]+$/gu, '')
    .replace(/[ \t　]{2,}/gu, (run) => (run.includes('　') ? '　' : ' '));
}

function tidyText(text) {
  return String(text).split('\n').map(tidyLine).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── 表紙・本文の様式の文を見分ける(画面で淡く出すため) ──
// 行ごとに空の様式の行で最も近いものと突き合わせ、「様式の行に記入を足した形」と言える行だけで、様式と2字以上
// 続けて合う文字を様式の文とする。誤るときは記入の側(濃い字)に倒す: 様式に似ていない行・記入の多い行は丸ごと
// 記入とし、様式の語を書き換えた途中に当たった字も記入とし、伏せ字(〔…〕)と見出し(行頭の【…】・＜…＞。どこを読んでいるかの手がかり)は様式の文にしない
const TEMPLATE_RUN_MIN = 2;
// 突き合わせた字数が、様式の行の6割以上かつ表示の行の4割以上なら、様式の行に記入を足した形とみなす
const TEMPLATE_COVER_MIN = 0.6;
const SHOWN_COVER_MIN = 0.4;
const { NOTE_MARKER } = require('../mask/templatenotes');

function canonical(character) {
  return character.normalize('NFKC').replace(/\s/u, ' ');
}

function visibleLength(chars) {
  return chars.filter((character) => !/[\s　]/u.test(character)).length;
}

// 空の様式の行の一覧(余白を詰め、空・印だけの行を除く)
function templateLineIndex(blankText) {
  const seen = new Set();
  const lines = [];
  /** @type {Set<string>} */
  const options = new Set();
  for (const raw of String(blankText || '').split('\n')) {
    const line = tidyLine(raw);
    if (!line.replace(CHECK_MARKS, '') || seen.has(line)) continue;
    seen.add(line);
    const chars = [...line];
    lines.push({ chars, canon: chars.map(canonical), visible: visibleLength(chars) });
    for (const option of checkOptions(chars)) if (option.label) options.add(option.label);
  }
  // 様式のチェック欄の項目の語(選ばなかった項目を淡くするのは、語が様式のままのときだけにするため)
  return Object.assign(lines, { options });
}

// ── チェック欄の項目と日付(画面の濃淡を、見分けの結果によらず決まった形にするため) ──
const CHECKED_MARK = /[☑☒🗹■✓✔✅]/u;
const ANY_MARK = /[☐□☑☒🗹■✓✔✅]/u;

// 行の中のチェック欄の項目。印と、その後ろの語(次の印・「・」・全角空白・続いた空白・印より前に開いた括弧の閉じの前まで)
/** @returns {Array<{start: number, end: number, checked: boolean, label: string}>} 位置は字の位置 */
function checkOptions(chars) {
  /** @type {Array<{start: number, end: number, checked: boolean, label: string}>} */
  const options = [];
  chars.forEach((character, at) => {
    if (!ANY_MARK.test(character)) return;
    let end = at + 1;
    while (end < chars.length && /[\s　]/u.test(chars[end])) end += 1;
    let depth = 0;
    for (; end < chars.length; end += 1) {
      const next = chars[end];
      if (ANY_MARK.test(next) || next === '・' || next === '　' || (/\s/u.test(next) && /\s/u.test(chars[end + 1] || ''))) break;
      if (/[（(]/u.test(next)) depth += 1;
      else if (/[）)]/u.test(next)) { if (!depth) break; depth -= 1; }
    }
    while (end > at + 1 && /[\s　]/u.test(chars[end - 1])) end -= 1;
    options.push({ start: at, end, checked: CHECKED_MARK.test(character), label: chars.slice(at + 1, end).join('').normalize('NFKC').replace(/\s/gu, '') });
  });
  return options;
}

// 記入のある日付(「（西暦）X年10月8日」「（西暦）〔生年月日〕」)。「（西暦）」から日までをひとかたまりにする。
// 年・月・日の欄に字(数字・伏せた年の X・●・〇・伏せ字)がなければ、様式の空欄の日付なので含めない
// 年の後ろに添えた和暦(「2024年（令和6年）10月8日」。様式の例と同じ書き方)も日付の中に含める
// 年だけを伏せた日付(「〔年1〕5月1日」。基準の年が決まらないときの伏せ字)は、伏せ字に続く月日も含める
const DATE_UNIT = /(?:[（(][\s　]*西暦[\s　]*[）)][\s　]*)?(?:〔[^〔〕\n]*〕(?:[\s　]*年)?(?:[\s　]*[^\s　年月日（）()～~〜]{0,4}[\s　]*月(?:[\s　]*[^\s　年月日（）()～~〜]{0,4}[\s　]*日)?)?|[^\s　年月日（）()～~〜:：]{0,6}[\s　]*年(?:[\s　]*[（(][^（）()\n]{0,12}[）)])?[\s　]*[^\s　年月日（）()～~〜]{0,4}[\s　]*月(?:[\s　]*[^\s　年月日（）()～~〜]{0,4}[\s　]*日)?)/gu;
const DATE_ENTRY = /[0-9０-９XxＸｘ●〇〔]/u;
const DATE_JOIN = /^[\s　]*[～~〜][\s　]*$/u;

// isEntry(位置) は、その字(UTF-16 の位置)が見分けで記入とされたか。日付の欄の字が様式の文だけの日付
// (様式の注の「令和7年2月版」など)は様式の文のままにする
/** @param {(at: number) => boolean} isEntry @returns {Array<[number, number]>} UTF-16 の位置 */
function enteredDates(text, isEntry) {
  const spans = [...text.matchAll(DATE_UNIT)]
    .map((match) => /** @type {[number, number]} */ ([match.index ?? 0, (match.index ?? 0) + match[0].length]))
    .filter(([from, to]) => {
      // 記入の字(数字・X・●・〇・〔)はどれも1つの UTF-16 の位置に収まるので、位置ごとに見る
      for (let at = from; at < to; at += 1) if (DATE_ENTRY.test(text[at]) && isEntry(at)) return true;
      return false;
    });
  // 記入のある日付どうしをつなぐ「～」も、期間のひとかたまりにする
  const joined = [...spans];
  for (let k = 1; k < spans.length; k += 1) {
    if (DATE_JOIN.test(text.slice(spans[k - 1][1], spans[k][0]))) joined.push([spans[k - 1][1], spans[k][0]]);
  }
  return joined;
}

// 表示の行 shown と様式の行 template の最長共通部分列。shown の各字が template と合ったか(続けて合う長さつき)
function matchRuns(shown, template) {
  const n = shown.length;
  const m = template.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = shown[i] === template[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  /** @type {Array<number>} 合った template の位置(合わなければ -1) */
  const pair = new Array(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (shown[i] === template[j]) { pair[i] = j; i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  }
  return { length: table[0][0], pair };
}

/** @typedef {{text: string, muted?: boolean}} Segment */
/** @typedef {{kind: 'text', text: string, lines: Array<Array<Segment>>}|{kind: 'legal', lines: Array<{kind: string, text: string}>}} PreviewPart */

// 1行を、様式の文(muted)と記入に分けた区切りにする
/** @returns {Array<Segment>} */
function templateSegments(line, index) {
  const chars = [...line];
  const canon = chars.map(canonical);
  const visible = visibleLength(chars);
  const muted = new Array(chars.length).fill(false);
  // 様式の行に記入を足した形と言える行か(選ばなかった項目を淡くするのはこの行だけ。本文の「□」の箇条書きや伏せ字代わりの「□□」を淡くしないため)
  let templateLike = false;
  if (line === NOTE_MARKER) muted.fill(true);
  else if (visible) {
    /** @type {{template: {chars: Array<string>, visible: number}, result: {length: number, pair: Array<number>}}|null} */
    let best = null;
    for (const template of index) {
      // 割合の条件を満たしようがない長さの行は比べない(長い記入の段落で突き合わせの手間を増やさないため)
      if (template.visible < visible * SHOWN_COVER_MIN || visible < template.visible * TEMPLATE_COVER_MIN) continue;
      const result = matchRuns(canon, template.canon);
      // 合った字数が同じなら、合わなかった様式の字が少ない行(長い行の一部と取り違えると、残りが消えた様式の字に見えるため)
      if (!best || result.length > best.result.length
        || (result.length === best.result.length && template.chars.length < best.template.chars.length)) best = { template, result };
    }
    if (best) {
      const matchedVisible = best.result.pair.filter((at, position) => at >= 0 && !/[\s　]/u.test(chars[position])).length;
      if (matchedVisible >= best.template.visible * TEMPLATE_COVER_MIN && matchedVisible >= visible * SHOWN_COVER_MIN) {
        templateLike = true;
        // 様式の側でも続いている合った字の並び
        const { pair } = best.result;
        const runs = [];
        let start = 0;
        while (start < chars.length) {
          if (pair[start] < 0) { start += 1; continue; }
          let end = start + 1;
          while (end < chars.length && pair[end] === pair[end - 1] + 1) end += 1;
          runs.push({ start, end, from: pair[start], to: pair[end - 1] + 1 });
          start = end;
        }
        // 並びの前と後ろの隙間を見る。様式の字(空白でないもの)が消えた隙間と、様式に空欄のない行の途中へ字が足された
        // 隙間は、医師が様式の語を書き換えた跡で、並びが名前の中の同じ字に当たったおそれがある(「上記医療機関」を
        // 「架空医療機関附属病院」「上記医療法人架空会記念病院」にした「医療機関」「医療」)。跡に接する並びは、片側でも
        // 様式の文にしない。跡のない並びのうち、片側が様式どおりにつながる(隙間がない、または様式の空欄(空白)に書いた)
        // ものだけを様式の文にする。行の終わりに書き足した記入と、伏せ字が入れ替わった隙間は跡に数えない(様式の欄に
        // 値を書く普通の形と、送る文の伏せ字の置き換えのため)。チェックの印の入れ替え(☐を☑に)も欄の普通の埋め方なので数えない
        const templateChars = best.template.chars;
        const marks = /[☐☑☒🗹□■✓✔✅]/gu;
        const gapOf = (templateFrom, templateTo, shownFrom, shownTo, atLineEnd) => {
          const templateGap = templateChars.slice(templateFrom, templateTo);
          const shownGap = chars.slice(shownFrom, shownTo).join('').replace(marks, '');
          const inserted = visibleLength([...shownGap]) > 0;
          const onlyMasks = inserted && visibleLength([...shownGap.replace(/〔[^〔〕\n]*〕/gu, '')]) === 0;
          const removedTemplate = visibleLength([...templateGap.join('').replace(marks, '')]) > 0;
          // 様式の空欄(空白)。突き合わせが空欄の空白を記入の後ろの空白に当てると隙間が空になるので、欄の名前(「：」で
          // 終わる)の直後で様式の次の字が空白の所も空欄とみなす(「主病名：　副病名：」に「統合失調症」と書いた形)。
          // 選択肢の語の隣などには広げない(「☐ 男性」の欄に書いた「架空男性病院」の「男性」を淡くしないため)
          const blank = templateGap.length > 0
            || (/[:：]/u.test(templateChars[templateFrom - 1] || '') && /[\s　]/u.test(templateChars[templateTo] || ''));
          const trace = !onlyMasks && (removedTemplate || (inserted && !blank && !atLineEnd));
          const follows = !trace && (!inserted || blank || onlyMasks);
          // 記入が足されたか、それが空欄(様式の空白の隙間、または欄の名前の直後の空欄)に入ったか
          return { trace, follows, inserted: inserted && !onlyMasks, intoBlank: blank };
        };
        runs.forEach((run, position) => {
          if (visibleLength(chars.slice(run.start, run.end)) < TEMPLATE_RUN_MIN) return;
          const previous = position > 0 ? runs[position - 1] : { end: 0, to: 0 };
          const last = position === runs.length - 1;
          const next = last ? { start: chars.length, from: templateChars.length } : runs[position + 1];
          const before = gapOf(previous.to, run.from, previous.end, run.start, false);
          const after = gapOf(run.to, next.from, run.end, next.start, last && run.to === templateChars.length);
          // 両側に記入が足された並びは、片側が空欄でなければ、名前の中に様式の語が当たったおそれがある
          // (「☐ 男性」の欄に「架空男性病院」と書いた「男性」)
          const sandwiched = before.inserted && after.inserted && !before.intoBlank && !after.intoBlank;
          if (!before.trace && !after.trace && !sandwiched && (before.follows || after.follows)) muted.fill(true, run.start, run.end);
        });
      }
    }
  }
  const text = chars.join('');
  // matchAll の位置は UTF-16 の位置なので、字の位置に直して当てる
  const codeUnitToChar = [];
  chars.forEach((character, position) => { for (let k = 0; k < character.length; k += 1) codeUnitToChar.push(position); });
  codeUnitToChar.push(chars.length);
  if (line !== NOTE_MARKER) {
    // 記入のある日付は「（西暦）」から日まで濃く(様式の字が値の間に淡く挟まると、1つの値が縞に切れて読みにくいため)
    for (const [from, to] of enteredDates(text, (at) => !muted[codeUnitToChar[at]])) muted.fill(false, codeUnitToChar[from], codeUnitToChar[to]);
    // チェック欄は、選んだ項目(印と語)を濃く、選ばなかった項目を淡くする(確かめたいのはどれを選んだかのため)。
    // 選ばなかった項目でも、語が様式の項目と違えば記入が入っているので、見分けの結果のままにする
    for (const option of checkOptions(chars)) {
      // 選んだ印が様式の字と合った所(説明文の「✓を付ける」「☑を付けること」)は、選んだ項目ではなく様式の文
      if (option.checked) { if (!muted[option.start]) muted.fill(false, option.start, option.end); }
      // 印が続いた所(「□□病院」。伏せ字代わりの四角)はチェック欄ではないので淡くしない
      else if (templateLike && !ANY_MARK.test(chars[option.start - 1] || '') && !ANY_MARK.test(chars[option.start + 1] || '')
        && (!option.label || index.options?.has(option.label))) muted.fill(true, option.start, option.end);
    }
  }
  // 伏せ字と行頭の見出しは記入の側
  const keep = [...text.matchAll(/〔[^〔〕\n]*〕/gu)].map((match) => [match.index, match.index + match[0].length]);
  const heading = text.match(/^(?:【[^】\n]*】|＜[^＞\n]*＞)/u);
  if (heading) keep.push([0, heading[0].length]);
  for (const [from, to] of keep) muted.fill(false, codeUnitToChar[from], codeUnitToChar[to]);
  if (line !== NOTE_MARKER) {
    // 記入のある ICDコードは、様式にもとからある「F」も含めて濃くする(1つの値の頭だけが淡いと、値が切れて読みにくいため)
    for (const match of text.matchAll(/[IＩ][CＣ][DＤ][\s　]*コード[\s　]*[:：][\s　]*([FＦ][\s　]*[0-9０-９][0-9０-９.．]*)/gu)) {
      const from = (match.index ?? 0) + match[0].length - match[1].length;
      const to = (match.index ?? 0) + match[0].length;
      let entered = false;
      for (let at = from; at < to; at += 1) if (/[0-9０-９]/u.test(text[at]) && !muted[codeUnitToChar[at]]) entered = true;
      if (entered) muted.fill(false, codeUnitToChar[from], codeUnitToChar[to]);
    }
    // 括弧は開きと閉じを同じ濃さにそろえる。中に記入(括弧と空白のほかの濃い字)があれば両方を濃く
    // (「（〔患者イニシャル〕）」「（ICDコード：F20）」)、なければ片方が淡いとき両方を淡くする(「（ICDコード：F）」)。
    // 開きと閉じの濃さが違うと、どこまでが1つの値か揺れて見えるため
    /** @type {Array<number>} */
    const opens = [];
    chars.forEach((character, position) => {
      if (/[（(]/u.test(character)) opens.push(position);
      else if (/[）)]/u.test(character) && opens.length) {
        const open = /** @type {number} */ (opens.pop());
        let entered = false;
        for (let k = open + 1; k < position; k += 1) if (!muted[k] && !/[\s　（()）]/u.test(chars[k])) entered = true;
        const both = entered ? false : (muted[open] || muted[position]);
        muted[open] = both;
        muted[position] = both;
      }
    });
  }
  // 字下げの空白だけが淡くても見た目は変わらないので、空白は前の字に合わせて区切りを減らす
  const segments = [];
  chars.forEach((character, position) => {
    const isMuted = /[\s　]/u.test(character) && position > 0 ? muted[position - 1] : muted[position];
    const last = segments.at(-1);
    if (last && last.muted === isMuted) last.text += character;
    else segments.push({ text: character, muted: isMuted });
  });
  return segments.map((segment) => (segment.muted ? { text: segment.text, muted: true } : { text: segment.text }));
}

// 表紙・本文の文を、行ごとの区切りにする(空き行は空の配列)
function templateLines(text, index) {
  return String(text).split('\n').map((line) => (line ? templateSegments(line, index) : []));
}

// 元の文の [start, end) に伏せ字の操作を当てる。範囲の境をまたぐ操作は、範囲を広げて伏せ字ごと出す
function maskedSlice(text, operations, start, end) {
  let from = start;
  let to = end;
  for (const operation of operations) {
    if (operation.start < to && operation.end > from) {
      from = Math.min(from, operation.start);
      to = Math.max(to, operation.end);
    }
  }
  let out = '';
  let cursor = from;
  // 同じ位置では幅0の挿入(自動の段落番号)を先にする(伏せ字の前に番号を出す。後にすると飛ばされる)
  for (const operation of operations.filter((item) => item.start >= from && item.end <= to).sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (operation.start < cursor) continue;
    out += text.slice(cursor, operation.start) + operation.replacement;
    cursor = operation.end;
  }
  return out + text.slice(cursor, to);
}

// 元の文の位置を、置き換えを当てたあとの文の位置にする。置き換えの中の位置は、置き換えた文の頭にする
function maskedPosition(operations) {
  const sorted = [...operations].sort((a, b) => a.start - b.start);
  return (position) => {
    let delta = 0;
    for (const operation of sorted) {
      if (operation.start >= position) break;
      if (operation.end > position) return operation.start + delta;
      delta += operation.replacement.length - (operation.end - operation.start);
    }
    return position + delta;
  };
}

// 空の様式の行と比べる形(余白を詰め、チェックの印を1つの形にそろえる。印を付けただけの行を様式の行とみなすため)
function templateKey(line) {
  return tidyLine(line).replace(/[☐☑☒🗹□■✓✔✅]/gu, '☐');
}

// 行ごとの [start, end)(元の文の位置)
function lineRanges(text, start, end) {
  const ranges = [];
  let cursor = start;
  while (cursor <= end) {
    const newline = text.indexOf('\n', cursor);
    const lineEnd = newline < 0 || newline > end ? end : newline;
    ranges.push({ start: cursor, end: lineEnd });
    if (lineEnd >= end) break;
    cursor = lineEnd + 1;
  }
  return ranges;
}

function firstLine(text) {
  return tidyLine(String(text || '').split('\n').find((line) => line.trim()) || '');
}

function shorten(text) {
  const chars = [...text];
  return chars.length > QUESTION_HEAD_MAX ? `${chars.slice(0, QUESTION_HEAD_MAX).join('')}…` : text;
}

// 関係法規欄の記入の一覧(元の文の位置で作り、伏せ字を当てた文)
function legalEntries(report, operations, region, isExcluded) {
  const document = report.document || {};
  const text = String(document.text || '');
  const inRegion = (document.offsets || []).filter((unit) => unit.end > region.start && unit.start < region.end);
  const units = new Map((document.offsets || []).map((unit) => [unit.internal_id, unit]));
  // 表の行が属する節の見出し。文書の見出しの段落に送る文と同じ伏せ字を当てたもの(伏せる値が見出しの字に重なると、
  // 送る文では見出しも伏せ字になるため)。見出しの段落がない節は、様式の定義の見出しを使わない(送る文で伏せた字を
  // 画面に戻さないため)。表の行の見出しを、すぐ前の「＜…＞」の段落で決めない(見出しの段落を消した文書や、医師が
  // 補足の見出しを書いた文書で、記入が別の節の下に出るため)
  const MISSING_HEADING = '（入院形態の見出しなし）';
  // 見出しは自動の段落番号(幅0の挿入)を除いて読む(番号が頭に付くと「＜…＞」の見出しと分からなくなるため。見出しは名前だけを出す)
  const headingOperations = operations.filter((operation) => operation.end > operation.start);
  const headingOf = new Map();
  for (const section of report.legal || []) {
    const headingUnit = section.internal_id ? units.get(section.internal_id) : null;
    const masked = headingUnit ? tidyLine(maskedSlice(text, headingOperations, headingUnit.start, headingUnit.end)) : '';
    const sectionHeading = masked ? (masked.match(/^＜[^＞]+＞/u)?.[0] || masked) : MISSING_HEADING;
    for (const row of section.rows || []) headingOf.set(`${row.table_index}:${row.row_index}`, sectionHeading);
  }
  // 入院形態の見出しの段落(様式の見出しは表の外の段落)
  const headingParagraphs = inRegion
    .filter((unit) => unit.type === 'paragraph')
    // 見出しの段落も送る文と同じく伏せる(医師が「＜〇〇病院での経過＞」のような段落を書いたとき、平文で出さないため)
    .map((unit) => ({ start: unit.start, text: tidyLine(maskedSlice(text, headingOperations, unit.start, unit.end)) }))
    .filter((item) => /^＜[^＞]+＞/u.test(item.text));
  // 隠すのは、チェックの印をそろえて空の様式の行と一字一句同じ行だけ(様式の文に個人情報はない)。記入の文字の
  // 差分(diff.physicianRanges)では選ばない。様式の文を消して書き換えた行(「☐　市区町村長から…」を「☑　市村」に)は
  // 差分に印しか残らず、送る個人情報が表示から消えるため
  const blankLines = new Set(String(report.diff?.blank?.text || '').split('\n').map(templateKey).filter(Boolean));
  const entries = [];
  for (const unit of inRegion) {
    for (const line of lineRanges(text, Math.max(unit.start, region.start), Math.min(unit.end, region.end))) {
      const raw = tidyLine(text.slice(line.start, line.end));
      if (!raw.replace(CHECK_MARKS, '') || blankLines.has(templateKey(raw))) continue;
      // 送る文から除いた様式の固定文(lib/ai/prompt.js の BOILERPLATE_RANGES)の中は、送らないので出さない
      if (isExcluded(line.start, line.end)) continue;
      const body = tidyLine(maskedSlice(text, operations, line.start, line.end));
      if (!body) continue;
      // 表の行は属する節の見出し。表の外の段落と、どの節にも属さない表(様式にない表)は、前にある見出しの段落
      const sectionHeading = unit.type === 'cell' ? headingOf.get(`${unit.table_index}:${unit.row_index}`) : undefined;
      const heading = sectionHeading
        || [...headingParagraphs].reverse().find((paragraph) => paragraph.start <= line.start)?.text.match(/^＜[^＞]+＞/u)?.[0]
        || null;
      // 医師が書いた見出しだけの段落は、その位置に見出しとして必ず出す(後ろの記入が表のセルだけだと、表の見出しが
      // 付いてこの段落がどこにも出なかったため)
      if (unit.type === 'paragraph' && tidyLine(maskedSlice(text, headingOperations, line.start, line.end)) === heading) {
        entries.push({ start: line.start, heading, question: null, text: null });
        continue;
      }
      // 設問は同じ行の左のセル。設問の続きの行(左のセルが空)は、上の行へさかのぼって最初の設問を使う
      let question = null;
      if (unit.type === 'cell') {
        const rows = document.tables?.[unit.table_index]?.rows || [];
        for (let index = unit.row_index; index >= 0 && !question; index -= 1) {
          const promptCell = rows[index]?.cells?.[0];
          const promptUnit = promptCell ? units.get(promptCell.id) : null;
          if (!promptUnit || promptUnit.internal_id === unit.internal_id) break;
          const head = firstLine(maskedSlice(text, operations, promptUnit.start, promptUnit.end));
          if (head) question = shorten(head);
        }
      }
      entries.push({ start: line.start, heading, question, text: body, table: unit.type === 'cell' ? unit.table_index : null });
    }
  }
  return entries.sort((a, b) => a.start - b.start);
}

// 関係法規欄の行を種類つきで返す。画面は種類ごとに組む(設問の下の記入は、折り返した行も字下げの位置にそろえるため)。
// kind は title(欄の名前)・heading(入院形態の見出し)・question(設問の頭)・entry(設問の下の記入)・
// plain(設問のない記入)・none(記入がないとき)
function renderLegalLines(entries) {
  /** @type {Array<{kind: string, text: string}>} */
  const lines = [{ kind: 'title', text: LEGAL_START }];
  if (!entries.length) {
    lines.push({ kind: 'none', text: '（記入した文はありません）' });
    return lines;
  }
  let heading;
  let question;
  let table;
  for (const entry of entries) {
    if (entry.heading !== heading) {
      heading = entry.heading;
      question = undefined;
      lines.push({ kind: 'heading', text: heading || '（見出しのない記入）' });
    }
    // 見出しだけの段落(上で見出しとして出した)
    if (entry.text === null) continue;
    // 左に設問のセルが見つからない表の行(日付だけの行の左のセルが結合などで取れないとき)は、同じ表の上の設問の続きとして
    // 字下げをそろえる(設問の頭のない行だけ左端に出て、並びがずれるため)
    // 設問の番号(「５．」「４－１．」)で始まる行は、医師が書き足した設問のセルなので続きにしない
    const continues = entry.question === null && entry.table !== null && entry.table === table && question && !QUESTION_NUMBER.test(entry.text);
    table = entry.table;
    if (continues) {
      lines.push({ kind: 'entry', text: entry.text });
      continue;
    }
    if (entry.question !== question) {
      question = entry.question;
      if (question) lines.push({ kind: 'question', text: question });
    }
    lines.push({ kind: question ? 'entry' : 'plain', text: entry.text });
  }
  return lines;
}

// 種類つきの行を文にする(見出しと「記入なし」の前は空き行、記入は全角1字下げ)
function legalLinesToText(lines) {
  const out = [];
  for (const line of lines) {
    if (line.kind === 'heading' || line.kind === 'none') out.push('');
    out.push(line.kind === 'entry' ? `　${line.text}` : line.text);
  }
  return out.join('\n');
}

function renderLegal(entries) {
  return legalLinesToText(renderLegalLines(entries));
}

/**
 * @param {{report: any, reportText: string, operations?: Array<{start: number, end: number, replacement: string}>|null,
 *   replacements?: Array<{start: number, end: number, replacement: string}>,
 *   excludedInMasked?: Array<{start: number, end: number}>}} input
 *   operations は伏せ字、replacements は注書きの置き換え(どちらも元の文の位置)。excludedInMasked は、その2つを当てた文で
 *   送る文から除いた固定文の範囲(当てたあとの文の位置)
 * @returns {{text: string, legalSummarized: boolean, parts?: Array<PreviewPart>}}
 *   parts は画面が組むための区切り(関係法規欄を絞ったときだけ)。text は同じ中身を1つの文にしたもの。
 *   表紙・本文の lines は行ごとの区切りで、muted の区切りは様式の文(画面で淡く出す)
 */
function buildPreview({ report, reportText, operations, replacements = [], excludedInMasked = [] }) {
  const sent = String(reportText || '');
  const documentText = String(report?.document?.text || '');
  const full = { text: tidyText(sent), legalSummarized: false };
  // 伏せ字の操作が分からないときは、送る文をそのまま(余白だけ詰めて)出す
  if (!Array.isArray(operations)) return full;
  const replaced = [...operations, ...replacements];
  const toMasked = maskedPosition(replaced);
  const isExcluded = (start, end) => excludedInMasked.some((range) => toMasked(start) >= range.start && toMasked(end) <= range.end);
  // 送る文で消える目印(伏せ字に置き換わる値・送らない固定文の中)は数えない
  const skipped = (at, length) => replaced.some((range) => at < range.end && at + length > range.start) || isExcluded(at, at + length);
  const sentRegion = legalRegion(sent);
  const documentRegion = legalRegion(documentText, skipped);
  // 関係法規欄の範囲が決まらない・文書の文と送る文で範囲が対応しないときも、絞らずに出す
  if (!sentRegion || !documentRegion || !markersCorrespond(documentText, skipped, sent)) return full;
  const legalLines = renderLegalLines(legalEntries(report, operations, documentRegion, isExcluded));
  const before = tidyText(sent.slice(0, sentRegion.start));
  const after = tidyText(sent.slice(sentRegion.end));
  // 同じ版を掲載し直した空の様式の行も、様式の行として淡く出す(lib/docx/diff.js の alternateBlanks)
  const index = templateLineIndex([report.diff?.blank, ...(report.diff?.alternateBlanks || [])].map((blank) => blank?.text || '').join('\n'));
  /** @type {Array<PreviewPart>} */
  const parts = [];
  if (before) parts.push({ kind: 'text', text: before, lines: templateLines(before, index) });
  parts.push({ kind: 'legal', lines: legalLines });
  if (after) parts.push({ kind: 'text', text: after, lines: templateLines(after, index) });
  return { text: [before, legalLinesToText(legalLines), after].filter(Boolean).join('\n\n'), legalSummarized: true, parts };
}

module.exports = { LEGAL_START, buildPreview, renderLegal, renderLegalLines, templateLineIndex, templateSegments, tidyLine, tidyText };
