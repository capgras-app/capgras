'use strict';

const { readPackage } = require('./zip');
const { assignPages: paginationAssignPages } = require('./pagination');
const { cellBackground, clipUnshown, createVisibility, hasVanish, pageColored, paragraphStyleOf, rowBackground, tableBackground, unshownRanges } = require('./hidden');

const XML_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" });

// 正規表現で読む部品を、読んでよい形か先に確かめる(lib/docx/xml-check.js)。
// - 確かめる部品: 関係のファイル(.rels)すべて、word の下の XML すべて、本文の関係が指す部品(ヘッダー・フッターは
//   word の外にも置けて、ページ番号の点検が読むため)
// - 接頭辞 w: の字で文・書式を読む部品(本文・スタイル・番号・ヘッダー・フッター)は、w の結び付けも確かめる。
//   設定などは名前空間を見て読む(lib/docx/xml-elements.js)ので、ほかの接頭辞で書いてあってもよい
// - Word が開く本体は _rels/.rels が指す部品。名前の決まった部品と違えば、Word の画面と違う文を読むことになるので断る
/** @param {Map<string, {data: Buffer}>} entries */
function checkReadableParts(entries) {
  const { assertReadableWordXml, relationshipsOf, resolvePartName } = require('./xml-check');
  const { parseAttributes } = require('./xml-elements');
  const text = (name) => entries.get(name)?.data.toString('utf8') || '';
  for (const name of entries.keys()) {
    if (/\.rels$/i.test(name)) assertReadableWordXml(text(name), { checkPrefix: false });
  }
  for (const name of entries.keys()) {
    if (name.toLowerCase() !== '_rels/.rels') continue;
    for (const relationship of relationshipsOf(text(name))) {
      if (!/\/officeDocument$/i.test(relationship.get('Type') || '')) continue;
      const external = relationship.get('TargetMode') === 'External';
      if (external || resolvePartName('', relationship.get('Target') || '') !== 'word/document.xml') throw new Error('DOCX_DOCUMENT_XML_MISSING');
    }
  }
  const prefixed = new Set(['word/document.xml', 'word/styles.xml', 'word/numbering.xml']);
  const targets = new Set();
  // 本文のヘッダー・フッターの参照(w:headerReference・w:footerReference)が指す関係。ページ番号の点検は、関係の種類と
  // 部品の名前によらず、この関係の行き先を読むので、ヘッダー・フッターとして確かめる
  const referenced = new Set();
  // 属性はページ番号の点検と同じ読み方(parseAttributes。文字参照を戻す)で読み、名前が id で終わる属性をすべて拾う
  // (ページ番号の点検が読むのは r:id だけなので、それより広く拾う)
  for (const tag of text('word/document.xml').matchAll(/<w:(?:header|footer)Reference\b([^>]*?)\/?>/g)) {
    let attributes;
    try { attributes = parseAttributes(tag[1]); } catch { continue; } // 形の崩れたタグは、本文を確かめるときに断る
    for (const [name, value] of attributes) if (/(?:^|:)id$/.test(name) && value) referenced.add(value);
  }
  for (const relationship of relationshipsOf(text('word/_rels/document.xml.rels'))) {
    if (relationship.get('TargetMode') === 'External' || !relationship.get('Target')) continue;
    const target = resolvePartName('word/', /** @type {string} */ (relationship.get('Target')));
    targets.add(target);
    if (/\/(?:header|footer)$/i.test(relationship.get('Type') || '') || referenced.has(relationship.get('Id') || '')) prefixed.add(target);
  }
  for (const [name, entry] of entries) {
    const inWord = /^word\//i.test(name);
    if (!prefixed.has(name) && (!/\.xml$/i.test(name) || !(inWord || targets.has(name)))) continue;
    const checkPrefix = prefixed.has(name) || /^word\/(?:document|styles|numbering|header\d*|footer\d*)\.xml$/i.test(name);
    // word の外の、ヘッダー・フッターでない部品(customXml など)は本文として読まないので、タグの対と深さだけを確かめる
    // (Word は customXml に処理命令を書く)
    assertReadableWordXml(entry.data.toString('utf8'), { checkPrefix, allowNotes: !inWord && !prefixed.has(name) });
  }
}

async function readDocx(pathOrBuffer, options = {}) {
  const entries = await readPackage(pathOrBuffer, options.limits);
  const documentEntry = entries.get('word/document.xml');
  if (!documentEntry) throw new Error('DOCX_DOCUMENT_XML_MISSING');
  checkReadableParts(entries);
  const xml = documentEntry.data.toString('utf8');
  const numberingXml = entries.get('word/numbering.xml')?.data.toString('utf8') || '';
  // Word が保存のときに書いた総ページ数(概算ページの手がかり)
  const pages = Number(entries.get('docProps/app.xml')?.data.toString('utf8').match(/<Pages>(\d+)<\/Pages>/)?.[1] || NaN);
  const stylesXml = entries.get('word/styles.xml')?.data.toString('utf8') || '';
  const parsed = parseDocumentXml(xml, numberingXml, { pageCount: Number.isInteger(pages) && pages > 0 ? pages : null, stylesXml });
  return { ...parsed, entries, documentXml: xml };
}

function parseDocumentXml(xml, numberingXml = '', options = {}) {
  const bodyMatch = xml.match(/<w:body\b[^>]*(?<!\/)>([\s\S]*?)<\/w:body>/);
  if (!bodyMatch) throw new Error('DOCX_BODY_MISSING');
  const children = directElements(bodyMatch[1], new Set(['p', 'tbl']));
  const paragraphs = [];
  const tables = [];
  const units = [];
  let paragraphSerial = 0;
  let cellSerial = 0;
  let tableSerial = 0;
  const numbering = createNumberingResolver(numberingXml);
  // 見えない文字(隠し文字・1pt 以下・白い文字)の見分け。スタイルは styles.xml から引く(lib/docx/hidden.js)
  const visibility = createVisibility(options.stylesXml || '');
  const pageBackground = pageColored(xml);

  for (const child of children) {
    if (child.name === 'p') {
      const paragraph = makeParagraph(child.xml, paragraphSerial++, null, numbering.next(child.xml), { visibility, backgroundUnknown: pageBackground });
      paragraphs.push(paragraph);
      units.push(paragraph);
      continue;
    }
    /** @type {{id: string, index: number, rows: any[], xml: string}} */
    const table = { id: `tbl-${pad(tableSerial + 1)}`, index: tableSerial, rows: [], xml: child.xml };
    tableSerial += 1;
    const rows = directElements(innerXml(child.xml, 'tbl'), new Set(['tr']));
    const tableShaded = pageBackground || tableBackground(child.xml);
    rows.forEach((rowElement, rowIndex) => {
      /** @type {{index: number, cells: any[], xml: string}} */
      const row = { index: rowIndex, cells: [], xml: rowElement.xml };
      const cells = directElements(innerXml(rowElement.xml, 'tr'), new Set(['tc']));
      const rowShaded = tableShaded || rowBackground(rowElement.xml);
      cells.forEach((cellElement, cellIndex) => {
        const id = `cell-${pad(++cellSerial)}`;
        const cellParagraphElements = allTopLevelParagraphs(innerXml(cellElement.xml, 'tc'));
        // 表・行・セルの網掛け、表のスタイルがあれば、白い文字を見えるほうに倒す
        const backgroundUnknown = rowShaded || cellBackground(cellElement.xml);
        const cellParagraphs = cellParagraphElements.map((element) => {
          const paragraph = makeParagraph(element.xml, paragraphSerial++, id, numbering.next(element.xml), { visibility, backgroundUnknown });
          paragraphs.push(paragraph);
          return paragraph;
        });
        const text = cellParagraphs.map((paragraph) => paragraph.text).join('\n');
        const textWithHidden = cellParagraphs.some((paragraph) => paragraph.textWithHidden !== null)
          ? cellParagraphs.map((paragraph) => paragraph.textWithHidden ?? paragraph.text).join('\n')
          : null;
        const numberingPrefix = cellParagraphs[0]?.numberingPrefix || '';
        const cell = { id, type: 'cell', tableIndex: table.index, rowIndex, cellIndex, text, textWithHidden, numberingPrefix, paragraphs: cellParagraphs, xml: cellElement.xml };
        row.cells.push(cell);
        units.push(cell);
      });
      table.rows.push(row);
    });
    tables.push(table);
  }

  // 同じ番号の定義を2つ以上の番号の列で使う文書は、Word が列をまたいで数え続けるかを確かめていないので、その番号は AI へ送らない
  // (列ごとに数えた番号が Word と違うと、番号の重なりを誤って指摘させるため。表紙の番号の読み取り numberingPrefix は変えない)
  const listsByDefinition = new Map();
  for (const paragraph of paragraphs) {
    if (!paragraph.numberingSource) continue;
    const { abstractId, numId } = paragraph.numberingSource;
    if (!listsByDefinition.has(abstractId)) listsByDefinition.set(abstractId, new Set());
    listsByDefinition.get(abstractId).add(numId);
  }
  // 段落ごと隠した番号付きの段落がある定義も、Word が隠した段落を数えるかを確かめていないので、その定義の番号は AI へ送らない
  const hiddenDefinitions = new Set(paragraphs.filter((paragraph) => paragraph.hidden && paragraph.numberingSource).map((paragraph) => paragraph.numberingSource.abstractId));
  for (const paragraph of paragraphs) {
    if (!paragraph.numberingSource) continue;
    const { abstractId } = paragraph.numberingSource;
    if (listsByDefinition.get(abstractId).size > 1 || hiddenDefinitions.has(abstractId)) paragraph.numberingShown = '';
  }

  const { text, offsets } = buildOffsetMap(units);
  // 単位ごとに units を探し直すとセルの数の2乗で遅くなるので、id から引く(同じ id は最初の単位を使う)
  const unitsById = new Map();
  for (const unit of units) if (!unitsById.has(unit.id)) unitsById.set(unit.id, unit);
  for (const offset of offsets) {
    const unit = unitsById.get(offset.internal_id);
    if (!unit || unit.type !== 'cell') continue;
    let cursor = offset.start;
    unit.paragraphs.forEach((paragraph, index) => {
      paragraph.start = cursor;
      paragraph.end = cursor + paragraph.text.length;
      cursor = paragraph.end + (index < unit.paragraphs.length - 1 ? 1 : 0);
    });
  }
  const pages = assignPages(paragraphs, tables, xml, options.pageCount ?? null);
  return { paragraphs, tables, units, text, offsets, pages };
}

// 概算ページの数え方は lib/docx/pagination.js
function assignPages(paragraphs, tables, documentXml, pageCount) {
  const pages = paginationAssignPages(paragraphs, tables, documentXml, pageCount);
  for (const table of tables) {
    for (const tableRow of table.rows) {
      for (const cell of tableRow.cells) {
        const firstPage = cell.paragraphs[0]?.page ?? null;
        cell.page = firstPage;
        pages.byId.set(cell.id, firstPage);
      }
    }
  }
  return pages;
}


/**
 * @param {{visibility?: ReturnType<typeof createVisibility>, backgroundUnknown?: boolean}} [context]
 */
function makeParagraph(xml, serial, parentCellId, numbering = { prefix: '', shown: '', separator: '' }, context = {}) {
  const style = xml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/)?.[1] || null;
  const visibility = context.visibility || createVisibility();
  // 見えない run の番号(段落の XML の run を前から数えた番号)。コメントの位置・概算ページ・要件の確認も同じ番号で除く
  // 見え方は、段落のすぐ下の今の書式の段落のスタイルで決める(変更前の書式・テキストボックスの中の段落のスタイルは取らない)
  const ownStyle = paragraphStyleOf(xml);
  const hiddenRunIndexes = visibility.invisibleRunIndexes(xml, { paragraphStyle: ownStyle, backgroundUnknown: context.backgroundUnknown });
  const { runs: rawRuns, withHidden } = extractRuns(xml, hiddenRunIndexes);
  const normalizedRuns = normalizeAdjacentRuns(rawRuns);
  const text = normalizedRuns.map((run) => run.text).join('');
  // 段落記号も中の文もすべて隠した段落は、Word では自動の番号ごと見えないので、番号を読まない・送らない
  const hidden = !text && visibility.isParagraphMarkInvisible(xml, ownStyle);
  if (hidden) numbering = { ...numbering, prefix: '', shown: '' };
  return {
    id: `p-${pad(serial + 1)}`,
    type: 'paragraph',
    text,
    // 隠し文字も含めた文。隠し文字があるときだけ(lib/mask/mask.js が表紙の実値を拾うためだけに使う。ほかでは使わない)
    textWithHidden: withHidden,
    hidden,
    hiddenRunIndexes,
    rawRuns,
    runs: normalizedRuns,
    style,
    // 表紙の番号の読み取りに使う番号(lib/docx/covermarkers.js)
    numberingPrefix: numbering.prefix,
    // AI へ送る文に出す番号(Word の画面と同じに書けるときだけ。lib/docx/docx.js の shownNumber)と、番号と本文の間の区切り
    // (Word の番号の後ろの区切り。タブと空白は空白1つ、なしは空)
    numberingShown: numbering.shown,
    // 番号の定義(abstractNum)と番号の列(num)。同じ定義の列が2つ以上あるときの数え方の判断に使う
    numberingSource: numbering.source || null,
    numberingSeparator: numbering.separator,
    parentCellId,
    xml,
  };
}

function createNumberingResolver(xml) {
  const abstractNumbers = new Map();
  for (const match of String(xml || '').matchAll(/<w:abstractNum\b([^>]*)>([\s\S]*?)<\/w:abstractNum>/g)) {
    const abstractId = attribute(match[1], 'abstractNumId');
    const levels = new Map();
    for (const levelMatch of match[2].matchAll(/<w:lvl\b([^>]*)>([\s\S]*?)<\/w:lvl>/g)) {
      const level = Number(attribute(levelMatch[1], 'ilvl') || 0);
      levels.set(level, {
        start: Number(levelMatch[2].match(/<w:start\b[^>]*w:val="([^"]+)"/)?.[1] || 1),
        format: levelMatch[2].match(/<w:numFmt\b[^>]*w:val="([^"]+)"/)?.[1] || 'decimal',
        text: levelMatch[2].match(/<w:lvlText\b[^>]*w:val="([^"]*)"/)?.[1] || `%${level + 1}`,
        // Word が出す番号の書式。空の書式(w:val="")は何も出さない(上の text は表紙の番号の読み取り用で、空を %N とみなしている)
        shownText: levelMatch[2].match(/<w:lvlText\b[^>]*w:val="([^"]*)"/)?.[1] ?? `%${level + 1}`,
        // 番号の後ろの区切り(tab・space・nothing。既定は tab)
        suffix: levelMatch[2].match(/<w:suff\b[^>]*w:val="([^"]+)"/)?.[1] || 'tab',
        // AI へ送る番号を足さない書式: 法令形式(isLgl。参照する段を算用数字で出す)と、隠し文字(vanish)の番号
        unshown: /<w:isLgl\b(?![^>]*\bw:val\s*=\s*["'](?:0|false|off)["'])[^>]*\/?>/.test(levelMatch[2])
          || hasVanish(levelMatch[2].match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || ''),
      });
    }
    // 段の数え直しの指定(lvlRestart)は読んでいない(数え方が Word と違いうる)ので、その定義の番号は AI へ送らない
    if (/<w:lvlRestart\b/.test(match[2])) for (const definition of levels.values()) definition.unshown = true;
    if (abstractId !== null) abstractNumbers.set(abstractId, levels);
  }

  const instances = new Map();
  for (const match of String(xml || '').matchAll(/<w:num\b([^>]*)>([\s\S]*?)<\/w:num>/g)) {
    const numId = attribute(match[1], 'numId');
    const abstractId = match[2].match(/<w:abstractNumId\b[^>]*w:val="([^"]+)"/)?.[1];
    if (numId === null || !abstractNumbers.has(abstractId)) continue;
    const starts = new Map();
    // 自己終了の <w:lvlOverride/> は中身がないので読まない(開きタグとして読むと、次の上書きの開始値を別の段に付けるため)
    for (const override of match[2].matchAll(/<w:lvlOverride\b([^>]*?)(?<!\/)>([\s\S]*?)<\/w:lvlOverride>/g)) {
      const level = Number(attribute(override[1], 'ilvl') || 0);
      const start = Number(override[2].match(/<w:startOverride\b[^>]*w:val="([^"]+)"/)?.[1]);
      if (Number.isFinite(start)) starts.set(level, start);
    }
    // 段の定義の上書き(lvlOverride の中の lvl)は読んでいない(形式・書式が違いうる)ので、その番号は AI へ送らない
    const overridden = /<w:lvlOverride\b[^>]*?(?<!\/)>(?:(?!<\/w:lvlOverride>)[\s\S])*<w:lvl\b/.test(match[2]);
    instances.set(numId, { abstractId, levels: abstractNumbers.get(abstractId), starts, overridden });
  }

  const counters = new Map();
  return {
    next(paragraphXml) {
      // 変更履歴の前の書式(w:pPrChange の中の w:pPr)は今の書式ではないので、除いてから読む
      const properties = paragraphXml.replace(/<w:pPrChange\b[^>]*(?<!\/)>[\s\S]*?<\/w:pPrChange>/g, '').match(/<w:pPr\b[^>]*(?<!\/)>([\s\S]*?)<\/w:pPr>/)?.[1] || '';
      const numProperties = properties.match(/<w:numPr\b[^>]*(?<!\/)>([\s\S]*?)<\/w:numPr>/)?.[1];
      const none = { prefix: '', shown: '', separator: '' };
      if (!numProperties) return none;
      const numId = numProperties.match(/<w:numId\b[^>]*w:val="([^"]+)"/)?.[1];
      const level = Number(numProperties.match(/<w:ilvl\b[^>]*w:val="([^"]+)"/)?.[1] || 0);
      const instance = instances.get(numId);
      const definition = instance?.levels.get(level);
      if (!instance || !definition) return none;

      const values = counters.get(numId) || [];
      const start = instance.starts.get(level) ?? definition.start;
      values[level] = values[level] === undefined ? start : values[level] + 1;
      values.length = level + 1;
      counters.set(numId, values);
      const valueOf = (referencedLevel) => values[referencedLevel] ?? instance.starts.get(referencedLevel) ?? instance.levels.get(referencedLevel)?.start ?? 1;
      const formatOf = (referencedLevel) => instance.levels.get(referencedLevel)?.format || 'decimal';
      const prefix = decodeXml(definition.text).replace(/%([1-9])/g, (_, digit) => formatListNumber(valueOf(Number(digit) - 1), formatOf(Number(digit) - 1)));
      const shown = definition.unshown || instance.overridden ? '' : shownNumber(decodeXml(definition.shownText), (referencedLevel) => displayListNumber(valueOf(referencedLevel), formatOf(referencedLevel)));
      return { prefix, shown, separator: shown && definition.suffix !== 'nothing' ? ' ' : '', source: { abstractId: String(instance.abstractId), numId: String(numId) } };
    },
  };
}

// AI へ送る文と送信内容の確認に出す番号(Word の画面と同じもの)。次のときは出さない(空を返す):
// - 番号の形式を Word と同じに書けない(displayListNumber が null)。違う番号を見せると、番号の並びを誤って指摘させるため
// - 書式の地の文字(%N の外)に、記号・句読点・空白のほかの文字がある。地の文字は作者が自由に書けるので、氏名などが入りうるため
// - 4桁以上の数字が続く(区切りなしで本文の「年」と続くと、伏せ字にならない年になるため)
// 記号のフォントの私用領域の文字(Symbol などの箇条書きの黒丸)は、そのままでは読めないので「・」にする
function shownNumber(template, formatLevel) {
  const literal = template.replace(/%[1-9]/g, '').replace(/[\uF000-\uF0FF]/g, '・');
  // 囲み文字(㋐・Ⓐ・㊚・㍻ など)は記号に分類されるが、NFKC で文字・数字になるので、NFKC にしてから見る
  if (!/^[\p{P}\p{S}\s　]*$/u.test(literal.normalize('NFKC'))) return '';
  let unsupported = false;
  const shown = template.replace(/[\uF000-\uF0FF]/g, '・').replace(/%([1-9])/g, (_, digit) => {
    const value = formatLevel(Number(digit) - 1);
    if (value === null) unsupported = true;
    return value ?? '';
  });
  if (unsupported || /\d{4,}/u.test(shown.normalize('NFKC'))) return '';
  return shown;
}

const KATAKANA_AIUEO = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワ';
const KANJI_DIGITS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
/** @type {Array<[number, string]>} */
const ROMAN = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

// 番号の値を、Word の番号の形式のとおりに書く。Word と同じに書けると確かめていない形式・範囲は null
function displayListNumber(value, format) {
  // 4桁を超える値は書かない(指数の表記になる値も含む。4桁の数字の番号は shownNumber が送らない)
  if (!Number.isInteger(value) || value < 0 || value > 9999) return null;
  // 丸数字は20まで(21以上の Word の出し方は確かめていないので出さない)
  const circled = (number) => (number >= 1 && number <= 20 ? String.fromCodePoint(0x2460 + number - 1) : null);
  // 英字は26ごとに字を重ねる(aa・aaa)。開始値に比例して長くなるので、10字(260)までにする
  const letters = (number, base) => (number >= 1 && number <= 260 ? String.fromCodePoint(base + ((number - 1) % 26)).repeat(Math.ceil(number / 26)) : null);
  const roman = (number) => {
    if (number < 1 || number > 3999) return null;
    let rest = number;
    let out = '';
    for (const [amount, symbol] of ROMAN) while (rest >= amount) { out += symbol; rest -= amount; }
    return out;
  };
  switch (format) {
    case 'none': return '';
    case 'decimal':
    case 'decimalHalfWidth': return String(value);
    case 'decimalZero': return String(value).padStart(2, '0');
    case 'decimalFullWidth':
    case 'decimalFullWidth2': return String(value).replace(/[0-9]/g, (digit) => String.fromCodePoint(0xff10 + Number(digit)));
    case 'decimalEnclosedCircle': return circled(value);
    case 'decimalEnclosedParen': return value >= 1 && value <= 20 ? String.fromCodePoint(0x2474 + value - 1) : null;
    case 'decimalEnclosedFullstop': return value >= 1 && value <= 20 ? String.fromCodePoint(0x2488 + value - 1) : null;
    case 'lowerLetter': return letters(value, 0x61);
    case 'upperLetter': return letters(value, 0x41);
    case 'lowerRoman': return roman(value);
    case 'upperRoman': return roman(value)?.toUpperCase() ?? null;
    case 'aiueoFullWidth': return value >= 1 && value <= KATAKANA_AIUEO.length ? KATAKANA_AIUEO[value - 1] : null;
    case 'japaneseCounting':
      if (value >= 1 && value <= 9) return KANJI_DIGITS[value];
      if (value >= 10 && value <= 99) return `${value >= 20 ? KANJI_DIGITS[Math.floor(value / 10)] : ''}十${KANJI_DIGITS[value % 10]}`;
      return null;
    case 'bullet': return null;
    default: return null;
  }
}

function attribute(attributes, name) {
  return attributes.match(new RegExp(`\\bw:${name}="([^"]+)"`))?.[1] ?? null;
}

function formatListNumber(value, format) {
  if (format === 'decimalEnclosedCircle' && value >= 1 && value <= 20) {
    return String.fromCodePoint(0x2460 + value - 1);
  }
  if (format === 'decimalFullWidth') {
    return String(value).replace(/[0-9]/g, (digit) => String.fromCodePoint(0xff10 + Number(digit)));
  }
  return String(value);
}

// AI へ送る文に足す Word の自動の段落番号。番号は本文の文字(document.text)に無いので、document.text の位置に
// 幅0の挿入({ start, end: start, replacement })として返す。元の文の位置は変えない(伏せ字・コメントの位置がずれないため)
function numberingInsertions(document) {
  const units = new Map((document?.units || []).map((unit) => [unit.id, unit]));
  const insertions = [];
  const add = (paragraph, start) => {
    const shown = numberingDisplay(paragraph);
    if (shown && Number.isInteger(start)) insertions.push({ start, end: start, replacement: shown });
  };
  for (const offset of document?.offsets || []) {
    const unit = units.get(offset.internal_id);
    if (!unit) continue;
    if (unit.type === 'cell') for (const paragraph of unit.paragraphs || []) add(paragraph, paragraph.start);
    else add(unit, offset.start);
  }
  return insertions;
}

// 段落の頭に Word が出す番号と区切り(本文が空白で始まるときは区切りを足さない)。番号がない・出さないときは空。
// 区切りなしで、数字で終わる番号のすぐ後ろに本文の数字・「年」が続くときは足さない(つながって伏せ字にならない年になるため)
function numberingDisplay(paragraph) {
  const prefix = String(paragraph?.numberingShown || '');
  if (!prefix) return '';
  const text = String(paragraph?.text || '');
  const separator = /^[\s　]/u.test(text) ? '' : String(paragraph?.numberingSeparator ?? ' ');
  if (!separator && /\d$/u.test(prefix.normalize('NFKC')) && /^[\d年]/u.test(text.normalize('NFKC'))) return '';
  return prefix + separator;
}

// 見えない run(隠し文字・1pt 以下・白い文字。lib/docx/hidden.js)は文書の文として読まない。
// 隠し文字も含めた文(withHidden)は、隠し文字があるときだけ返す(マスキングの実値を拾うためだけに使う)
/** @param {string} paragraphXml @param {number[]} hiddenRunIndexes */
function extractRuns(paragraphXml, hiddenRunIndexes) {
  const runs = [];
  const runPattern = /<w:r\b[^>]*(?<!\/)>[\s\S]*?<\/w:r>/g;
  const hidden = new Set(hiddenRunIndexes);
  let hiddenRuns = 0;
  let withHidden = '';
  let index = -1;
  // Word の画面に出ない所(代わりの分岐・削除・移動元)の文は、run の中にあっても読まない(lib/docx/hidden.js)
  const unshown = unshownRanges(paragraphXml);
  for (const match of paragraphXml.matchAll(runPattern)) {
    index += 1;
    const start = /** @type {number} */ (match.index);
    const runXml = unshown.length ? clipUnshown(paragraphXml, start, start + match[0].length, unshown) : match[0];
    if (hidden.has(index)) {
      hiddenRuns += 1;
      withHidden += extractText(match[0]);
      continue;
    }
    const text = extractText(runXml);
    withHidden += text;
    if (!text && !/<w:(?:tab|br|cr|sym)\b/.test(runXml)) continue;
    const properties = runXml.match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || '';
    runs.push({ text, properties, sourceIndex: runs.length, symbols: symbolOffsets(runXml) });
  }
  // 隠し文字の run がある段落は、段落から直に読み直さない(読み直すと隠し文字も読んでしまうため)
  if (!runs.length && !hiddenRuns) {
    const text = extractText(unshown.length ? clipUnshown(paragraphXml, 0, paragraphXml.length, unshown) : paragraphXml);
    if (text) runs.push({ text, properties: '', sourceIndex: 0 });
  }
  return { runs, withHidden: hiddenRuns ? withHidden : null };
}

function normalizeAdjacentRuns(runs) {
  const result = [];
  for (const run of runs) {
    const previous = result.at(-1);
    const symbols = run.symbols || [];
    if (previous && previous.properties === run.properties) {
      previous.symbols.push(...symbols.map((offset) => offset + previous.text.length));
      previous.text += run.text;
      previous.sourceIndexes.push(run.sourceIndex);
    } else {
      result.push({ text: run.text, properties: run.properties, sourceIndexes: [run.sourceIndex], symbols: [...symbols] });
    }
  }
  return result;
}

// run のテキストの中で、w:sym(記号のフォントで描く文字)が入った位置。
// 記号は run の書式ではなく w:sym 自身のフォントで描かれるため、フォントの判定から外すのに使う
function symbolOffsets(xml) {
  const offsets = [];
  const tokenPattern = /<w:t\b[^>]*(?<!\/)>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<w:sym\b([^>]*)\/>/g;
  let length = 0;
  for (const token of xml.matchAll(tokenPattern)) {
    if (token[1] !== undefined) length += decodeXml(token[1]).length;
    else if (token[0].startsWith('<w:sym')) {
      const text = symbolText(token[2]);
      for (let index = 0; index < text.length; index += 1) offsets.push(length + index);
      length += text.length;
    } else length += 1;
  }
  return offsets;
}

// 記号のフォントの run に普通の字で打ったチェック欄の印を、印の字(☑・☐)にする。そのままでは画面と AI に
// 「þ」「R」などと出て、選んだ項目が読めないため。フォントごとに、その字が描く絵で決める(Wingdings と Wingdings 2 は
// 同じ字で違う絵を描く)。字数は変えない(文の位置を保つため)。記号のフォントの字は U+F0xx の私用領域で書かれることもある
const SYMBOL_FONT_MARKS = new Map([
  ['wingdings', new Map([[0xfe, '☑'], [0xa8, '☐'], [0x6f, '☐']])],
  ['wingdings 2', new Map([[0x52, '☑'], [0xa3, '☐']])],
]);

// lib/localchecks/fontcheck.js の LATIN1_SYMBOLS_WHEN_HINTED のうち、印の表にある字。hint="eastAsia" の run では eastAsia の
// フォントで描くので、記号のフォントの印にしない
const EAST_ASIAN_WHEN_HINTED = new Set([0xa8]);

// 字を描くフォントの欄。半角の字は ascii、ほかの欧文の字と私用領域は hAnsi、hint="eastAsia" のときの一部の記号は
// eastAsia(lib/localchecks/fontcheck.js の fontSlot と同じ分け方の、印になる字の範囲だけ)
function symbolFontText(text, fonts) {
  if (!fonts.ascii && !fonts.hAnsi) return text;
  return text.replace(/[\u0000-\u00ff\uf000-\uf0ff]/gu, (character) => {
    const code = character.charCodeAt(0);
    if (fonts.eastAsiaHint && EAST_ASIAN_WHEN_HINTED.has(code)) return character;
    const font = code <= 0x7f ? fonts.ascii : fonts.hAnsi;
    return SYMBOL_FONT_MARKS.get(font)?.get(code & 0xff) || character;
  });
}

function extractText(xml) {
  // 変更履歴に残った変更前の書式(w:rPrChange)は今の書式ではないので、フォントを読まない(w:t は中にない)
  const current = xml.replace(/<w:rPrChange\b[^>]*\/>|<w:rPrChange\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPrChange>/g, '');
  const tokenPattern = /<w:t\b[^>]*(?<!\/)>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<w:sym\b([^>]*)\/>|<w:r(?=[\s>])[^>]*>|<w:rFonts\b([^>]*)>/g;
  let result = '';
  // 今の run の、記号のフォントの名前(小文字)。段落記号の書式の rFonts は次の run の頭で消える
  const none = { ascii: '', hAnsi: '', eastAsiaHint: false };
  let fonts = none;
  // テーマのフォントの指定(asciiTheme・hAnsiTheme)がある欄は、Word が名前の指定(ascii・hAnsi)を使わないので読まない
  const symbolFontOf = (attributes, name) => {
    const theme = name === 'ascii' ? /\bw:asciiTheme="/ : /\bw:hAnsiTheme="/;
    if (theme.test(attributes)) return '';
    const pattern = name === 'ascii' ? /\bw:ascii="([^"]*)"/ : /\bw:hAnsi="([^"]*)"/;
    const font = (attributes.match(pattern)?.[1] || '').trim().toLowerCase();
    return SYMBOL_FONT_MARKS.has(font) ? font : '';
  };
  for (const token of current.matchAll(tokenPattern)) {
    if (token[1] !== undefined) result += symbolFontText(decodeXml(token[1]), fonts);
    else if (token[3] !== undefined) {
      fonts = { ascii: symbolFontOf(token[3], 'ascii'), hAnsi: symbolFontOf(token[3], 'hAnsi'), eastAsiaHint: /\bw:hint="eastAsia"/.test(token[3]) };
    } else if (/^<w:r[\s>]/.test(token[0])) fonts = none;
    else if (token[0].startsWith('<w:tab')) result += '\t';
    else if (token[0].startsWith('<w:sym')) result += symbolText(token[2]);
    else result += '\n';
  }
  return result;
}

function buildOffsetMap(units) {
  let text = '';
  const offsets = [];
  units.forEach((unit, index) => {
    const start = text.length;
    text += unit.text;
    const end = text.length;
    offsets.push({
      internal_id: unit.id,
      type: unit.type,
      start,
      end,
      table_index: unit.tableIndex ?? null,
      row_index: unit.rowIndex ?? null,
      cell_index: unit.cellIndex ?? null,
    });
    if (index < units.length - 1) text += '\n';
  });
  return { text, offsets };
}

// 内容コントロール(w:sdt)と独自の XML(w:customXml)は、段落・表・行・セルを包むだけの入れ物なので、
// その中身(sdtContent・customXml の中)は包みの外にあるのと同じに読む。読み飛ばすと、その部分が点検にも AI にも回らないため。
// 内容コントロールの設定(sdtPr・sdtEndPr)の中は文書の文ではないので読まない
const TRANSPARENT_CONTAINERS = new Set(['sdt', 'sdtContent', 'customXml']);

function directElements(fragment, wanted) {
  const result = [];
  const tokenPattern = /<\/?w:([A-Za-z0-9]+)\b[^>]*>|<w:([A-Za-z0-9]+)\b[^>]*\/>/g;
  const stack = [];
  // 入れ物でない要素の深さ。0 なら直下の要素
  let depth = 0;
  for (const match of fragment.matchAll(tokenPattern)) {
    const token = match[0];
    if (token.endsWith('/>')) continue;
    const name = match[1];
    if (token.startsWith('</')) {
      const open = stack.pop();
      if (!open) continue;
      if (!open.transparent) depth -= 1;
      if (!open.transparent && depth === 0 && wanted.has(open.name)) result.push({ name: open.name, xml: fragment.slice(open.start, match.index + token.length) });
    } else {
      // sdt の中身は sdtContent だけを入れ物として扱う(sdt の直下の sdtPr などは入れ物でない要素として数え、中を読まない)
      const parent = stack.at(-1);
      const transparent = depth === 0 && TRANSPARENT_CONTAINERS.has(name) && (name !== 'sdtContent' || parent?.name === 'sdt');
      stack.push({ name, start: match.index, transparent });
      if (!transparent) depth += 1;
    }
  }
  return result;
}

// 内容コントロール・独自の XML の設定は、文書の文ではないので中の段落を読まない(directElements と同じ)
const CONTAINER_SETTINGS = new Set(['sdtPr', 'sdtEndPr', 'customXmlPr']);

// 文書の中の、内容コントロール・独自の XML の設定の範囲([開始, 終了) の並び)。
// Word のコメントの付け先を段落の XML で探すとき、設定の中にある同じ XML の段落(読まない段落)に付けないため
function containerSettingRanges(xml) {
  const ranges = [];
  let depth = 0;
  let start = 0;
  for (const match of xml.matchAll(/<(\/?)w:(sdtPr|sdtEndPr|customXmlPr)\b[^>]*?(\/?)>/g)) {
    if (match[3]) continue;
    if (!match[1]) {
      if (depth === 0) start = /** @type {number} */ (match.index);
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) ranges.push([start, /** @type {number} */ (match.index) + match[0].length]);
    }
  }
  return ranges;
}

function allTopLevelParagraphs(fragment) {
  const result = [];
  const tokenPattern = /<\/?w:(p|tbl|tr|tc|sdtPr|sdtEndPr|customXmlPr)\b[^>]*>/g;
  const stack = [];
  for (const match of fragment.matchAll(tokenPattern)) {
    const token = match[0];
    const name = match[1];
    if (token.startsWith('</')) {
      const open = stack.pop();
      // 開きと閉じの食い違う文書は壊れたファイルとして扱う(以前は TypeError で落ち、アプリの不具合に見えていた)
      if (!open || open.name !== name) throw new Error('DOCX_INVALID_XML');
      if (name === 'p' && !stack.some((item) => item.name === 'p' || CONTAINER_SETTINGS.has(item.name))) result.push({ name, xml: fragment.slice(open.start, match.index + token.length) });
    } else if (!token.endsWith('/>')) stack.push({ name, start: match.index });
  }
  return result;
}

function innerXml(xml, name) {
  const match = xml.match(new RegExp(`^<w:${name}\\b[^>]*>([\\s\\S]*)<\\/w:${name}>$`));
  return match?.[1] || '';
}

function decodeXml(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      // 上限を超える番号をそのまま渡すと fromCodePoint が RangeError を投げ、DOCX_* の分類が付かない
      if (code > 0x10ffff) throw new Error('DOCX_INVALID_XML');
      return String.fromCodePoint(code);
    }
    return XML_ENTITIES[entity.toLowerCase()];
  });
}

function symbolText(attributes) {
  const font = attributes.match(/w:font="([^"]+)"/)?.[1] || '';
  const code = Number.parseInt(attributes.match(/w:char="(?:F0)?([0-9A-Fa-f]{2,4})"/)?.[1] || '', 16);
  if (/Wingdings/i.test(font) && [0x52, 0xfe].includes(code)) return '☑';
  return code ? String.fromCodePoint(code) : '';
}

function pad(number) { return String(number).padStart(4, '0'); }

module.exports = {
  buildOffsetMap,
  containerSettingRanges,
  decodeXml,
  extractText,
  normalizeAdjacentRuns,
  numberingDisplay,
  numberingInsertions,
  parseDocumentXml,
  readDocx,
};
