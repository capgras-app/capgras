'use strict';

// Word コメントの位置決めと範囲の統合。
// 位置は、受け取った document(readDocx の結果)の documentXml の中の文字の位置で返す。
// 既存コメントなどを除いたあとは読み直した document で決めること(編集前の位置を編集後の XML に使わない)。

const { containerSettingRanges, extractText, numberingDisplay } = require('../docx/docx');
const { clipUnshown, isHiddenRun, unshownRanges } = require('../docx/hidden');
const { normalizeForMatch } = require('../shared/text-match');
const { findYears } = require('../docx/years');
const { LEGAL_SECTION_ALIASES } = require('../docx/sections');
const { splittableOffsets } = require('./run-split');

// 正規化した一致で探す引用の下限の字数(検証の quoteExistsInReport と同じ)
const MIN_NORMALIZED_QUOTE = 2;
// 一致が何か所もあるときに最初の一致へ付けてよい、正規化した引用の下限の字数。
// これより短い言い回し(「医療保護入院」「有」など)は、表紙の別の欄や別の文を指していることがあるので節の先頭へ寄せる
const MIN_REPEATED_QUOTE = 10;

/**
 * 指摘ごとに位置を決め、重なる範囲を1つのコメントにまとめる。
 * 戻り値の groups は文書順で、start・end は範囲にかかる run の全体の document.documentXml の中の位置、
 * from・to はコメントの範囲の始まりと終わりの点({ at, offset, runEnd })。offset が 0 なら documentXml の at の位置、
 * 0 より大きければ at から runEnd までの run の文の offset 字目で、その run を分けて範囲を付ける(lib/export/run-split.js)。
 * overallCount は文書の先頭へ寄せた(箇所を決められなかった)指摘の数。
 */
function anchorFindings(document, report, findings) {
  const index = buildDocumentIndex(document, document.documentXml);
  const firstParagraphId = document.paragraphs[0]?.id;
  if (findings.length && !firstParagraphId) throw new Error('DOCX_PARAGRAPH_MISSING');

  let overallCount = 0;
  const anchoredFindings = findings.map((finding) => {
    const target = chooseAnchor(finding || {}, report, index, firstParagraphId);
    if (target.overall) overallCount += 1;
    return { finding: finding || {}, target };
  });
  // 寄せ先の行が、引用で位置を決めた指摘の範囲と重なると、その指摘まで1つのコメントにまとまり範囲も広がるので、
  // そのときは寄せ先を行の最初の字のある run だけにする
  const quoted = anchoredFindings.filter((item) => !item.target.fallback).map((item) => item.target);
  for (const item of anchoredFindings) {
    const { narrow } = item.target;
    if (narrow && quoted.some((other) => rangesOverlap(item.target, other))) item.target = { ...item.target, ...narrow, narrow: undefined };
  }

  // Word may repair and drop comments when their ranges overlap. Merge every
  // overlapping range into one comment and retain all findings in its body.
  const groups = groupOverlappingAnchors(anchoredFindings);
  const groupedFindingCount = groups.reduce((sum, group) => sum + group.findings.length, 0);
  if (groupedFindingCount !== findings.length) throw new Error('COMMENTS_FINDING_COUNT_MISMATCH');
  return { groups, overallCount };
}

function groupOverlappingAnchors(anchoredFindings) {
  const sorted = [...anchoredFindings].sort((left, right) => (
    comparePoints(left.target.from, right.target.from) || comparePoints(left.target.to, right.target.to)
  ));
  const groups = [];
  for (const item of sorted) {
    const current = groups.at(-1);
    if (current && comparePoints(item.target.from, current.to) < 0) {
      if (comparePoints(item.target.to, current.to) > 0) current.to = item.target.to;
      current.start = Math.min(current.start, item.target.start);
      current.end = Math.max(current.end, item.target.end);
      current.findings.push(item.finding);
      continue;
    }
    groups.push({ start: item.target.start, end: item.target.end, from: item.target.from, to: item.target.to, findings: [item.finding] });
  }
  return groups;
}

// 範囲の点の順。run の中の点(offset > 0)は、その run の始まり(offset 0)より後で、run の終わりより前
function comparePoints(left, right) {
  return left.at - right.at || left.offset - right.offset;
}

function boundary(at) { return { at, offset: 0 }; }

function rangesOverlap(left, right) {
  return comparePoints(left.from, right.to) < 0 && comparePoints(right.from, left.to) < 0;
}

function chooseAnchor(finding, report, index, firstParagraphId) {
  if (finding.section_id === 'document') return { ...documentAnchor(index, firstParagraphId), overall: true };
  const section = resolveSection(finding.section_id, report);
  if (!section) return { ...documentAnchor(index, firstParagraphId), overall: true };

  // 引用ごとに、完全一致 → 検証(lib/ai/aivalidate.js)と同じ正規化での一致、の順に探す。
  // 一致がちょうど1か所の引用があればそこへ。なければ、十分に長い引用(同じ文の繰り返しと見てよいもの)の最初の一致へ。
  // 短い言い回しが何か所にもあるときは、どれとも決めず節の先頭に付ける(誤った位置より安全側。D6)
  const units = section.candidateIds.map((internalId) => index.units.get(internalId)).filter(Boolean);
  // 指摘が段落を名指すとき(anchor_ids。同じ文が節の中に複数あり、引用だけでは付け先を決められない指摘)は、まずその段落の中で探す。
  // 見つからなければ節全体で探す(名指した段落が文書と合わないときに、付け先を失わないため)
  const anchorIds = new Set(Array.isArray(finding.anchor_ids) ? finding.anchor_ids : []);
  const named = units.filter((unit) => anchorIds.has(unit.id));
  if (named.length) {
    const target = quoteAnchor(finding, named);
    if (target) return { ...target, overall: false };
  }
  const target = quoteAnchor(finding, units);
  if (target) return { ...target, overall: false };

  const fallback = fallbackAnchor(index, section.fallbackId);
  if (fallback) return { ...fallback, overall: false };
  return { ...documentAnchor(index, firstParagraphId), overall: true };
}

function quoteAnchor(finding, units) {
  const plainView = (unit) => ({ key: unit, text: unit.text, range: (start, end) => rangeForText(unit, start, end) });
  // AI へ送った文には Word の自動の段落番号を足してある。番号を含めた引用は、番号を足した文で探し、番号の字を除いた範囲に付ける
  const numberedView = (unit) => ({ key: unit.shown, text: unit.shown.text, range: (start, end) => shownRange(unit, start, end) });
  const numberedUnits = units.filter((unit) => unit.shown);
  const quoteMatches = quoteCandidates(finding.quote).map((quote) => {
    const plain = findQuote(units, quote, plainView);
    if (plain.matches.length || !numberedUnits.length) return plain;
    const numbered = findQuote(numberedUnits, quote, numberedView);
    return numbered.matches.length ? numbered : plain;
  });
  const single = quoteMatches.find((item) => item.matches.length === 1);
  if (single) return single.matches[0];
  const repeated = quoteMatches.find((item) => item.matches.length > 1 && item.length >= MIN_REPEATED_QUOTE);
  if (repeated) return /** @type {{start: number}[]} */ (repeated.matches).reduce((first, range) => (range.start < first.start ? range : first));
  return null;
}

// 1つの引用を、単位ごとの文(view が返す文)で、完全一致 → 検証(lib/ai/aivalidate.js)と同じ正規化での一致、の順に探す
function findQuote(units, quote, view) {
  const exact = units.flatMap((unit) => {
    const target = view(unit);
    return allIndexes(target.text, quote).map((start) => target.range(start, start + quote.length));
  }).filter(Boolean);
  if (exact.length) return { matches: exact, length: matchText(quote).text.length };
  // 年をそろえない一致(検証と同じ)を先に、なければ年をそろえた一致を探す
  let length = 0;
  for (const years of [false, true]) {
    const normalized = matchText(quote, { years }).text;
    length = Math.max(length, normalized.length);
    if (normalized.length < MIN_NORMALIZED_QUOTE) continue;
    const matches = units.flatMap((unit) => {
      const view_ = view(unit);
      const target = matchTextOf(view_.key, view_.text, years);
      return allIndexes(target.text, normalized)
        .map((start) => view_.range(target.starts[start], target.ends[start + normalized.length - 1]));
    }).filter(Boolean);
    if (matches.length) return { matches, length: normalized.length };
  }
  return { matches: [], length };
}

// 番号を足した文の [start, end) を、単位の文の範囲にして run の範囲を返す。番号の字だけの範囲は付け先にしない
function shownRange(unit, start, end) {
  const raw = unit.shown.raw.slice(start, end).filter((position) => position >= 0);
  if (!raw.length) return null;
  return rangeForText(unit, raw[0], raw[raw.length - 1] + 1);
}

// 単位(段落・セル)の文に、Word の自動の段落番号を段落ごとに足した文。raw[i] は i 文字目の元の文の位置(番号の字は -1)。
// 番号のない単位は null
function numberedText(paragraphs) {
  let text = '';
  const raw = [];
  let offset = 0;
  let any = false;
  paragraphs.forEach((paragraph, index) => {
    if (index > 0) { text += '\n'; raw.push(offset); offset += 1; }
    const number = numberingDisplay(paragraph);
    if (number) any = true;
    text += number + paragraph.text;
    for (let k = 0; k < number.length; k += 1) raw.push(-1);
    for (let k = 0; k < paragraph.text.length; k += 1) raw.push(offset + k);
    offset += paragraph.text.length;
  });
  return any ? { text, raw } : null;
}

/**
 * 位置を特定できない指摘の寄せ先(R4「文書先頭へのコメント」)。
 * 先頭段落が空(run を持たない)か、改ページ・空白だけのことは珍しくないため、その場合は文書順で最初に
 * 字のある単位まで下がる(範囲が見えるように)。字のある単位がなければ run を持つ最初の単位へ。
 * どこにも寄せられない文書はアンカー範囲を作れないので、壊れた docx を書き出す代わりに失敗させる。
 */
function documentAnchor(index, firstParagraphId) {
  const units = [...index.units.values()];
  const first = index.units.get(firstParagraphId);
  const visible = (unit) => unit.runs.length && /\S/.test(String(unit.text || ''));
  const anchor = (first && visible(first) ? fallbackAnchor(index, firstParagraphId) : null)
    || fallbackAnchor(index, units.find(visible)?.id)
    || fallbackAnchor(index, firstParagraphId)
    || fallbackAnchor(index, units.find((unit) => unit.runs.length)?.id);
  if (!anchor) throw new Error('DOCX_ANCHOR_NOT_FOUND');
  return anchor;
}

function resolveSection(sectionId, report) {
  if (!sectionId || typeof sectionId !== 'string') return null;
  if (sectionId === 'cover' || sectionId.startsWith('cover.')) {
    const field = sectionId.split('.')[1];
    const values = field ? [report.cover[field]] : Object.values(report.cover);
    const ids = unique(values.map((value) => value?.internal_id).filter(Boolean));
    if (!ids.length) return null;
    return { candidateIds: ids, fallbackId: ids[0] };
  }
  if (sectionId.startsWith('body.')) {
    const section = report.body.sections[sectionId.slice('body.'.length)];
    if (!section?.internal_id) return null;
    return {
      candidateIds: unique([...(section.paragraph_ids || []), section.internal_id]),
      fallbackId: section.internal_id,
    };
  }
  if (sectionId.startsWith('legal_')) {
    const suffix = sectionId.slice('legal_'.length);
    const legal = report.legal.find((item) => item.id === sectionId || item.id === LEGAL_SECTION_ALIASES[suffix] || item.heading?.includes(suffix));
    if (!legal?.internal_id) return null;
    return { candidateIds: unique([...legal.rows.map((row) => row.internal_id), legal.internal_id].filter(Boolean)), fallbackId: legal.internal_id };
  }
  return null;
}

function buildDocumentIndex(document, xml) {
  const paragraphs = new Map();
  const units = new Map();
  let cursor = 0;
  // 読んでいない設定の中の段落が、後ろの段落と同じ XML のときに、そちらへ付けない。
  // 設定の範囲は前から順に並んで重ならず、探す位置も前へしか進まないので、範囲の添字を前へ進めながら1回なぞる
  const settings = containerSettingRanges(xml);
  let next = 0;
  for (const paragraph of document.paragraphs) {
    let start = xml.indexOf(paragraph.xml, cursor);
    for (;;) {
      while (next < settings.length && settings[next][1] <= start) next += 1;
      if (start < 0 || next >= settings.length || start < settings[next][0]) break;
      start = xml.indexOf(paragraph.xml, settings[next][1]);
    }
    if (start < 0) throw new Error(`DOCX_PARAGRAPH_XML_NOT_FOUND:${paragraph.id}`);
    const indexed = indexParagraph(paragraph, start);
    paragraphs.set(paragraph.id, indexed);
    units.set(paragraph.id, indexed);
    cursor = start + paragraph.xml.length;
  }
  for (const table of document.tables) {
    for (const row of table.rows) {
      for (const cell of row.cells) {
        let textOffset = 0;
        const runs = [];
        cell.paragraphs.forEach((paragraph, paragraphIndex) => {
          const indexed = paragraphs.get(paragraph.id);
          for (const run of indexed.runs) runs.push({ ...run, textStart: run.textStart + textOffset, textEnd: run.textEnd + textOffset });
          textOffset += paragraph.text.length + (paragraphIndex < cell.paragraphs.length - 1 ? 1 : 0);
        });
        units.set(cell.id, { id: cell.id, text: cell.text, runs, shown: numberedText(cell.paragraphs) });
      }
    }
  }
  return { paragraphs, units };
}

function indexParagraph(paragraph, absoluteStart) {
  const runs = [];
  let textOffset = 0;
  // 見えない run は文書の文に入れていない(lib/docx/hidden.js。番号は文書を読んだときのもの)ので、文の位置を数えない・コメントを付けない
  const hidden = Array.isArray(paragraph.hiddenRunIndexes) ? new Set(paragraph.hiddenRunIndexes) : null;
  let index = -1;
  // 文の数え方は文書を読んだとき(lib/docx/docx.js の extractRuns)と同じにする(Word の画面に出ない所の文を数えない)
  const unshown = unshownRanges(paragraph.xml);
  for (const match of paragraph.xml.matchAll(/<w:r\b[^>]*(?<!\/)>[\s\S]*?<\/w:r>/g)) {
    index += 1;
    if (hidden ? hidden.has(index) : isHiddenRun(match[0])) continue;
    const start = /** @type {number} */ (match.index);
    const shown = unshown.length ? clipUnshown(paragraph.xml, start, start + match[0].length, unshown) : match[0];
    const text = extractText(shown);
    if (text) {
      runs.push({
        start: absoluteStart + match.index,
        end: absoluteStart + match.index + match[0].length,
        textStart: textOffset,
        textEnd: textOffset + text.length,
        xml: match[0],
        // Word の画面に出ない所を含む run は、分けた位置が画面の文とずれるので分けない
        plain: shown === match[0],
      });
    }
    textOffset += text.length;
  }
  return { id: paragraph.id, text: paragraph.text, runs, shown: numberedText([paragraph]) };
}

// 単位の文の [start, end) にかかる run の範囲と、コメントの範囲の点。
// 引用の端が run の途中なら、その run を分ける点にする。分けられない run(フィールドの印や図を含むなど)では run の端まで広げ、
// 分けられる run でも端が分けられない位置(字のまとまりの途中など)なら、外側のいちばん近い分けられる位置まで広げる
function rangeForText(unit, start, end) {
  const first = unit.runs.find((run) => run.textEnd > start);
  const last = [...unit.runs].reverse().find((run) => run.textStart < end);
  if (!first || !last) return null;
  return { start: first.start, end: last.end, from: pointInRun(unit, first, start - first.textStart, 'start'), to: pointInRun(unit, last, end - last.textStart, 'end') };
}

function pointInRun(unit, run, offset, side) {
  const length = run.textEnd - run.textStart;
  if (offset <= 0) return boundary(run.start);
  if (offset >= length) return boundary(run.end);
  const splittable = run.plain ? splittableOffsets(run.xml, unit.text.slice(0, run.textStart)) : null;
  if (!splittable || splittable.length !== length) return boundary(side === 'start' ? run.start : run.end);
  // 候補は run の字数ほどあるので、関数の引数に広げずに数えて選ぶ
  let outward = side === 'start' ? 0 : length;
  for (const candidate of splittable.offsets) {
    if (side === 'start' ? candidate <= offset && candidate > outward : candidate >= offset && candidate < outward) outward = candidate;
  }
  if (outward <= 0) return boundary(run.start);
  if (outward >= length) return boundary(run.end);
  return { at: run.start, offset: outward, runEnd: run.end };
}

// 箇所を決められない指摘の寄せ先。単位の文のうち、字のある最初の行(前後の空白・タブ・改行・改ページを除く)に付ける。
// 最初の run だけに付けると、見出しが「＜」「措置入院」「＞」の run に分かれているときや、段落が改ページで始まるときに、
// 範囲が「＜」や改ページだけになり、どこへの指摘か見えないため。
// narrow は、行がほかの指摘の範囲と重なるときに代わりに使う狭い寄せ先(字のある最初の run 全体)
function fallbackAnchor(index, internalId) {
  const unit = index.units.get(internalId);
  const first = unit?.runs[0];
  if (!first) return null;
  const text = String(unit.text || '');
  const visible = unit.runs.find((run) => /\S/.test(text.slice(run.textStart, run.textEnd))) || first;
  const narrow = { start: visible.start, end: visible.end, from: boundary(visible.start), to: boundary(visible.end) };
  const start = text.search(/\S/);
  if (start >= 0) {
    const lineEnd = text.indexOf('\n', start);
    const line = text.slice(start, lineEnd < 0 ? text.length : lineEnd);
    const range = rangeForText(unit, start, start + line.trimEnd().length);
    if (range) return { ...range, fallback: true, narrow };
  }
  return { ...narrow, fallback: true };
}

// 位置決めの照合用の文。引用の検証(normalizeForMatch)と同じ結果になるよう、次の順に作る。
// ① 文字のまとまり(基の文字と、後ろに続く結合文字・半角の濁点や半濁点)ごとに NFKC をかける(「ｶﾞ」→「ガ」、「㍻」→「平成」)
// ② years のとき、年(西暦・和暦だけ・西暦と和暦の併記)を「YYYY年」にそろえる(伏せ字の年は戻すと西暦だけになる。D16)
// ③ 空白と句読点・かっこ類を除く
// starts[i]・ends[i] は、照合用の文の i 文字目が元の文のどの範囲から来たか
const COMBINING = /^[\p{M}ﾞﾟ]$/u;
function matchText(text, { years = true } = {}) {
  const source = String(text || '');
  // ① NFKC にした文と、その1字ごとの元の範囲
  let nfkc = '';
  const nfkcStarts = [];
  const nfkcEnds = [];
  for (let cursor = 0; cursor < source.length;) {
    const start = cursor;
    cursor += String.fromCodePoint(/** @type {number} */ (source.codePointAt(cursor))).length;
    while (cursor < source.length) {
      const next = String.fromCodePoint(/** @type {number} */ (source.codePointAt(cursor)));
      if (!COMBINING.test(next)) break;
      cursor += next.length;
    }
    const normalized = source.slice(start, cursor).normalize('NFKC');
    nfkc += normalized;
    for (let k = 0; k < normalized.length; k += 1) { nfkcStarts.push(start); nfkcEnds.push(cursor); }
  }

  // ②③ 年をそろえ、除く文字を落とす
  let out = '';
  const starts = [];
  const ends = [];
  const push = (value, start, end) => {
    const normalized = normalizeForMatch(value);
    out += normalized;
    for (let k = 0; k < normalized.length; k += 1) { starts.push(start); ends.push(end); }
  };
  let cursor = 0;
  const copyUntil = (limit) => {
    for (; cursor < limit; cursor += 1) push(nfkc[cursor], nfkcStarts[cursor], nfkcEnds[cursor]);
  };
  for (const operation of years ? findYears(nfkc).filter((found) => found.year !== null).map((found) => ({ ...found, replacement: `${found.year}年` })) : []) {
    if (operation.start < cursor) continue;
    copyUntil(operation.start);
    for (const ch of operation.replacement) push(ch, nfkcStarts[operation.start], nfkcEnds[operation.end - 1]);
    cursor = operation.end;
  }
  copyUntil(nfkc.length);
  return { text: out, starts, ends };
}

const matchTextCache = new WeakMap();
// owner は文の持ち主(単位か、単位の番号を足した文)。同じ持ち主の文は変わらないので、照合用の文を覚えておく
function matchTextOf(owner, text, years) {
  if (!matchTextCache.has(owner)) matchTextCache.set(owner, {});
  const cached = matchTextCache.get(owner);
  const key = years ? "years" : "plain";
  if (!cached[key]) cached[key] = matchText(text, { years });
  return cached[key];
}

// 指摘の引用(文字列か文字列の配列)を、空でない重複のない一覧にする。コメントの文面(lib/export/comment-text.js)も使う
function quoteCandidates(quote) {
  const values = Array.isArray(quote) ? quote : [quote];
  return unique(values.map((value) => String(value || '').trim()).filter(Boolean));
}

function allIndexes(text, quote) {
  const result = [];
  let cursor = 0;
  while (cursor <= text.length - quote.length) {
    const index = text.indexOf(quote, cursor);
    if (index < 0) break;
    result.push(index);
    cursor = index + 1;
  }
  return result;
}

function unique(values) { return [...new Set(values)]; }

module.exports = { anchorFindings, buildDocumentIndex, quoteCandidates };
