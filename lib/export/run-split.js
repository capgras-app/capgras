'use strict';

// 1つの run(w:r)を文の途中で分ける。Word のコメントの範囲を、引用の文の前後だけにするため(R4)。
// run の単位でしか範囲を付けないと、長い run の途中の1文への指摘でも段落全体に色が付き、どの文への指摘か分からない。
// 分けた run には元の run の属性と書式(w:rPr)をそのまま写すので、文字も見た目も変わらない。
// 分けるのは、中身が書式・文字(w:t)・タブ・改行・記号だけの run に限る。フィールドの印・図・脚注の参照などを含む run、
// 文字の幅や組み方を run の並びで決める書式(w:fitText・w:eastAsianLayout)の run は分けない(呼び出し側が run 全体に付ける)。

const { decodeXml, extractText } = require('../docx/docx');

const RUN = /^<w:r\b([^>]*)>([\s\S]*)<\/w:r>$/;
// 分けてよい run の中身(書式の w:rPr は先頭だけで、別に読む)
const CHILD = /\s+|<w:t\b([^>]*?)(?<!\/)>([\s\S]*?)<\/w:t>|<w:t\b[^>]*\/>|<w:(?:tab|br|cr|sym|lastRenderedPageBreak|noBreakHyphen|softHyphen)\b[^>]*\/>/y;
// 文字の数え方は extractText と同じ(実体参照は1つで1字以上、ほかは1つのコードポイント)
const CHARACTER = /&(?:#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);|[\s\S]/giuy;
// 並んだ run をまとめて描く書式。分けると見た目が変わることがある
const GROUPED_PROPERTIES = /<w:(?:fitText|eastAsianLayout)\b/;

// 字のまとまり(書記素。基の字と、後ろに続く結合文字・異体字セレクタ・ZWJ でつないだ字など)の境。まとまりの途中で run を分けると、
// 後ろの字が前の字と組まれず、字形が変わることがあるので、まとまりの境でだけ分ける
const GRAPHEMES = new Intl.Segmenter('ja', { granularity: 'grapheme' });

/**
 * run を分けられる位置を調べる。分けられない run は null。
 * 戻り値の offsets は、run の文(extractText)の中で分けてよい位置(0 と文の長さは含めない)。
 * preceding は、同じ段落・セルの中でこの run より前の文。字のまとまりには前の字を見て決まるもの(国旗の2字・ZWJ でつないだ字)があるので、
 * 前の文から続くまとまりの途中で分けないために渡す
 * @param {string} runXml
 * @param {string} [preceding]
 * @returns {{ length: number, offsets: Set<number> } | null}
 */
function splittableOffsets(runXml, preceding = '') {
  const run = analyzeRun(runXml, preceding);
  return run && { length: run.length, offsets: run.offsets };
}

/**
 * run を cuts の位置で分け、分け目に cuts の文字列(コメントの印など)を入れた XML を返す。分けられないときは null。
 * @param {string} runXml
 * 字のまとまりの判定は位置を決めた側(splittableOffsets。前の文も見る)で済ませてあるので、ここでは字の境
 * (サロゲートペア・実体参照の途中でない所)だけを見る
 * @param {Map<number, string>} cuts 分ける位置(splittableOffsets の offsets のどれか) → 分け目に入れる XML
 * @returns {string | null}
 */
function splitRun(runXml, cuts) {
  const run = analyzeRun(runXml);
  if (!run) return null;
  const offsets = [...cuts.keys()].sort((left, right) => left - right);
  if (!offsets.length || offsets.some((offset) => !run.cuttable.has(offset))) return null;

  const pieces = [];
  let current = '';
  let next = 0;
  for (const child of run.children) {
    if (child.kind !== 'text') {
      // 分け目がこの子の前(子の始まりの位置)なら、ここで切る
      while (next < offsets.length && offsets[next] === child.start && child.start > 0) {
        pieces.push(current); current = ''; next += 1;
      }
      current += child.xml;
      continue;
    }
    let rawStart = 0;
    for (; next < offsets.length && offsets[next] <= child.end; next += 1) {
      const offset = offsets[next];
      if (offset === child.start) { pieces.push(current); current = ''; continue; }
      if (offset === child.end) {
        current += rawStart ? textElement(child, child.raw.slice(rawStart)) : child.xml;
        rawStart = child.raw.length;
        pieces.push(current); current = '';
        continue;
      }
      const rawCut = /** @type {number} */ (child.rawAt.get(offset - child.start));
      current += textElement(child, child.raw.slice(rawStart, rawCut));
      pieces.push(current); current = '';
      rawStart = rawCut;
    }
    // 途中で分けなかった w:t は元のまま写す
    if (rawStart === 0) current += child.xml;
    else if (rawStart < child.raw.length) current += textElement(child, child.raw.slice(rawStart));
  }
  pieces.push(current);
  if (pieces.length !== offsets.length + 1) return null;

  const runs = pieces.map((body) => `<w:r${run.attributes}>${run.properties}${body}</w:r>`);
  // 分けたあとの文が元の文と同じで、分け目が求めた位置にあることを確かめる(違えば分けない)
  const texts = runs.map((xml) => extractText(xml));
  let position = 0;
  for (let index = 0; index < texts.length; index += 1) {
    position += texts[index].length;
    if (index < offsets.length && position !== offsets[index]) return null;
    if (!texts[index].length) return null;
  }
  if (texts.join('') !== run.text) return null;
  return runs.map((xml, index) => (index < offsets.length ? xml + cuts.get(offsets[index]) : xml)).join('');
}

function textElement(child, raw) {
  return `<w:t${child.attributes}>${raw}</w:t>`;
}

// 本文の平文を含むので、結果を覚えておかない(呼ぶのは範囲の端の run だけ)
function analyzeRun(runXml, preceding = '') {
  const match = RUN.exec(runXml);
  if (!match) return null;
  const [, attributes, inner] = match;
  if (attributes.endsWith('/')) return null;
  let cursor = /^\s*/.exec(inner)?.[0].length || 0;
  const propertiesEnd = runPropertiesEnd(inner, cursor);
  if (propertiesEnd < 0) return null;
  const properties = inner.slice(cursor, propertiesEnd);
  if (GROUPED_PROPERTIES.test(properties)) return null;
  cursor = propertiesEnd;

  const text = extractText(runXml);
  const children = [];
  const offsets = new Set();
  let length = 0;
  while (cursor < inner.length) {
    CHILD.lastIndex = cursor;
    const token = CHILD.exec(inner);
    if (!token) return null;
    cursor = CHILD.lastIndex;
    const xml = token[0];
    const start = length;
    if (/^\s/.test(xml)) { children.push({ kind: 'space', xml, start, end: start }); continue; }
    if (length > 0) offsets.add(length);
    // 子ごとの文は、同じ書式の run に入れて数える(記号のフォントの字の読み替えを extractText と同じにする)
    const own = extractText(`<w:r>${properties}${xml}</w:r>`);
    length += own.length;
    if (token[2] === undefined) { children.push({ kind: 'other', xml, start, end: length }); continue; }
    const child = { kind: 'text', xml, start, end: length, attributes: preserved(token[1]), raw: token[2], rawAt: new Map() };
    children.push(child);
    if (!canSplitInside(token[1], token[2], own)) continue;
    let decoded = 0;
    CHARACTER.lastIndex = 0;
    for (let raw = 0; raw < token[2].length;) {
      CHARACTER.lastIndex = raw;
      const character = CHARACTER.exec(token[2]);
      if (!character) break;
      raw = CHARACTER.lastIndex;
      decoded += decodeXml(character[0]).length;
      if (raw < token[2].length) {
        child.rawAt.set(decoded, raw);
        offsets.add(start + decoded);
      }
    }
  }
  if (length !== text.length || children.map((child) => (child.kind === 'space' ? '' : extractText(`<w:r>${properties}${child.xml}</w:r>`))).join('') !== text) return null;
  offsets.delete(0);
  offsets.delete(length);
  const cuttable = new Set(offsets);
  const boundaries = new Set([...GRAPHEMES.segment(preceding + text)].map((segment) => segment.index - preceding.length));
  for (const offset of offsets) if (!boundaries.has(offset)) offsets.delete(offset);
  return { attributes, properties, children, text, length, offsets, cuttable };
}

// w:t の中で分けてよいか。記号のフォントの読み替えで字数が変わる文、空白を保たない指定で端に空白がある文は分けない
// (分けると端の空白の見え方が変わるため)
function canSplitInside(attributes, raw, own) {
  const decoded = decodeXml(raw);
  if (own.length !== decoded.length) return false;
  if (spaceValue(attributes) !== 'preserve' && /^\s|\s$/.test(decoded)) return false;
  return true;
}

// 分けた w:t は端に空白が来ることがあるので、空白を保つ指定を付ける
// 等号の前後の空白・一重引用符の書き方も読み、ほかの値(default など)は preserve に置き換える
const XML_SPACE = /\sxml:space\s*=\s*(["'])(.*?)\1/;
function spaceValue(attributes) {
  return XML_SPACE.exec(attributes)?.[2].trim();
}
function preserved(attributes) {
  return `${attributes.replace(XML_SPACE, '')} xml:space="preserve"`;
}

// run の書式(w:rPr)の終わりの位置。書式がなければ start、形が読めなければ -1。
// w:rPr の中には変更履歴の前の書式(w:rPrChange の中の w:rPr)が入れ子になることがあるので、深さを数える
function runPropertiesEnd(inner, start) {
  if (!/^<w:rPr(?=[\s/>])/.test(inner.slice(start))) return start;
  const tag = /<w:rPr(?=[\s/>])[^>]*?(\/?)>|<\/w:rPr>/g;
  tag.lastIndex = start;
  let depth = 0;
  for (let found = tag.exec(inner); found; found = tag.exec(inner)) {
    if (found[0].startsWith('</')) depth -= 1;
    else if (!found[1]) depth += 1;
    if (depth === 0) return tag.lastIndex;
  }
  return -1;
}

module.exports = { splitRun, splittableOffsets };
