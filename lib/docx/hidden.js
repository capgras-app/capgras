'use strict';

// Word の見えない文字の見分け。印刷にも Word の通常の画面にも出ない文字は、文書の文として読まない
// (見えない文に記載チェックや AI が指摘を付けず、見えない文に書いた指示を AI に読ませないため)。
// 見えない文字とするもの:
// - 隠し文字(w:vanish)。文字そのものの書式のほか、文字のスタイル・段落のスタイル(basedOn をたどる)・文書の既定からも引く
// - 1pt 以下の文字(w:sz が 2 以下)
// - 白い文字(w:color が FFFFFF)。ただし文字・段落・セル・行・表に網掛け・蛍光ペンがあるとき、表のスタイルのある表・
//   網掛けのある入れ子の表の中、ページの色があるとき、テキストボックスの中では読む
//   (背景の色が白でなければ見えるため。表のスタイルの網掛け・テーマの色・図形の塗りは引かないので、見えるほうに倒す)
// 変更履歴に残った変更前の書式(w:rPrChange・w:pPrChange・表・行・セルの変更前の書式)は今の書式ではないので見ない。

const RUN_PATTERN = /<w:r\b[^>]*(?<!\/)>[\s\S]*?<\/w:r>/g;
// 属性の等号の前後の空白と一重引用符も XML として正しいので許す
const VANISH = /<w:vanish\b(?![^>]*\bw:val\s*=\s*["'](?:0|false|off)["'])[^>]*\/?>/;
const VANISH_ANY = /<w:vanish\b[^>]*\/?>/;
const MAX_INVISIBLE_SIZE = 2;

// 変更履歴の変更前の書式(文字・段落・表・行・セル)を除く
function withoutChanges(xml) {
  return String(xml).replace(/<w:(rPr|pPr|tblPr|tblPrEx|trPr|tcPr)Change\b[^>]*\/>|<w:(rPr|pPr|tblPr|tblPrEx|trPr|tcPr)Change\b[^>]*(?<!\/)>[\s\S]*?<\/w:\2Change>/g, '');
}

const attributeValue = (tag, name) => tag?.match(new RegExp(`\\bw:${name}\\s*=\\s*["']([^"']*)["']`))?.[1];

// 文字の書式(w:rPr)に、隠し文字の指定があるか(番号の書式など、run でない所の書式にも使う)
/** @param {string} properties */
function hasVanish(properties) {
  return VANISH.test(properties);
}

// 書式の中の隠し文字の指定: true・false・書いていない(undefined)
/** @param {string} properties */
function vanishState(properties) {
  if (!VANISH_ANY.test(properties)) return undefined;
  return VANISH.test(properties);
}

/** @param {string} properties */
function sizeOf(properties) {
  const value = attributeValue(properties.match(/<w:sz\b[^>]*>/)?.[0], 'val');
  return value === undefined ? undefined : Number(value);
}

// 文字の色。テーマの色(themeColor)は val より優先されるが引かないので、白と決めない値を返す
/** @param {string} properties */
function colorOf(properties) {
  const tag = properties.match(/<w:color\b[^>]*>/)?.[0];
  if (attributeValue(tag, 'themeColor')) return 'theme';
  return attributeValue(tag, 'val');
}

// 網掛け(w:shd)が白以外を塗るか。塗りの色 fill のほか、clear・nil 以外の柄(solid・pct50 など)は柄の色 color も塗る。
// テーマの塗り(themeFill)・柄のテーマの色(themeColor)は引かないので塗るほうに倒す
/** @param {string|undefined} tag */
function shadingPaints(tag) {
  if (!tag) return false;
  if (attributeValue(tag, 'themeFill')) return true;
  const fill = attributeValue(tag, 'fill');
  if (fill && !/^(auto|ffffff)$/i.test(fill)) return true;
  const pattern = attributeValue(tag, 'val');
  if (!pattern || /^(clear|nil)$/i.test(pattern)) return false;
  return Boolean(attributeValue(tag, 'themeColor')) || !/^ffffff$/i.test(attributeValue(tag, 'color') || '');
}

// 網掛け・蛍光ペンで、背景が白でなくなるか
/** @param {string} properties */
function hasBackground(properties) {
  if (shadingPaints(properties.match(/<w:shd\b[^>]*>/)?.[0])) return true;
  const highlight = attributeValue(properties.match(/<w:highlight\b[^>]*>/)?.[0], 'val');
  return Boolean(highlight && !/^none$/i.test(highlight));
}

/** @param {string} xml */
function runPropertiesOf(xml) {
  return withoutChanges(xml).match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || '';
}

/** @param {string} paragraphXml */
function paragraphPropertiesOf(paragraphXml) {
  return withoutChanges(paragraphXml).match(/^<w:p\b[^>]*>\s*(<w:pPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:pPr>)/)?.[1] || '';
}

// 段落のスタイル(段落のすぐ下の書式の pStyle。変更前の書式・テキストボックスの中の段落のものは取らない)
/** @param {string} paragraphXml */
function paragraphStyleOf(paragraphXml) {
  return attributeValue(paragraphPropertiesOf(paragraphXml).match(/<w:pStyle\b[^>]*>/)?.[0], 'val') || null;
}

// 要素のすぐ下の書式(w:tblPr・w:tcPr)。自己終了の書式の後ろで、入れ子の表の書式を探しに行かない
/** @param {string} xml @param {string} name */
function ownProperties(xml, name) {
  return withoutChanges(xml).match(new RegExp(`^<w:${name}\\b[^>]*>\\s*<w:${name}Pr\\b[^>]*(?<!\\/)>[\\s\\S]*?<\\/w:${name}Pr>`))?.[0] || '';
}

// 表の中で、白い文字の背景が白でないかもしれないか(白い文字を読むほうに倒す)。表のスタイル(網掛けを引かない)・表全体・
// 行の例外・セルの網掛けと、セルの中の入れ子の表のスタイル・網掛けを見る。どれかが当たれば背景が分からないとする。
// 表全体・行の例外の分は、表・行ごとに1回だけ求める(セルごとに表全体を読み直すと、セルの数の2乗の時間になる)
/** @param {string} tableXml */
function tableBackground(tableXml) {
  const table = ownProperties(tableXml, 'tbl');
  return /<w:tblStyle\b/.test(table) || shadingPaints(table.match(/<w:shd\b[^>]*>/)?.[0]);
}

/** @param {string} rowXml */
function rowBackground(rowXml) {
  const exception = withoutChanges(rowXml).match(/^<w:tr\b[^>]*>\s*<w:tblPrEx\b[^>]*(?<!\/)>[\s\S]*?<\/w:tblPrEx>/)?.[0] || '';
  return shadingPaints(exception.match(/<w:shd\b[^>]*>/)?.[0]);
}

// セルの網掛けと、セルの中の入れ子の表のスタイル・網掛け
/** @param {string} cellXml */
function cellBackground(cellXml) {
  if (shadingPaints(ownProperties(cellXml, 'tc').match(/<w:shd\b[^>]*>/)?.[0])) return true;
  const nested = String(cellXml).replace(/^<w:tc\b[^>]*>/, '');
  if (!/<w:tbl\b/.test(nested)) return false;
  const nestedProperties = withoutChanges(nested).match(/<w:(?:tblPr|tblPrEx|tcPr)\b[^>]*(?<!\/)>[\s\S]*?<\/w:(?:tblPr|tblPrEx|tcPr)>/g) || [];
  return nestedProperties.some((properties) => /<w:tblStyle\b/.test(properties) || (properties.match(/<w:shd\b[^>]*>/g) || []).some(shadingPaints));
}

// ページの色(w:background)が白以外か。Word の画面では白い文字が見えるので読むほうに倒す
/** @param {string} documentXml */
function pageColored(documentXml) {
  const tag = String(documentXml).match(/<w:background\b[^>]*>/)?.[0];
  if (!tag) return false;
  const color = attributeValue(tag, 'color');
  return Boolean(attributeValue(tag, 'themeColor') || (color && !/^(auto|ffffff)$/i.test(color)));
}

// テキストボックス・図形のいちばん外側の範囲([始まり, 終わり] の並び)。図形の中に図形が入れ子になるので、開きと閉じを数える。
// run の正規表現は外側の run を中の最初の run の終わりで切るので、範囲と重なる run をすべて図形の中とする
/** @param {string} xml */
function drawingRanges(xml) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  let depth = 0;
  let start = 0;
  for (const tag of xml.matchAll(/<(\/?)(?:w:drawing|w:pict|mc:AlternateContent|w:txbxContent)\b[^>]*?(\/?)>/g)) {
    if (tag[2]) continue; // 自己終了は範囲を持たない
    const index = /** @type {number} */ (tag.index);
    if (!tag[1]) {
      if (depth === 0) start = index;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) ranges.push([start, index + tag[0].length]);
    }
  }
  if (depth > 0) ranges.push([start, xml.length]);
  return ranges;
}

// 互換の分岐(mc:Choice)の Requires に書く接頭辞のうち、Word が扱えるもの(Word が文書に書く名前)。
// Word は扱える最初の Choice を表示し、どれも扱えなければ Fallback を表示する
// ただし記号の挿入(w16se:symEx)は、Choice に字を書かず、同じ字を Fallback の w:t に書くので、Fallback を読む
const SUPPORTED_REQUIRES = /^(?!w16se$)(?:wp[sgci]|wp1[4-9]|w1[4-9]|w1[4-9][a-z]+|a1[4-9]|c1[4-9]|cx\d*|aink|am3d|v|o|wne|m)$/;

// Word の画面(変更履歴を反映した表示)に出ない所の範囲: 互換の分岐のうち表示しないもの(扱える最初の mc:Choice が
// あれば、ほかの Choice と mc:Fallback。なければ Choice のすべて)、変更履歴の削除(w:del)と移動元(w:moveFrom)。
// 中の run は見えない run として扱う(読むと、テキストボックスの文を2回読む・消した文を読む・見えない文に書いた指示を
// AI に送ることになるため)。範囲は前から順に並び、重ならない
/** @param {string} xml */
function unshownRanges(xml) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  /** @type {Array<{kind: string, hidden: boolean, chosen?: boolean}>} */
  const stack = [];
  let hiddenDepth = 0;
  let start = 0;
  const open = (entry, index) => {
    stack.push(entry);
    if (entry.hidden) {
      if (hiddenDepth === 0) start = index;
      hiddenDepth += 1;
    }
  };
  const pattern = /<(\/?)(?:[A-Za-z0-9_.-]+:(AlternateContent|Choice|Fallback)|(w:del|w:moveFrom))(?=[\s/>])([^>]*?)(\/?)>/g;
  for (const tag of xml.matchAll(pattern)) {
    const [whole, closing, compatibility, change, attributes, selfClosing] = tag;
    if (selfClosing) continue; // 自己終了は範囲を持たない(段落記号の削除の印など)
    const index = /** @type {number} */ (tag.index);
    const kind = compatibility || change;
    if (closing) {
      // 閉じのタグは、同じ種類の開きの所まで戻る(形は読む前に lib/docx/xml-check.js で確かめてある)
      while (stack.length) {
        const entry = /** @type {{kind: string, hidden: boolean}} */ (stack.pop());
        if (entry.hidden) {
          hiddenDepth -= 1;
          if (hiddenDepth === 0) ranges.push([start, index + whole.length]);
        }
        if (entry.kind === kind) break;
      }
      continue;
    }
    if (kind === 'AlternateContent') { open({ kind, hidden: false, chosen: false }, index); continue; }
    if (kind === 'Choice' || kind === 'Fallback') {
      const parent = stack.at(-1)?.kind === 'AlternateContent' ? stack.at(-1) : null;
      let shown = !parent?.chosen;
      if (kind === 'Choice') {
        // 属性は名前の全体で、文字参照を戻して読む(接頭辞の付いた別の属性 x:Requires を読まない)。
        // xml-elements は docx.js を読み込むので、ここで読み込む(読み込みの輪を避ける)
        let requiresValue = '';
        try { requiresValue = require('./xml-elements').parseAttributes(attributes).get('Requires') || ''; } catch { requiresValue = ''; }
        const requires = requiresValue.trim().split(/\s+/).filter(Boolean);
        shown = shown && requires.length > 0 && requires.every((prefix) => SUPPORTED_REQUIRES.test(prefix));
      }
      if (shown && parent) parent.chosen = true;
      open({ kind, hidden: !shown }, index);
      continue;
    }
    open({ kind, hidden: true }, index);
  }
  if (hiddenDepth > 0) ranges.push([start, xml.length]);
  return ranges;
}

// 段落の XML の start〜end(run の範囲)から、Word の画面に出ない所(unshownRanges)を除いた XML。
// テキストボックスを含む run は、正規表現で読むと中の代わりの分岐の途中まで1つの run になるので、その部分の文を読ませない。
// run ごとに呼ぶので、重なる最初の範囲を二分探索で探す(毎回すべての範囲をたどると、範囲と run の数の積の時間になる)
/** @param {string} xml @param {number} start @param {number} end @param {Array<[number, number]>} ranges */
function clipUnshown(xml, start, end, ranges) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ranges[middle][1] <= start) low = middle + 1;
    else high = middle;
  }
  let result = '';
  let cursor = start;
  for (let index = low; index < ranges.length && ranges[index][0] < end; index += 1) {
    const [from, to] = ranges[index];
    if (from > cursor) result += xml.slice(cursor, from);
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) result += xml.slice(cursor, end);
  return result;
}

// 文字の書式だけで隠し文字の run か(スタイルを引けないとき)
function isHiddenRun(runXml) {
  return VANISH.test(runPropertiesOf(runXml));
}

// 段落記号を隠した段落か(段落記号の書式 w:pPr/w:rPr だけを見る。スタイルを引けないとき)
function isParagraphMarkHidden(paragraphXml) {
  return VANISH.test(paragraphPropertiesOf(paragraphXml).match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || '');
}

/**
 * スタイル(styles.xml)を引いて、見えない run・段落記号を見分ける
 * @param {string} [stylesXml]
 */
function createVisibility(stylesXml = '') {
  /** @type {Map<string, {basedOn: string|null, vanish?: boolean, size?: number, color?: string, background: boolean}>} */
  const styles = new Map();
  let defaultParagraphStyle = null;
  // 自己終了の <w:style …/> は中身がない(次のスタイルの中身を取り込まない)
  for (const match of String(stylesXml).matchAll(/<w:style\b([^>]*?)\/>|<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const attributes = match[1] ?? match[2];
    const id = attributeValue(attributes, 'styleId');
    if (!id) continue;
    const body = withoutChanges(match[3] || '').replace(/<w:tblStylePr\b[^>]*(?<!\/)>[\s\S]*?<\/w:tblStylePr>/g, '');
    const runProperties = body.match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || '';
    const paragraphProperties = (body.match(/<w:pPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:pPr>/)?.[0] || '').replace(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/, '');
    styles.set(id, {
      basedOn: attributeValue(body.match(/<w:basedOn\b[^>]*>/)?.[0], 'val') || null,
      vanish: vanishState(runProperties),
      size: sizeOf(runProperties),
      color: colorOf(runProperties),
      background: hasBackground(runProperties) || hasBackground(paragraphProperties),
    });
    if (attributeValue(attributes, 'type') === 'paragraph' && /^(1|true|on)$/.test(attributeValue(attributes, 'default') || '')) defaultParagraphStyle = id;
  }
  const defaultsXml = String(stylesXml).match(/<w:rPrDefault\b[^>]*(?<!\/)>([\s\S]*?)<\/w:rPrDefault>/)?.[1] || '';
  const paragraphDefaultsXml = String(stylesXml).match(/<w:pPrDefault\b[^>]*(?<!\/)>([\s\S]*?)<\/w:pPrDefault>/)?.[1] || '';
  const defaults = {
    vanish: vanishState(defaultsXml), size: sizeOf(defaultsXml), color: colorOf(defaultsXml),
    background: hasBackground(defaultsXml) || hasBackground(paragraphDefaultsXml.replace(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/, '')),
  };

  // 隠し文字は切り替えの書式で、スタイルの中の隠す指定は、文書の既定から続くその時点までの状態を切り替える
  // (basedOn の連なり・段落のスタイル・文字のスタイルで2回隠すと見える)。外す指定(val=0)は状態を変えない。
  // 連なりの中で隠す指定が奇数回なら true(循環した連なりは一度ずつだけ数える)
  /** @param {string|null|undefined} styleId */
  const toggleFromChain = (styleId) => {
    const seen = new Set();
    let current = styleId;
    let hidden = false;
    while (current && !seen.has(current)) {
      seen.add(current);
      const style = styles.get(current);
      if (!style) break;
      if (style.vanish) hidden = !hidden;
      current = style.basedOn;
    }
    return hidden;
  };
  /** @param {string|null|undefined} paragraphStyle @param {string|null|undefined} characterStyle */
  const vanishFromStyles = (paragraphStyle, characterStyle) => Boolean(defaults.vanish) !== toggleFromChain(paragraphStyle) !== toggleFromChain(characterStyle);

  // basedOn をたどって、いちばん近くで書いた値(循環と深すぎる連なりは打ち切る)
  /** @param {string|null|undefined} styleId @param {'vanish'|'size'|'color'|'background'} key */
  const fromChain = (styleId, key) => {
    let current = styleId;
    for (let depth = 0; current && depth < 32; depth += 1) {
      const style = styles.get(current);
      if (!style) return undefined;
      if (key === 'background' ? style.background : style[key] !== undefined) return style[key];
      current = style.basedOn;
    }
    return undefined;
  };

  /**
   * @param {string} runXml
   * @param {{paragraphStyle?: string|null, paragraphBackground?: boolean, backgroundUnknown?: boolean}} [context]
   */
  function isInvisibleRun(runXml, context = {}) {
    const properties = runPropertiesOf(runXml);
    const characterStyle = attributeValue(properties.match(/<w:rStyle\b[^>]*>/)?.[0], 'val') || null;
    const paragraphStyle = context.paragraphStyle || defaultParagraphStyle;
    // 隠し文字は切り替えの書式で、段落のスタイルと文字のスタイルの両方が隠すと見える(Word の決まり)。文字そのものの指定は言い切り
    let vanish = vanishState(properties);
    if (vanish === undefined) vanish = vanishFromStyles(paragraphStyle, characterStyle);
    if (vanish) return true;
    const size = /** @type {number|undefined} */ (sizeOf(properties) ?? fromChain(characterStyle, 'size') ?? fromChain(paragraphStyle, 'size') ?? defaults.size);
    if (size !== undefined && size <= MAX_INVISIBLE_SIZE) return true;
    const color = /** @type {string|undefined} */ (colorOf(properties) ?? fromChain(characterStyle, 'color') ?? fromChain(paragraphStyle, 'color') ?? defaults.color);
    if (!color || !/^ffffff$/i.test(color)) return false;
    const background = hasBackground(properties) || Boolean(fromChain(characterStyle, 'background')) || Boolean(fromChain(paragraphStyle, 'background'))
      || defaults.background || Boolean(context.paragraphBackground) || Boolean(context.backgroundUnknown);
    return !background;
  }

  // 段落記号を隠した段落か(段落記号の書式、なければ段落記号の文字のスタイル・段落のスタイル・文書の既定から引く)
  /** @param {string} paragraphXml @param {string|null} [paragraphStyle] */
  function isParagraphMarkInvisible(paragraphXml, paragraphStyle) {
    const markProperties = paragraphPropertiesOf(paragraphXml).match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || '';
    const direct = vanishState(markProperties);
    if (direct !== undefined) return direct;
    const markStyle = attributeValue(markProperties.match(/<w:rStyle\b[^>]*>/)?.[0], 'val') || null;
    return vanishFromStyles(paragraphStyle || defaultParagraphStyle, markStyle);
  }

  /**
   * 段落の中の見えない run の番号(段落の XML の run を前から数えた番号)
   * @param {string} paragraphXml
   * @param {{paragraphStyle?: string|null, backgroundUnknown?: boolean}} [context]
   */
  function invisibleRunIndexes(paragraphXml, context = {}) {
    const paragraphBackground = hasBackground(paragraphPropertiesOf(paragraphXml).replace(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/, ''));
    const indexes = [];
    let index = 0;
    const drawings = drawingRanges(String(paragraphXml));
    const unshown = unshownRanges(String(paragraphXml));
    let unshownAt = 0;
    for (const match of String(paragraphXml).matchAll(RUN_PATTERN)) {
      // テキストボックス・図形の中と、それを含む run は、中の段落の書式と図形の塗りを引かないので、文字そのものの隠し文字だけを見る
      const start = /** @type {number} */ (match.index);
      const end = start + match[0].length;
      // run も範囲も前から並ぶので、範囲は前から1回だけたどる
      while (unshownAt < unshown.length && unshown[unshownAt][1] <= start) unshownAt += 1;
      const inUnshown = unshownAt < unshown.length && unshown[unshownAt][0] <= start;
      const drawing = drawings.some(([from, to]) => start < to && end > from);
      if (inUnshown || (drawing ? isHiddenRun(match[0]) : isInvisibleRun(match[0], { ...context, paragraphBackground }))) indexes.push(index);
      index += 1;
    }
    return indexes;
  }

  return { isInvisibleRun, isParagraphMarkInvisible, invisibleRunIndexes };
}

// 見えない run を除いた XML。indexes(invisibleRunIndexes の番号)がなければ、文字の書式の隠し文字だけを除く。
// keep(g 付きの正規表現)に当たる要素(ページの境目の印など、run の中にあっても文でないもの)は残す
/** @param {string} xml @param {RegExp|null} [keep] @param {number[]|null} [indexes] */
function stripHiddenRuns(xml, keep = null, indexes = null) {
  const hidden = indexes ? new Set(indexes) : null;
  let index = -1;
  return String(xml).replace(RUN_PATTERN, (run) => {
    index += 1;
    if (!(hidden ? hidden.has(index) : isHiddenRun(run))) return run;
    return keep ? (run.match(keep) || []).join('') : '';
  });
}

// 見えない run を、中身のない隠し文字の run に置き換えた XML(run があったことは残し、中の字・記号は読ませない)
/** @param {string} xml @param {number[]|null} [indexes] */
function markHiddenRuns(xml, indexes = null) {
  const hidden = indexes ? new Set(indexes) : null;
  let index = -1;
  return String(xml).replace(RUN_PATTERN, (run) => {
    index += 1;
    return (hidden ? hidden.has(index) : isHiddenRun(run)) ? '<w:r><w:rPr><w:vanish/></w:rPr></w:r>' : run;
  });
}

module.exports = { cellBackground, clipUnshown, createVisibility, hasVanish, isHiddenRun, isParagraphMarkHidden, markHiddenRuns, pageColored, paragraphStyleOf, rowBackground, stripHiddenRuns, tableBackground, unshownRanges };
