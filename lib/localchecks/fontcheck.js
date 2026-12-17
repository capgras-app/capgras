'use strict';

// 医師記入範囲の文字の、実際に表示されるフォント・文字の大きさ・太字・下線・斜字体を割り出す。
// Word と同じく、文書の既定(docDefaults) → 表のスタイル → 段落のスタイル(basedOn をたどる)
// → 文字のスタイル → 文字そのものの書式 の順に重ねる(後ろが優先)。
// 書式の決まりは docs/REQUIREMENTS.md の D11 の「フォントと文字の大きさ」「太字・下線・斜字体」。

const EXPECTED_SIZE_HALF_POINTS = 24; // 12ポイント(厚生労働省の作成要領)
// 冒頭の「ケースレポート（第　　症例）」の見出しは、様式が16ポイントで作られている。
// そこへ書き込む症例番号も見出しと同じ16ポイントでよい
const CASE_HEADING_SIZE_HALF_POINTS = 32;
// 様式に元から書かれている ＭＳ ゴシック。英語名で保存されていることもある
const EXPECTED_FONT_KEYS = new Set(['msゴシック', 'msgothic']);
const EXPECTED_FONT_LABEL = 'ＭＳ ゴシック';

// 空白とチェック欄の印はフォントを問わない(記号のフォントで描かれることが多い)
const IGNORED_CHARACTER = /[\s☐☑☒□■✓✔✅]/u;
// 記号のフォント。チェック欄の印を Wingdings の文字(þ など)で書くと、印の文字そのものがこのフォントになる。
// どの文字も記号の絵になるフォントなので、フォント違いには数えない。
// 大きさは通常の文字と同じに調べる。Segoe UI Symbol などふつうの文字も描くフォントは含めない
const SYMBOL_FONT = /^(?:wingdings(?: [23])?|webdings|symbol|ms outlook)$/i;

// 太字・下線・斜字体(書式の名前と、rPr の要素の名前)。並びは指摘の文に並べる順
const DECORATION_TAGS = [['bold', 'b'], ['underline', 'u'], ['italic', 'i']];
const DECORATION_KEYS = DECORATION_TAGS.map(([key]) => key);
const DECORATION_LABELS = { bold: '太字', underline: '下線', italic: '斜字体' };
// 様式の見出しは【…】・＜…＞の形で太字なので、医師が同じ形で書いた見出し(【病前性格】など)の太字は指摘しない
// 様式の記入欄から引き継ぐとみなす書式。斜字体は様式では注書き(頭の空白や後ろの空の段落まで斜字体)にだけ使われ、
// 記入欄の書式ではないので含めない(含めると、注書きの段落に続けて斜字体で書いた文を見逃す)
const FIELD_DECORATIONS = new Set(['bold', 'underline']);
const BRACKETED_HEADING = /【[^【】\n]*】|＜[^＜＞\n]*＞/g;

// 文字ごとに、Word がどのフォント(ascii・hAnsi・eastAsia)で描くかを決める。
// Word の規則(MS-OI29500「rFonts」の文字の分類)を、日本語の文書で出る範囲に絞って写したもの:
// - かな・漢字(補助漢字を含む)・全角の英数字や記号・CJKの記号 → いつも eastAsia
// - 一般の句読点・矢印・丸数字・罫線・図形などの記号、ギリシャ・キリル文字、
//   ラテン補助の一部の記号(° ± × ÷ § ¶ など) → hint="eastAsia" のときだけ eastAsia、それ以外は hAnsi
// - 半角英数字(U+0000〜007F) → ascii。アクセント付きの欧文字(é など) → hAnsi
const ALWAYS_EAST_ASIAN = [
  [0x1100, 0x11ff], [0x2e80, 0x2fdf], [0x2ff0, 0x2fff], [0x3000, 0x303f], [0x3040, 0x30ff], [0x3100, 0x31ff],
  [0x3200, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa960, 0xa97f], [0xac00, 0xd7af], [0xf900, 0xfaff],
  [0xfe30, 0xfe4f], [0xff00, 0xffef], [0x20000, 0x3ffff],
];
const EAST_ASIAN_WHEN_HINTED = [[0x0370, 0x04ff], [0x2000, 0x2bff]];
const LATIN1_SYMBOLS_WHEN_HINTED = new Set([0xa1, 0xa4, 0xa7, 0xa8, 0xaa, 0xad, 0xaf, 0xb0, 0xb1, 0xb2, 0xb3, 0xb4, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xbc, 0xbd, 0xbe, 0xbf, 0xd7, 0xf7]);
const inRanges = (code, ranges) => ranges.some(([from, to]) => from <= code && code <= to);

function fontSlot(character, hint) {
  const code = character.codePointAt(0);
  if (code <= 0x7f) return 'ascii';
  if (inRanges(code, ALWAYS_EAST_ASIAN)) return 'eastAsia';
  const hinted = hint === 'eastAsia';
  if (hinted && (inRanges(code, EAST_ASIAN_WHEN_HINTED) || LATIN1_SYMBOLS_WHEN_HINTED.has(code))) return 'eastAsia';
  return 'hAnsi';
}

function createFontResolver(entries) {
  const read = (name) => entries?.get?.(name)?.data?.toString('utf8') || '';
  const stylesXml = read('word/styles.xml');
  const themeXml = read('word/theme/theme1.xml');
  const styles = new Map();
  for (const match of stylesXml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = attribute(match[1], 'styleId');
    if (!id) continue;
    // 表のスタイルの条件付き書式(先頭行だけ太字など)は表全体の書式ではないので外す
    const body = match[2].replace(/<w:tblStylePr\b[^>]*(?<!\/)>[\s\S]*?<\/w:tblStylePr>/g, '');
    styles.set(id, {
      type: attribute(match[1], 'type'),
      isDefault: attribute(match[1], 'default') === '1',
      basedOn: body.match(/<w:basedOn\b[^>]*w:val="([^"]+)"/)?.[1] || null,
      rPr: runPropertiesOf(body),
    });
  }
  const defaults = runPropertiesOf(stylesXml.match(/<w:rPrDefault>([\s\S]*?)<\/w:rPrDefault>/)?.[1] || '');
  const defaultParagraphStyle = [...styles.entries()].find(([, style]) => style.type === 'paragraph' && style.isDefault)?.[0] || null;
  const theme = {
    minor: themeFonts(themeXml, 'minorFont'),
    major: themeFonts(themeXml, 'majorFont'),
  };

  const chainCache = new Map();
  function styleChain(styleId) {
    if (!styleId) return {};
    if (chainCache.has(styleId)) return chainCache.get(styleId);
    chainCache.set(styleId, {}); // basedOn の循環よけ
    const style = styles.get(styleId);
    const merged = style ? mergeProperties(styleChain(style.basedOn), style.rPr) : {};
    chainCache.set(styleId, merged);
    return merged;
  }

  const paragraphBase = (paragraph, tableStyleId) => mergeProperties(
    mergeProperties(defaults, styleChain(tableStyleId)),
    styleChain(paragraph.style || defaultParagraphStyle),
  );

  // 段落記号の書式(w:pPr の中の w:rPr)。空の段落に書き始めた文字はこの書式になる
  function resolveMark(paragraph, tableStyleId = null) {
    const paragraphProperties = String(paragraph.xml || '')
      .replace(/<w:pPrChange\b[^>]*(?<!\/)>[\s\S]*?<\/w:pPrChange>/g, '')
      .match(/<w:pPr\b[^>]*(?<!\/)>([\s\S]*?)<\/w:pPr>/)?.[1] || '';
    const mark = paragraphProperties.match(/<w:rPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:rPr>/)?.[0] || '';
    return mergeProperties(paragraphBase(paragraph, tableStyleId), mark ? runPropertiesOf(mark) : {});
  }

  // 段落(paragraph)の各 run について、重ねたあとの書式を返す
  function resolveRuns(paragraph, tableStyleId = null) {
    const base = paragraphBase(paragraph, tableStyleId);
    return (paragraph.runs || []).map((run) => {
      const direct = runPropertiesOf(run.properties || '');
      const characterStyle = withoutRevisions(run.properties).match(/<w:rStyle\b[^>]*w:val="([^"]+)"/)?.[1] || null;
      return { text: run.text, symbols: run.symbols || [], properties: mergeProperties(mergeProperties(base, styleChain(characterStyle)), direct) };
    });
  }

  // 1文字の実際のフォント名
  function fontFor(character, properties) {
    const fonts = properties.fonts || {};
    const slot = fontSlot(character, fonts.hint);
    const themed = fonts[`${slot}Theme`];
    if (themed) return themeFont(theme, themed) || fonts[slot] || '';
    return fonts[slot] || '';
  }

  return { resolveRuns, resolveMark, fontFor };
}

// 記入範囲(diff.physicianRanges)を文字ごとに調べ、ＭＳ ゴシック以外・12ポイント以外・様式にない太字・下線・斜字体の箇所をまとめる。
// 箇所は「同じ記入範囲の中で続いている、外れた文字のかたまり」を1か所と数える。
function inspectPhysicianFormatting(report) {
  const document = report.document;
  if (!document?.entries || !report.diff?.physicianRanges) return { font: emptyResult(), size: emptyResult(), decoration: emptyResult() };
  const resolver = createFontResolver(document.entries);
  const units = new Map((document.units || []).map((unit) => [unit.id, unit]));
  const tableStyles = tableStylesOf(document);
  const charactersCache = new Map();
  const allowedDecorations = templateDecorations(report.diff);
  const caseMarker = report.definition?.cover?.case_number_marker || 'ケースレポート';
  // 見出しの症例番号は16ポイントのほか、本文と同じ12ポイントで書いても指摘しない
  // (「12ポイント以外の大きさ（12ポイント）」という分かりにくい指摘を出さないため)
  const allowedSizes = (unit) => (unit.type === 'paragraph' && !unit.parentCellId && unit.text.includes(caseMarker) && /症例/.test(unit.text)
    ? new Set([CASE_HEADING_SIZE_HALF_POINTS, EXPECTED_SIZE_HALF_POINTS])
    : new Set([EXPECTED_SIZE_HALF_POINTS]));
  const font = emptyResult();
  const size = emptyResult();
  const decoration = emptyResult();

  for (const range of report.diff.physicianRanges) {
    const unit = units.get(range.internal_id);
    if (!unit) continue;
    if (!charactersCache.has(unit.id)) charactersCache.set(unit.id, unitCharacters(unit, resolver, tableStyles));
    const characters = charactersCache.get(unit.id);
    const unitText = unit.text || '';
    const allowed = allowedSizes(unit);
    const allowedDecoration = allowedDecorations.get(unit.id) || new Set();
    const headings = bracketedHeadingPositions(unitText);
    /** @type {{start: number, end: number}|null} */
    let fontRun = null;
    /** @type {{start: number, end: number}|null} */
    let sizeRun = null;
    /** @type {{start: number, end: number}|null} */
    let decorationRun = null;
    const close = (target, run) => { if (run) target.segments.push({ ...run, unitText, internalId: unit.id }); };
    for (let index = range.start; index < range.end; index += 1) {
      const info = characters[index];
      if (!info || IGNORED_CHARACTER.test(info.character)) continue;
      const fontName = info.font;
      const symbolic = isSymbolic(info);
      if (!symbolic && !isExpectedFont(fontName)) {
        font.values.add(fontName || '不明');
        if (fontRun && continues(characters, fontRun, index)) fontRun.end = index + 1;
        else { close(font, fontRun); fontRun = { start: index, end: index + 1 }; }
      }
      if (!allowed.has(info.size)) {
        size.values.add(info.size);
        if (sizeRun && continues(characters, sizeRun, index, false)) sizeRun.end = index + 1;
        else { close(size, sizeRun); sizeRun = { start: index, end: index + 1 }; }
      }
      // 記号のフォントの文字(チェック欄の印)は、太字などでも見た目が変わらないので数えない
      const extra = symbolic ? [] : info.decorations.filter((key) => !allowedDecoration.has(key) && !(key === 'bold' && headings.has(index)));
      if (extra.length) {
        for (const key of extra) decoration.values.add(key);
        if (decorationRun && continues(characters, decorationRun, index)) decorationRun.end = index + 1;
        else { close(decoration, decorationRun); decorationRun = { start: index, end: index + 1 }; }
      }
    }
    close(font, fontRun);
    close(size, sizeRun);
    close(decoration, decorationRun);
  }
  return { font, size, decoration };
}

const isSymbolic = (info) => info.symbol || SYMBOL_FONT.test(String(info.font || '').trim());

// 前の箇所(run)に続く文字か。間にあるのが、その数え方で見ない文字(空白・チェック欄の印、symbolic なら記号のフォントの文字も)
// だけなら続きとみなす(「不眠　食欲低下」を2か所にしない)。文字の大きさは記号のフォントの文字も見るので、symbolic を false にする。
// セルの中の段落の区切り(null)をはさむときは切る。間の文字は箇所に含めない(引用を外れた文字の位置にそろえるため)
function continues(characters, run, index, symbolic = true) {
  if (!run) return false;
  for (let gap = run.end; gap < index; gap += 1) {
    const info = characters[gap];
    if (!info || !(IGNORED_CHARACTER.test(info.character) || (symbolic && isSymbolic(info)))) return false;
  }
  return true;
}

// 空の様式の記入欄にもとから付いている太字・下線(欄ごと)。様式の欄の空白(「主病名：　　　」の下線付きの空白など)と
// 空の段落の段落記号に付いた書式は、医師がそこへ書くと引き継がれるので、その欄に書いた文字では指摘しない。
// 欄は、医師の文書の欄(セル・段落)から、差分が対応づけた様式の欄(diff.entries の template_internal_id)をたどる
function templateDecorations(diff) {
  const blank = diff?.blank;
  /** @type {Map<string, Set<string>>} */
  const result = new Map();
  if (!blank?.entries || !Array.isArray(diff.entries)) return result;
  const resolver = createFontResolver(blank.entries);
  const tableStyles = tableStylesOf(blank);
  const blankUnits = new Map((blank.units || []).map((unit) => [unit.id, unit]));
  /** @type {Map<string, Set<string>>} */
  const cache = new Map();
  for (const entry of diff.entries) {
    if (!entry) continue;
    const templateUnit = entry.template_internal_id ? blankUnits.get(entry.template_internal_id) : null;
    if (!templateUnit) continue;
    if (!cache.has(templateUnit.id)) {
      const keys = new Set();
      for (const info of unitCharacters(templateUnit, resolver, tableStyles)) {
        if (info && /\s/u.test(info.character)) for (const key of info.decorations) if (FIELD_DECORATIONS.has(key)) keys.add(key);
      }
      const paragraphs = templateUnit.type === 'cell' ? templateUnit.paragraphs : [templateUnit];
      const tableStyle = templateUnit.type === 'cell' ? tableStyles.get(templateUnit.tableIndex) : null;
      for (const paragraph of paragraphs || []) {
        if (!String(paragraph.text || '').trim()) for (const key of decorationsOf(resolver.resolveMark(paragraph, tableStyle))) if (FIELD_DECORATIONS.has(key)) keys.add(key);
      }
      cache.set(templateUnit.id, keys);
    }
    result.set(entry.internal_id, /** @type {Set<string>} */ (cache.get(templateUnit.id)));
  }
  return result;
}

// 【…】・＜…＞の見出しの文字の位置(括弧を含む)
function bracketedHeadingPositions(text) {
  const positions = new Set();
  for (const match of String(text || '').matchAll(BRACKETED_HEADING)) {
    for (let index = match.index; index < match.index + match[0].length; index += 1) positions.add(index);
  }
  return positions;
}

function decorationsOf(properties) {
  return DECORATION_KEYS.filter((key) => properties?.[key] === true);
}

function tableStylesOf(document) {
  return new Map((document?.tables || []).map((table) => [table.index, table.xml?.match(/<w:tblStyle\b[^>]*w:val="([^"]+)"/)?.[1] || null]));
}

// 記入範囲の位置(ユニットのテキスト上の位置)から、その文字のフォント・大きさを引けるようにする。
// セルのテキストは段落を改行1文字でつないだものなので、改行の位置には文字の情報を置かない。
function unitCharacters(unit, resolver, tableStyles) {
  const paragraphs = unit.type === 'cell' ? unit.paragraphs || [] : [unit];
  const tableStyle = unit.type === 'cell' ? tableStyles.get(unit.tableIndex) : null;
  const characters = [];
  paragraphs.forEach((paragraph, paragraphIndex) => {
    if (paragraphIndex > 0) characters.push(null);
    for (const run of resolver.resolveRuns(paragraph, tableStyle)) {
      const symbols = new Set(run.symbols);
      let offset = 0;
      for (const character of run.text) {
        const info = {
          character,
          // w:sym の記号は記号自身のフォント(Wingdings など)で描くので、フォントは問わない
          symbol: symbols.has(offset),
          font: resolver.fontFor(character, run.properties),
          size: run.properties.size ?? 20, // sz が一度も書かれていなければ Word の既定は 10pt
          decorations: decorationsOf(run.properties),
        };
        // サロゲートペアは2つの位置を占めるので、同じ情報を2回置いて位置をそろえる
        for (let unitIndex = 0; unitIndex < character.length; unitIndex += 1) characters.push(info);
        offset += character.length;
      }
    }
  });
  return characters;
}

// 変更履歴の「変更前の書式」(w:rPrChange の中)は今の書式ではないので外す。
// lib/docx/docx.js の run の書式は最初の </w:rPr> までを取るため、w:rPrChange の中の rPr で
// 途中で切れていることがあり、その場合は w:rPrChange から後ろをすべて外す
function withoutRevisions(xml) {
  return String(xml || '').replace(/<w:rPrChange\b[\s\S]*?(?:<\/w:rPrChange>|$)/g, '');
}

function runPropertiesOf(source) {
  const xml = withoutRevisions(source);
  // 閉じタグが外れていても(上の切れた場合)、開きタグから後ろを書式として読む
  const rPr = xml.match(/<w:rPr\b[^>]*>([\s\S]*?)(?:<\/w:rPr>|$)/)?.[1] ?? xml;
  const properties = {};
  const fontsTag = rPr.match(/<w:rFonts\b([^>]*)\/?>/)?.[1];
  if (fontsTag) {
    const fonts = {};
    for (const name of ['ascii', 'hAnsi', 'eastAsia', 'asciiTheme', 'hAnsiTheme', 'eastAsiaTheme', 'hint']) {
      const value = attribute(fontsTag, name);
      if (value !== null) fonts[name] = value;
    }
    properties.fonts = fonts;
  }
  const sizeValue = rPr.match(/<w:sz\b[^>]*w:val="(\d+)"/)?.[1];
  if (sizeValue) properties.size = Number(sizeValue);
  // 太字・斜字体・下線。<w:b w:val="0"/> や <w:u w:val="none"/> は、上の層の指定を打ち消す。
  // bCs・iCs は右から左に書く文字などの指定で、日本語の文字の見た目は変えないので読まない
  for (const [key, tag] of DECORATION_TAGS) {
    const match = rPr.match(new RegExp(`<w:${tag}(?=[\\s/>])([^>]*)>`));
    if (!match) continue;
    // XML では等号の前後の空白と一重引用符も許されるので、どちらの形でも値を読む。属性名は全体が w:val のものだけ(alt-w:val などを取り違えない)
    const value = match[1].match(/(?:^|\s)w:val\s*=\s*(["'])(.*?)\1/)?.[2] ?? null;
    const normalized = String(value ?? '').trim().toLowerCase();
    properties[key] = tag === 'u' ? normalized !== 'none' : !/^(?:0|false|off)$/.test(normalized);
  }
  return properties;
}

// 後から重ねる書式で上書きする。フォントは種類(ascii・eastAsia…)ごとに上書きし、
// 明示のフォント名を書いた層では、同じ種類のテーマ指定を取り消す(Word の優先順位に合わせる)
function mergeProperties(base, overlay) {
  const result = { ...base };
  if (overlay?.fonts) {
    const fonts = { ...(base?.fonts || {}) };
    for (const [key, value] of Object.entries(overlay.fonts)) {
      fonts[key] = value;
      if (!key.endsWith('Theme') && key !== 'hint' && !(`${key}Theme` in overlay.fonts)) delete fonts[`${key}Theme`];
    }
    result.fonts = fonts;
  }
  if (overlay?.size !== undefined) result.size = overlay.size;
  // 太字・斜字体は、Word ではスタイルどうしで重ねると打ち消し合う(段落のスタイルと文字のスタイルの両方が太字なら細字)が、
  // ここでは後ろの層で上書きする。打ち消しになる組は様式にもふつうの書き方にもなく、外れても推奨の指摘が1つ増えるだけのため
  for (const key of DECORATION_KEYS) if (overlay?.[key] !== undefined) result[key] = overlay[key];
  return result;
}

function themeFonts(themeXml, tag) {
  const block = themeXml.match(new RegExp(`<a:${tag}>([\\s\\S]*?)</a:${tag}>`))?.[1] || '';
  return {
    latin: block.match(/<a:latin\b[^>]*typeface="([^"]*)"/)?.[1] || '',
    eastAsia: block.match(/<a:font\b[^>]*script="Jpan"[^>]*typeface="([^"]*)"/)?.[1] || block.match(/<a:ea\b[^>]*typeface="([^"]*)"/)?.[1] || '',
  };
}

function themeFont(theme, name) {
  const scheme = /^major/.test(name) ? theme.major : theme.minor;
  return /EastAsia$/.test(name) ? scheme.eastAsia : scheme.latin;
}

function isExpectedFont(name) {
  return EXPECTED_FONT_KEYS.has(fontKey(name));
}

function fontKey(name) {
  return String(name || '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
}

function attribute(attributes, name) {
  return String(attributes || '').match(new RegExp(`\\bw:${name}="([^"]*)"`))?.[1] ?? null;
}

function emptyResult() {
  return { segments: [], values: new Set() };
}

module.exports = { DECORATION_KEYS, DECORATION_LABELS, EXPECTED_FONT_LABEL, EXPECTED_SIZE_HALF_POINTS, createFontResolver, inspectPhysicianFormatting };
