'use strict';

const { stripHiddenRuns } = require('./hidden');

// docx はページ情報を本来持たない(Word が表示時に算出する)。概算ページ(画面の「p.N付近」)を次のように数える。
// 段落の高さ(行数 × 行の高さ + 段落の前後の間隔)を、ページ設定・行の高さの格子(docGrid)・セルの幅・文字の大きさから見積もり、
// 文書の上から積み上げた高さの上で改ページの位置を決める。改ページの位置は次の順に決める。
// - 明示の改ページ(w:br type="page")・段落前で改ページ・セクション区切りは、その位置で必ず改ページする
//   (段落前で改ページは、ページの頭でなければ)
// - Word が最後に描画したときのページ区切りの印 <w:lastRenderedPageBreak/> は、その位置を改ページとする。
//   ただし、Word が同じ改ページに印を2つ付ける次の場合は数えない
//   ・前の改ページから文字が出ていない印(改ページの直後・同じ改ページの2つ目の印)
//   ・表の行がページをまたいだあとの、次の行(または表の後ろの段落)の頭の印
//   ・行がページをまたいだとき、続く別の列にも付く印
// - 印のない所でも、前の改ページから1ページの高さを超えたら改ページとみなす。Word は次の所で印を書かないため。
//   ・行ごと次のページへ移った行で、最初の列が縦の結合の続き(文字のないセル)のとき
//   ・保存の前に印を描き直していない所
//   見積もりの改ページの後ろ半ページ以内に印があれば、同じ改ページとして印の位置に合わせる
// 縦に結合したセルは、結合した行のどこでページをまたいでも、印が結合の始まりのセルの文に付く。
// 高さの上で数えるので、ほかの列の段落も印の高さで振り分けられる。
// 表の中の明示の改ページ・段落前で改ページ・セクション区切りは Word が使わないので数えない。
// 段落のページは、段落の最初の文字があるページとする。文字のない段落は、段落の始まりのページとする。

const DEFAULT_SIZE = 21; // 文字の大きさの既定(半ポイント。10.5pt)
const LINE_FACTOR = 1.3; // 文字の大きさに対する行の高さ(格子のないとき・格子に収まるかの判定)
const MAX_TWIPS = 31680; // Word が書ける間隔・行の高さの上限(1584pt)
const MIN_LINE = 20; // 行の高さの下限(1pt。0 の指定で高さが無くならないように)

/**
 * @typedef {{height: number, width: number, linePitch: number|null, charPitch: number|null}} Section
 * @typedef {{type: 'marker'|'pageBreak', line: number, atStart: boolean}} Token line は段落の文字の始まりから数えた行(印はその行の頭、改ページはそこまでの行数)
 * @typedef {{paragraph: any, top: number, height: number, textStart: number, lineHeight: number, perLine: number,
 *   firstText: number|null, textEnd: number, tokens: Token[], hasText: boolean, columnKey: string|null,
 *   row: {top: number, bottom: number, cantSplit: boolean}|null, merged: boolean, headTokens: number, cellHeadTokens: number}} Item
 * @typedef {{kind: 'body', items: Item[], top: number, bottom: number, pageBreakBefore: boolean, sectionBreak: boolean}
 *   | {kind: 'group', key: string, items: Item[], top: number, bottom: number}} Block
 * @typedef {{y: number, kind: 'start'|'marker'|'forced'|'inferred', rowBottom: number|null, groupKey: string|null,
 *   columnKey: string|null, columns: Map<string, number>, row: {top: number, bottom: number, cantSplit: boolean}|null,
 *   source: Item|null}} Boundary
 */

// pageCount: Word が保存のときに書いた総ページ数(docProps/app.xml の Pages)。分からなければ null。
// 数えたページがこれより少なければ、印のない改ページを見積もりの高さで取りこぼしているので、
// 改ページとみなす高さを1割まで少しずつ下げて、総ページ数に届く所で止める(高さの見積もりは実際より少し低めに出るため)
/** @param {any[]} paragraphs @param {any[]} tables @param {string} documentXml @param {number|null} [pageCount] */
function assignPages(paragraphs, tables, documentXml, pageCount = null) {
  const rendered = /<w:lastRenderedPageBreak/.test(documentXml);
  const { sections, sectionOf } = sectionSettings(paragraphs, documentXml);
  const blocks = buildBlocks(paragraphs, tables, sections, sectionOf);
  let boundaries = paginate(blocks, sections, sectionOf, rendered, 1);
  if (typeof pageCount === 'number' && Number.isInteger(pageCount) && pageCount > boundaries.length + 1) {
    for (let fill = 0.99; fill >= 0.895; fill -= 0.01) {
      const trial = paginate(blocks, sections, sectionOf, rendered, fill);
      if (trial.length + 1 > pageCount) break;
      boundaries = trial;
      if (trial.length + 1 === pageCount) break;
    }
  }
  const byId = new Map();
  for (const block of blocks) {
    for (const item of block.items) {
      const at = item.firstText ?? item.top;
      let page = 1;
      for (const boundary of boundaries) {
        // 文字のない段落は始まりのページ(自分の明示の改ページの後ろには数えない)
        if (item.firstText === null && boundary.source === item) continue;
        let y = boundary.y;
        if (item.columnKey !== null && boundary.columns.has(item.columnKey)) {
          y = /** @type {number} */ (boundary.columns.get(item.columnKey));
        } else if (boundary.row !== null && item.row === boundary.row && item.columnKey !== boundary.columnKey) {
          // 行がページをまたいだ印のない列は、行の始まりのページのまま(列ごとに自分の印で進む)
          continue;
        }
        if (y <= at) page += 1;
      }
      item.paragraph.page = page;
      byId.set(item.paragraph.id, page);
    }
  }
  return { byId, count: boundaries.length + 1, rendered };
}

// ---- 改ページの位置を決める ----

/** @param {Block[]} blocks @param {Section[]} sections @param {Map<any, number>} sectionOf @param {boolean} rendered @param {number} fill */
function paginate(blocks, sections, sectionOf, rendered, fill) {
  /** @type {Boundary[]} */
  const boundaries = [];
  /** @type {Boundary} */
  let last = { y: 0, kind: 'start', rowBottom: null, groupKey: null, columnKey: null, columns: new Map(), row: null, source: null };
  // 壊れた文書で境目が限りなく増えないよう、段落の数に比べて十分大きい所で見積もりの改ページを止める
  const limit = blocks.reduce((sum, block) => sum + block.items.length, 0) * 4 + 100;
  /** @type {{start: number, end: number}[]} */
  const texts = [];
  const anyText = (from, to) => {
    if (to <= from) return false;
    for (let index = texts.length - 1; index >= 0; index -= 1) {
      if (texts[index].start < to && texts[index].end > from) return true;
    }
    return false;
  };
  /** @param {Partial<Boundary> & {y: number, kind: Boundary['kind']}} values */
  const add = (values) => {
    last = { rowBottom: null, groupKey: null, columnKey: null, columns: new Map(), row: null, source: null, ...values };
    boundaries.push(last);
  };

  for (const block of blocks) {
    const height = sections[sectionOf.get(block.items[0]?.paragraph) ?? 0]?.height || sections[0].height;
    for (const item of block.items) if (item.firstText !== null) texts.push({ start: item.firstText, end: item.textEnd });
    /** @type {{y: number, order: number, run: () => void}[]} */
    const events = [];
    let order = 0;
    if (block.kind === 'body' && block.pageBreakBefore) {
      const item = block.items[0];
      events.push({ y: item.top, order: order++, run: () => { if (anyText(last.y, item.top)) add({ y: item.top, kind: 'forced' }); } });
    }
    for (const item of block.items) {
      item.tokens.forEach((token, index) => {
        // 頭(段落・表の行で、まだ文字が出ていない所)の印・改ページ。表の行の頭の印は、行ごと次のページへ移ったので行の上端に置く
        const head = index < item.headTokens;
        const y = tokenY(item, token, head);
        if (token.type === 'pageBreak') {
          if (block.kind === 'body') events.push({ y, order: order++, run: () => add({ y, kind: 'forced', source: item }) });
          return;
        }
        if (!rendered) return;
        if (head && item.row) {
          events.push({ y: item.row.top, order: order++, run: () => marker(item, /** @type {{top: number}} */ (item.row).top, true, block, null) });
        } else if (item.row && index < item.cellHeadTokens) {
          // セルの頭の印(ほかの列には文字がある): この列だけが次のページから始まる。どこでページが終わるかは印から
          // 分からないので行の下端で数え、この列の改ページの位置はセルの頭とする
          const rowBottom = item.row.bottom;
          events.push({ y: rowBottom, order: order++, run: () => marker(item, rowBottom, false, block, y) });
        } else {
          events.push({ y, order: order++, run: () => marker(item, y, head, block, null) });
        }
      });
      events.push({ y: item.top + item.height, order: order++, run: () => extent(item, height * fill) });
    }
    if (block.kind === 'body' && block.sectionBreak) {
      events.push({ y: block.bottom, order: order++, run: () => add({ y: block.bottom, kind: 'forced' }) });
    }
    events.sort((a, b) => a.y - b.y || a.order - b.order);
    for (const event of events) event.run();
  }
  return boundaries;

  // 印: 同じ改ページの2つ目の印は数えず、見積もりの改ページは印の位置に合わせる
  /** @param {Item} item @param {number} y @param {boolean} head @param {Block} block @param {number|null} columnY この列の改ページの位置(y と違うとき) */
  function marker(item, y, head, block, columnY) {
    const rowBottom = item.row && !head ? (item.merged && block.kind === 'group' ? block.bottom : item.row.bottom) : null;
    const groupKey = block.kind === 'group' ? block.key : null;
    // 結合していないセルの途中の印は、その行の中ではほかの列を動かさない
    const row = item.row && !head && !item.merged ? item.row : null;
    const height = sections[sectionOf.get(item.paragraph) ?? 0]?.height || sections[0].height;
    if (last.kind === 'inferred' && y - last.y < height / 2) {
      last.y = Math.max(last.y, y);
      last.kind = 'marker';
      last.rowBottom = rowBottom;
      last.groupKey = groupKey;
      last.columnKey = item.columnKey;
      last.row = row;
      if (columnY !== null && item.columnKey !== null) last.columns.set(item.columnKey, columnY);
      return;
    }
    // 同じまとまりの別の列に付いた同じ改ページの印は、その列の改ページの位置として覚える
    const sameBreak = () => {
      if (groupKey !== null && last.groupKey === groupKey && item.columnKey !== null && last.columnKey !== item.columnKey && !last.columns.has(item.columnKey)) {
        last.columns.set(item.columnKey, columnY ?? y);
      }
    };
    if (!anyText(last.y, y)) { sameBreak(); return; }
    // セルの頭の印で、前の境目がこの行の中にあるとき: 行がまたいだのと同じ改ページで、この列だけがそこから始まる
    if (columnY !== null && item.row && item.columnKey !== null && last.columnKey !== item.columnKey && last.y > item.row.top && last.y <= item.row.bottom) {
      if (!last.columns.has(item.columnKey)) last.columns.set(item.columnKey, columnY);
      return;
    }
    // 行がまたいだあとの次の行(表の後ろの段落)の頭の印。まとまりの途中の行の頭の印はここに当たらない
    if (head && last.rowBottom !== null && y >= last.rowBottom && !anyText(last.rowBottom, y)) return;
    if (groupKey !== null && last.groupKey === groupKey && last.columnKey !== item.columnKey && y - last.y < height / 2) { sameBreak(); return; }
    add({ y, kind: 'marker', rowBottom, groupKey, columnKey: item.columnKey, row });
    if (columnY !== null && item.columnKey !== null) last.columns.set(item.columnKey, columnY);
  }

  // 段落の下端が前の改ページから1ページの高さを超えたら、収まらない所で改ページとみなす
  /** @param {Item} item @param {number} height */
  function extent(item, height) {
    // 分割を許さない行は、指定の高さやセルの余白を含めた行全体が収まるかで見る
    const whole = item.row && item.row.cantSplit && !item.merged;
    const bottom = Math.max(item.top + item.height, whole ? /** @type {{bottom: number}} */ (item.row).bottom : 0);
    while (bottom > last.y + height && boundaries.length < limit) {
      const limit = last.y + height;
      let y;
      if (item.row && item.row.cantSplit && !item.merged && item.row.top > last.y) {
        y = item.row.top;
      } else if (limit <= item.top) {
        y = item.top;
      } else {
        const lines = Math.floor((limit - item.textStart) / item.lineHeight);
        y = lines <= 0 ? item.top : item.textStart + lines * item.lineHeight;
      }
      if (y <= last.y) y = limit;
      add({ y, kind: 'inferred', rowBottom: item.row && y > item.row.top ? item.row.bottom : null, groupKey: null, columnKey: item.columnKey });
    }
  }
}

// 段落の中の印・改ページの高さ。文字の前なら段落の上端。印は行の頭なので、途中なら少なくとも2行目の上端。
// 明示の改ページは文字の後ろにあり、その行の文字は前のページに残るので、その行の下端
/** @param {Item} item @param {Token} token @param {boolean} head */
function tokenY(item, token, head) {
  if (head || token.atStart) return item.top;
  if (token.type === 'pageBreak') return token.line === 0 ? item.top : item.textStart + token.line * item.lineHeight;
  return item.textStart + Math.max(1, token.line) * item.lineHeight;
}

// ---- 段落と表を高さの上に並べる ----

/** @returns {Block[]} */
function buildBlocks(paragraphs, tables, sections, sectionOf) {
  const cellGroups = new Map();
  for (const table of tables) for (const group of tableGroups(table)) for (const cellId of group.cellIds) cellGroups.set(cellId, group);
  /** @type {Block[]} */
  const blocks = [];
  let y = 0;
  const seen = new Set();
  for (const paragraph of paragraphs) {
    const section = sections[sectionOf.get(paragraph) ?? 0] || sections[0];
    if (!paragraph.parentCellId) {
      const item = makeItem(paragraph, y, section.width, section, null, null, false);
      const properties = paragraphProperties(paragraph.xml);
      blocks.push({
        kind: 'body', items: [item], top: y, bottom: y + item.height,
        pageBreakBefore: /<w:pageBreakBefore\b(?![^>]*w:val="(?:0|false|off)")/.test(properties),
        sectionBreak: paragraph.sectionBreak === true,
      });
      y += item.height;
      continue;
    }
    const group = cellGroups.get(paragraph.parentCellId);
    if (!group || seen.has(group)) continue;
    seen.add(group);
    const block = layoutGroup(group, y, section);
    blocks.push(block);
    y = block.bottom;
  }
  return blocks;
}

// 表を、縦の結合でつながった行のまとまりに分ける
function tableGroups(table) {
  const xml = String(table.xml);
  const tableProperties = xml.match(/^<w:tbl\b[^>]*>\s*(<w:tblPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:tblPr>)/)?.[1] || '';
  const gridColumns = [...(xml.match(/<w:tblGrid\b[^>]*(?<!\/)>[\s\S]*?<\/w:tblGrid>/)?.[0] || '').matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/g)].map((match) => Number(match[1]));
  const margins = cellMargins(tableProperties, { left: 108, right: 108, top: 0, bottom: 0 });
  /** @type {{key: string, rows: any[], cellIds: string[]}[]} */
  const groups = [];
  /** @type {{key: string, rows: any[], cellIds: string[]}|null} */
  let current = null;
  table.rows.forEach((row, rowIndex) => {
    const rowProperties = String(row.xml || '').match(/^<w:tr\b[^>]*>\s*(?:<w:tblPrEx\b[^>]*(?<!\/)>[\s\S]*?<\/w:tblPrEx>\s*)?(<w:trPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:trPr>)/)?.[1] || '';
    let column = Number(rowProperties.match(/<w:gridBefore\b[^>]*w:val="(\d+)"/)?.[1] || 0);
    const cells = row.cells.map((cell) => {
      const properties = String(cell.xml).match(/^<w:tc\b[^>]*>\s*(<w:tcPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:tcPr>)/)?.[1] || '';
      const vMerge = properties.match(/<w:vMerge\b([^>]*)\/?>/);
      const merge = vMerge ? (/w:val="restart"/.test(vMerge[1]) ? 'restart' : 'continue') : null;
      const span = Math.max(1, Number(properties.match(/<w:gridSpan\b[^>]*w:val="(\d+)"/)?.[1] || 1));
      const gridWidth = gridColumns.slice(column, column + span).reduce((sum, width) => sum + width, 0);
      const width = gridWidth || Number(properties.match(/<w:tcW\b[^>]*w:w="(\d+)"[^>]*w:type="dxa"/)?.[1] || 0) || 4000;
      const own = cellMargins(properties, margins);
      const place = { cell, column, merge, width: Math.max(400, width - own.left - own.right), padding: own.top + own.bottom };
      column += span;
      return place;
    });
    const height = rowProperties.match(/<w:trHeight\b[^>]*>/)?.[0] || '';
    const rowInfo = {
      index: rowIndex, cells,
      cantSplit: /<w:cantSplit\b(?![^>]*w:val="(?:0|false|off)")/.test(rowProperties),
      minHeight: Math.min(MAX_TWIPS, Number(height.match(/w:val="(\d+)"/)?.[1] || 0)),
      exact: /w:hRule="exact"/.test(height),
    };
    if (!current || rowIndex === 0 || !cells.some((cell) => cell.merge === 'continue')) {
      current = { key: `${table.index}:${rowIndex}`, rows: [], cellIds: [] };
      groups.push(current);
    }
    const group = /** @type {{key: string, rows: any[], cellIds: string[]}} */ (current);
    group.rows.push(rowInfo);
    for (const cell of cells) group.cellIds.push(cell.cell.id);
  });
  return groups;
}

/** @returns {Block} */
function layoutGroup(group, top, section) {
  /** @type {Item[]} */
  const items = [];
  let rowTop = top;
  let bottom = top;
  for (const row of group.rows) {
    const rowItems = [];
    let content = 0;
    let textInRow = false;
    for (const place of row.cells) {
      let y = 0;
      const columnKey = `${group.key}:${place.column}`;
      let textInCell = false;
      place.paragraphs = [];
      for (const paragraph of place.cell.paragraphs) {
        const item = makeItem(paragraph, 0, place.width, section, columnKey, null, place.merge === 'restart');
        // 行の頭の印: 行のそれまでのセル・この段落の前に文字がない
        item.cellHeadTokens = textInCell ? 0 : item.headTokens;
        item.headTokens = textInRow ? 0 : item.headTokens;
        if (item.hasText) { textInRow = true; textInCell = true; }
        shiftItem(item, y);
        y += item.height;
        place.paragraphs.push(item);
      }
      const cellHeight = y + place.padding;
      if (place.merge !== 'restart') content = Math.max(content, cellHeight);
      place.height = cellHeight;
      rowItems.push(place);
    }
    const height = row.exact ? row.minHeight : Math.max(row.minHeight, content);
    const rowBox = { top: rowTop, bottom: rowTop + height, cantSplit: row.cantSplit };
    for (const place of rowItems) {
      for (const item of place.paragraphs) {
        shiftItem(item, rowTop + place.padding / 2);
        item.row = rowBox;
        items.push(item);
      }
      if (place.merge === 'restart') bottom = Math.max(bottom, rowTop + place.height);
    }
    rowTop += height;
    bottom = Math.max(bottom, rowTop);
  }
  // 結合したセルが行より高ければ、まとまりの最後の行が伸びる
  if (group.rows.length) {
    const lastRow = items.filter((item) => item.row && item.row.bottom === rowTop);
    for (const item of lastRow) if (item.row) item.row.bottom = bottom;
  }
  return { kind: 'group', key: group.key, items, top, bottom };
}

/** @param {Item} item @param {number} offset */
function shiftItem(item, offset) {
  item.top += offset;
  item.textStart += offset;
  if (item.firstText !== null) item.firstText += offset;
  item.textEnd += offset;
}

// 段落の高さと、中の印・改ページ・文字の位置
/** @returns {Item} */
function makeItem(paragraph, top, width, section, columnKey, row, merged) {
  const xml = String(paragraph.xml);
  const properties = paragraphProperties(xml);
  const size = Number(xml.match(/<w:sz\b[^>]*w:val="(\d+)"/)?.[1] || DEFAULT_SIZE);
  const advance = section.charPitch ? section.charPitch * (size / DEFAULT_SIZE) : size * 10;
  const indent = properties.match(/<w:ind\b[^>]*>/)?.[0] || '';
  const indentOf = (names, charsName) => {
    const twips = Number(indent.match(new RegExp(`w:(?:${names})="(-?\\d+)"`))?.[1] || 0);
    const chars = Number(indent.match(new RegExp(`w:${charsName}="(-?\\d+)"`))?.[1] || 0);
    return chars ? (chars / 100) * advance : twips;
  };
  const available = Math.max(advance, width - Math.max(0, indentOf('left|start', 'leftChars')) - Math.max(0, indentOf('right|end', 'rightChars')));
  const perLine = Math.max(1, Math.floor(available / advance));
  const scan = scanParagraph(xml, perLine, paragraph.hiddenRunIndexes ?? null);
  // 段落記号も中の文もすべて隠した段落(lib/docx/hidden.js)は、印刷では場所を取らないので高さを数えない
  const lines = paragraph.hidden ? 0 : scan.lines;
  const spacing = properties.match(/<w:spacing\b[^>]*>/)?.[0] || '';
  const attribute = (name) => spacing.match(new RegExp(`w:${name}="(-?\\d+)"`))?.[1];
  // Word が書ける上限(1584pt = 31680 twip)に収め、壊れた文書の巨大な値で境目が限りなく増えないようにする
  const clamp = (value, low = 0) => Math.min(MAX_TWIPS, Math.max(low, Number.isFinite(value) ? value : 0));
  const natural = size * 10 * LINE_FACTOR;
  const snap = section.linePitch && !/<w:snapToGrid\b[^>]*w:val="(?:0|false|off)"/.test(properties);
  const rule = spacing.match(/w:lineRule="(\w+)"/)?.[1] || 'auto';
  const line = clamp(Number(attribute('line') || 240), 1);
  let lineHeight;
  if (rule === 'exact') lineHeight = line;
  else if (rule === 'atLeast') lineHeight = Math.max(line, snap ? /** @type {number} */ (section.linePitch) : natural);
  else lineHeight = (snap ? /** @type {number} */ (section.linePitch) * Math.max(1, Math.ceil(natural / /** @type {number} */ (section.linePitch) - 0.01)) : natural) * (line / 240);
  lineHeight = clamp(lineHeight, MIN_LINE);
  const pitch = section.linePitch || natural;
  const before = clamp(attribute('beforeLines') !== undefined ? (Number(attribute('beforeLines')) / 100) * pitch : Number(attribute('before') || 0));
  const after = clamp(attribute('afterLines') !== undefined ? (Number(attribute('afterLines')) / 100) * pitch : Number(attribute('after') || 0));
  const height = paragraph.hidden ? 0 : before + lines * lineHeight + after;
  const textStart = top + before;
  return {
    paragraph, top, height, textStart, lineHeight, perLine,
    firstText: scan.firstText === null ? null : textStart + scan.firstText * lineHeight,
    textEnd: textStart + lines * lineHeight,
    tokens: scan.tokens, hasText: scan.firstText !== null, columnKey, row, merged,
    headTokens: scan.headTokens, cellHeadTokens: scan.headTokens,
  };
}

// 段落の中を文書の順にたどり、印・明示の改ページの行と段落の行数を、文字の幅(全角1・半角0.5)から数える。
// 改行と明示の改ページは行を終え、後ろの文字は次の行から始まる。
// 互換の書き分けは Word と同じく1つの分岐だけを読み、テキストボックスの中の印・改行は本文に数えない
/** @param {string} xml @param {number} perLine @param {number[]|null} [hiddenRunIndexes] */
function scanParagraph(xml, perLine, hiddenRunIndexes = null) {
  // 見えない run(lib/docx/hidden.js。番号は文書を読んだときのもの)は字も改行も数えない。Word が書いたページの境目の印は残す
  const content = stripHiddenRuns(xml, /<w:lastRenderedPageBreak\b[^>]*>/g, hiddenRunIndexes).replace(/^(<w:p\b[^>]*>)\s*<w:pPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:pPr>/, '$1')
    .replace(/<mc:Fallback\b[^>]*\/>|<mc:Fallback\b[^>]*(?<!\/)>[\s\S]*?<\/mc:Fallback>/g, '')
    .replace(/<w:txbxContent\b[^>]*(?<!\/)>[\s\S]*?<\/w:txbxContent>/g, '<w:drawing/>');
  /** @type {Token[]} */
  const tokens = [];
  // done: 終えた行の数、units: 今の行(改行のあと)の文字の幅
  let done = 0;
  let units = 0;
  /** @type {number|null} */
  let firstText = null;
  let headTokens = 0;
  for (const match of content.matchAll(/<w:lastRenderedPageBreak\b[^>]*>|<w:br\b[^>]*>|<w:cr\b[^>]*>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(?:drawing|pict|object|sym)\b/g)) {
    const token = match[0];
    if (token.startsWith('<w:lastRenderedPageBreak')) {
      tokens.push({ type: 'marker', line: done + Math.floor(units / perLine), atStart: done === 0 && units === 0 });
      if (firstText === null) {
        headTokens = tokens.length;
      } else {
        // 文字のあとの印は行の頭なので、後ろの文字はその行(少なくとも2行目)から始まる
        done = Math.max(1, done + Math.floor(units / perLine));
        units = 0;
      }
    } else if (/\bw:type="page"/.test(token)) {
      tokens.push({ type: 'pageBreak', line: done + Math.ceil(units / perLine), atStart: done === 0 && units === 0 });
      if (firstText === null) headTokens = tokens.length;
      done += Math.ceil(units / perLine);
      units = 0;
    } else if (token.startsWith('<w:cr') || (token.startsWith('<w:br') && !/\bw:type="column"/.test(token))) {
      done += Math.max(1, Math.ceil(units / perLine));
      units = 0;
    } else if (token.startsWith('<w:br')) {
      // 段区切りは本文の行に数えない
    } else if (match[1] === undefined || /[^\s　]/.test(match[1])) {
      if (firstText === null) firstText = done + Math.floor(units / perLine);
      units += match[1] === undefined ? 1 : textUnits(decodeEntities(match[1]));
    } else {
      units += textUnits(decodeEntities(match[1]));
    }
  }
  // 改ページで終わる段落の段落記号は次のページの行に載るが、前の境目の判定は変えないので数えない
  const lines = Math.max(1, done + Math.ceil(units / perLine));
  return { tokens, lines, firstText, headTokens };
}

const ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" });
function decodeEntities(value) {
  const fromCode = (whole, code) => (Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole);
  return String(value)
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ENTITIES[name])
    .replace(/&#[xX]([0-9a-fA-F]{1,6});/g, (whole, hex) => fromCode(whole, parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (whole, decimal) => fromCode(whole, Number(decimal)));
}

// 文字の幅(全角1・半角0.5)
function textUnits(text) {
  let units = 0;
  for (const char of String(text)) units += /[\u0000-ÿ｡-ﾟ]/.test(char) ? 0.5 : 1;
  return units;
}

// セルの余白(w:tblCellMar / w:tcMar。twip)。書かれていない辺は fallback
function cellMargins(properties, fallback) {
  const block = String(properties).match(/<w:(?:tblCellMar|tcMar)\b[^>]*(?<!\/)>[\s\S]*?<\/w:(?:tblCellMar|tcMar)>/)?.[0] || '';
  const side = (names, value) => {
    const found = block.match(new RegExp(`<w:(?:${names})\\b[^>]*w:w="(\\d+)"`))?.[1];
    return found === undefined ? value : Number(found);
  };
  return { left: side('left|start', fallback.left), right: side('right|end', fallback.right), top: side('top', fallback.top), bottom: side('bottom', fallback.bottom) };
}

// ---- セクション ----

// 段落の書式(w:pPr)。変更履歴の前の書式(w:pPrChange)は今の書式ではないので外す
function paragraphProperties(xml) {
  const properties = String(xml).match(/^<w:p\b[^>]*>\s*(<w:pPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:pPr>)/)?.[1] || '';
  return properties.replace(/<w:pPrChange\b[\s\S]*$/, '');
}

// 段落のセクション区切りの設定(w:sectPr。中身のない <w:sectPr/> も含む)。なければ null。
// 変更履歴の前の設定(w:sectPrChange の中の w:sectPr)は今の設定ではないので外してから探す
const SECTION_PROPERTIES = /<w:sectPr\b(?:[^>]*\/>|[\s\S]*?<\/w:sectPr>)/;
const withoutSectionChanges = (xml) => String(xml).replace(/<w:sectPrChange\b(?:[^>]*\/>|[\s\S]*?<\/w:sectPrChange>)/g, '');
function paragraphSection(xml) {
  return withoutSectionChanges(paragraphProperties(xml)).match(SECTION_PROPERTIES)?.[0] ?? null;
}

// 文の中の最後の <w:sectPr から末尾まで(<w:sectPrChange のように名前が続くものは数えない)。
// 正規表現で末尾まで読ませると、段落がとても多い文書では遅く、正規表現の実装によってはスタックが溢れるため、後ろから順に探す
function lastSectionSettings(xml) {
  for (let at = xml.lastIndexOf('<w:sectPr'); at !== -1; at = at > 0 ? xml.lastIndexOf('<w:sectPr', at - 1) : -1) {
    if (!/[A-Za-z0-9_]/.test(xml[at + '<w:sectPr'.length] || '')) return xml.slice(at);
  }
  return undefined;
}

// セクションごとのページの高さ・幅・格子と、段落の属するセクション。
// セクション区切りを持つ段落のあとで、次のセクションが「現在の位置から」でなければ改ページする(paragraph.sectionBreak)
function sectionSettings(paragraphs, documentXml) {
  const body = String(documentXml).match(/<w:body\b[^>]*(?<!\/)>([\s\S]*)<\/w:body>/)?.[1] || '';
  const bodyParagraphs = paragraphs.filter((paragraph) => !paragraph.parentCellId);
  /** @type {string[]} */
  const settings = [];
  for (const paragraph of bodyParagraphs) {
    const sectPr = paragraphSection(paragraph.xml);
    if (sectPr !== null) settings.push(sectPr);
  }
  // 本文の最後のセクションの設定も、変更履歴の前の設定を外してから最後のものを取る
  const lastSection = lastSectionSettings(withoutSectionChanges(body));
  if (lastSection) settings.push(lastSection);
  if (!settings.length) settings.push('');
  const sections = settings.map(sectionGeometry);
  const types = settings.map((sectPr) => sectPr.match(/<w:type\b[^>]*w:val="([^"]+)"/)?.[1] || 'nextPage');
  const sectionOf = new Map();
  let index = 0;
  for (const paragraph of paragraphs) {
    sectionOf.set(paragraph, Math.min(index, sections.length - 1));
    if (!paragraph.parentCellId && paragraphSection(paragraph.xml) !== null) {
      index += 1;
      paragraph.sectionBreak = types[index] !== undefined && types[index] !== 'continuous';
    }
  }
  return { sections, sectionOf };
}

/** @returns {Section} */
function sectionGeometry(sectPr) {
  const own = withoutSectionChanges(sectPr);
  const size = own.match(/<w:pgSz\b[^>]*>/)?.[0] || '';
  const margin = own.match(/<w:pgMar\b[^>]*>/)?.[0] || '';
  const grid = own.match(/<w:docGrid\b[^>]*>/)?.[0] || '';
  const number = (source, name, fallback) => {
    const value = source.match(new RegExp(`w:${name}="(-?\\d+)"`))?.[1];
    return value === undefined ? fallback : Math.abs(Number(value));
  };
  const type = grid.match(/w:type="(\w+)"/)?.[1] || 'default';
  const linePitch = type === 'default' ? null : number(grid, 'linePitch', 360) || null;
  const charSpace = Number(grid.match(/w:charSpace="(-?\d+)"/)?.[1] || 0);
  return {
    height: Math.max(1440, number(size, 'h', 16838) - number(margin, 'top', 1440) - number(margin, 'bottom', 1440)),
    width: Math.max(1440, number(size, 'w', 11906) - number(margin, 'left', 1800) - number(margin, 'right', 1800)),
    linePitch,
    charPitch: type === 'linesAndChars' || type === 'snapToChars' ? DEFAULT_SIZE * 10 + (charSpace * 20) / 4096 : null,
  };
}

module.exports = { assignPages, lastSectionSettings };
