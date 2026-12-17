'use strict';

// 本文の様式の注書き(斜字体)を AI へ送る文から除く範囲を決める。
// 注書きは、空の様式で＜入院時の状況＞・＜入院後経過＞・【考察】の見出しの後ろにある「注：」の行から、次の見出しの前までの段落。
// 除くのは次のすべてに当たる段落だけ(どれかが確かでなければ残す。送りすぎの側に倒す):
// - 文書の中で、その注書きの見出しの下(次の見出しの前)にある
// - その見出しの「注：」の書き出しの行に対応する段落から始まり、その見出しの注書きの段落に、空の様式の順に対応して続く
//   (lib/docx/diff.js の entries。医師の段落が後ろの注書きに対応したり、ほかの見出しの注書きに対応したりしたものは除かない)
// - 空の様式との差分に空白以外の書き足しがない(医師が注書きの行に書き足した段落は、その行ごと残す)
// 注書きでない段落が間に入ったら、その見出しの下ではそれより後ろを除かない。空行は間にあってもよい(除かない)。
// 書き出しの行を消して続きだけを残した注書きは除かない(対象レポートにそのまま見える)。
// 同じ版の前の掲載にしかない注書きの行は、対応の代わりに行全体が同じ文であることで続ける(下の alternateNotes)。
// 返す範囲は文書の全文(report.document.text)の位置で、続いた段落は1つの範囲にまとめる。

const NOTE_HEADINGS = Object.freeze([
  { label: '＜入院時の状況＞', test: (text) => text === '＜入院時の状況＞' },
  { label: '＜入院後経過＞', test: (text) => text === '＜入院後経過＞' },
  { label: '【考察】', test: (text) => /^（?【考察】/.test(text) },
]);
const NOTE_MARKER = '(様式の注書き・省略)';

const trimmed = (text) => String(text || '').replace(/^[\s　]+|[\s　]+$/g, '');
const isHeading = (text) => /^＜[^＞]+＞$/.test(text) || /^（?【/.test(text);
const headingOf = (text) => NOTE_HEADINGS.find((entry) => entry.test(trimmed(text)))?.label || null;

// 空の様式の注書きの段落: id → { heading, order, head }(order は空の様式の中の順、head は「注：」で始まる書き出しの行)
function blankNoteParagraphs(blank) {
  const top = (blank?.paragraphs || []).filter((paragraph) => !paragraph.parentCellId);
  const notes = new Map();
  top.forEach((paragraph, index) => {
    const heading = headingOf(paragraph.text);
    if (!heading) return;
    let started = false;
    for (let next = index + 1; next < top.length; next += 1) {
      const text = trimmed(top[next].text);
      if (isHeading(text)) break;
      if (!started && text.startsWith('注：')) started = true;
      if (started) notes.set(top[next].id, { heading, order: next, head: text.startsWith('注：') });
    }
  });
  return notes;
}

// { ranges: [{ start, end }], remaining: [{ heading, lines }] }
// remaining は、送る文から除いた注書きの行の数を見出しごとに数えたもの(空行は数えない)
function templateNoteRanges(report) {
  const notes = blankNoteParagraphs(report?.diff?.blank);
  // 同じ版を掲載し直した空の様式(lib/docx/diff.js の alternateBlanks)の注書きの行: 文 → { heading, head }。
  // 対応は今の掲載で取るので、前の掲載にしかない文言の注書きの行(隔離のエ)は対応が付かず、そこで除くのが止まる。
  // 行全体が前の掲載にしかない注書きの行と同じ文(前後の空白を除く)なら、注書きとして続ける。今の掲載にもある文の行は、今までどおり対応で決める
  const blankText = new Map((report?.diff?.blank?.paragraphs || []).map((paragraph) => [paragraph.id, trimmed(paragraph.text)]));
  const currentNoteTexts = new Set([...notes.keys()].map((id) => blankText.get(id)));
  /** @type {Map<string, { heading: string, head: boolean }>} */
  const alternateNotes = new Map();
  for (const alternate of report?.diff?.alternateBlanks || []) {
    const alternateText = new Map((alternate?.paragraphs || []).map((paragraph) => [paragraph.id, trimmed(paragraph.text)]));
    for (const [id, note] of blankNoteParagraphs(alternate)) {
      const value = alternateText.get(id);
      if (value && !currentNoteTexts.has(value) && !alternateNotes.has(value)) alternateNotes.set(value, { heading: note.heading, head: note.head });
    }
  }
  const offsets = new Map((report?.document?.offsets || []).map((item) => [item.internal_id, item]));
  const entries = new Map((report?.diff?.entries || []).filter((entry) => entry.type === 'paragraph').map((entry) => [entry.internal_id, entry]));
  const text = String(report?.document?.text || '');
  const removed = [];
  // 今いる注書きの見出し(注書きのない見出しの下なら null)
  /** @type {string|null} */
  let heading = null;
  let state = 'none'; // none: 書き出しの行を待つ / removing: 除いている / done: その見出しの下では除かない
  let lastOrder = -1;
  for (const paragraph of (report?.document?.paragraphs || []).filter((item) => !item.parentCellId)) {
    const value = trimmed(paragraph.text);
    if (isHeading(value)) { heading = headingOf(value); state = 'none'; lastOrder = -1; continue; }
    if (!heading || state === 'done') continue;
    const entry = entries.get(paragraph.id);
    const note = entry?.template_internal_id ? notes.get(entry.template_internal_id) : null;
    const clean = !(entry?.inserted_ranges || []).some((range) => trimmed(range.text));
    const fits = note && clean && note.heading === heading && note.order > lastOrder && (state === 'removing' || note.head);
    // 前の掲載の文言の行は今の掲載の順で確かめられないので、順(lastOrder)を進めない
    const alternate = !fits && value ? alternateNotes.get(value) : null;
    if (alternate && alternate.heading === heading && (state === 'removing' || alternate.head)) {
      const offset = offsets.get(paragraph.id);
      if (!offset) { state = 'done'; continue; }
      removed.push({ heading, start: offset.start, end: offset.end, empty: false });
      state = 'removing';
      continue;
    }
    if (fits) {
      const offset = offsets.get(paragraph.id);
      if (!offset) { state = 'done'; continue; }
      removed.push({ heading, start: offset.start, end: offset.end, empty: !value });
      state = 'removing';
      lastOrder = note.order;
      continue;
    }
    if (!value) continue; // 空行は除かず、続きを止めない
    if (state === 'removing') state = 'done';
  }
  const ranges = [];
  for (const item of removed) {
    const last = ranges.at(-1);
    // 段落の間は改行1つ(lib/docx/docx.js の buildOffsetMap)。続いた段落は1つにまとめる
    if (last && item.start === last.end + 1) last.end = item.end;
    else ranges.push({ start: item.start, end: item.end });
  }
  const remaining = NOTE_HEADINGS.map(({ label }) => ({ heading: label, lines: removed.filter((item) => item.heading === label && !item.empty).length }))
    .filter((item) => item.lines > 0);
  // 空行だけの範囲は置き換えない(目印を増やさない)
  return { ranges: ranges.filter((range) => trimmed(text.slice(range.start, range.end))), remaining };
}

// 記載チェックが見る、消し忘れた注書きの行: Map(本文の節の id → { lines: [文], first: 引く行, firstId: その段落の id })。残りのない節は入れない。
// 送る文から除く範囲(templateNoteRanges)と違い、書き出しの行を消して続きだけを残した注書きも数える。
// 数えるのは、指定した本文の節(解析が見出しで分けた節。見出しの書き方の揺れや医師の小見出しも解析の分け方に従う)にあり、
// 空の様式の注書き(3つの見出しのどれか)の行と同じ文で、文字がすべて斜字体の段落だけ。評価基準が消すよう求めるのは
// 斜字体の注書きで、医師が告示の要件などを様式の文のまま写した段落(ふつうは斜字体でない)と分けるため。
// 「（隔離）」のような NOTE_ANCHOR_LENGTH 字に満たない行は、医師が注書きの段落に上書きした小見出し(斜字体が残る)と同じ文になり得るので、
// 同じ節に書き出しの「注：」の行か NOTE_ANCHOR_LENGTH 字以上の行(括弧だけの小見出しの行を除く)も残っているときだけ数える。
// 書き換えた行・斜字体を外した行は数えない。差分の段落の対応(diff.entries)は、行を消すと前後の空行どうしが先に対応してずれるので使わない
const NOTE_ANCHOR_LENGTH = 10;
const compact = (text) => String(text || '').normalize('NFKC').replace(/\s+/g, '');
// <w:i/> と <w:i w:val="1|true|on"/> が斜字体(<w:iCs/> は別の指定なので含めない)
const ITALIC = /<w:i(?:\s+w:val="(?:1|true|on)")?\s*\/>/;
// 変更履歴の「変更前の書式」(w:rPrChange の中)は今の書式ではないので外す(lib/localchecks/fontcheck.js の withoutRevisions と同じ。
// lib/docx/docx.js の run の書式は最初の </w:rPr> までを取るので、途中で切れているときは w:rPrChange から後ろをすべて外す)
const currentProperties = (properties) => String(properties || '').replace(/<w:rPrChange\b[\s\S]*?(?:<\/w:rPrChange>|$)/g, '');
const isItalicParagraph = (paragraph) => {
  const runs = (paragraph?.runs || []).filter((run) => String(run.text || '').trim());
  return runs.length > 0 && runs.every((run) => ITALIC.test(currentProperties(run.properties)));
};
// 括弧だけの小見出しの行(「（電話・面会の制限）」など)は、長さによらず医師の小見出しと紛れるので目印にしない(NFKC で括弧は半角になる)
const isAnchor = (text) => {
  const value = compact(text);
  return value.startsWith('注:') || (value.length >= NOTE_ANCHOR_LENGTH && !/^\([^()]*\)$/.test(value));
};

function remainingTemplateNotes(report, sectionIds) {
  // 同じ版を掲載し直した空の様式(lib/docx/diff.js の alternateBlanks)の注書きも、注書きの文として数える(文言が数文字違うため)
  const blanks = [report?.diff?.blank, ...(report?.diff?.alternateBlanks || [])].filter(Boolean);
  const noteTexts = new Set(blanks.flatMap((blank) => {
    const blankText = new Map((blank.paragraphs || []).map((paragraph) => [paragraph.id, paragraph.text]));
    return [...blankNoteParagraphs(blank).keys()].map((id) => compact(blankText.get(id))).filter(Boolean);
  }));
  const paragraphs = new Map((report?.document?.paragraphs || []).map((paragraph) => [paragraph.id, paragraph]));
  /** @type {Map<string, { lines: string[], first: string, firstId: string }>} */
  const found = new Map();
  for (const id of sectionIds) {
    const notes = (report?.body?.sections?.[id]?.paragraph_ids || [])
      .map((paragraphId) => paragraphs.get(paragraphId))
      .filter((paragraph) => paragraph && noteTexts.has(compact(paragraph.text)) && isItalicParagraph(paragraph));
    const first = notes.find((paragraph) => isAnchor(paragraph.text));
    // firstId は引く行の段落。医師が同じ文を斜字体でなく写した段落が節の中にあっても、Word のコメントを注書きの段落に付けるため
    if (first) found.set(id, { lines: notes.map((paragraph) => trimmed(paragraph.text)), first: trimmed(first.text), firstId: first.id });
  }
  return found;
}

// 指摘の文に引く注書きの書き出し。初めの文で切り、長ければ NOTE_EXCERPT_LENGTH 字で切る。
// 括弧が閉じないまま切れるときは、近ければ(NOTE_EXCERPT_MAX 字まで)閉じる所まで延ばし、遠ければ開いた括弧の前で切る。
// 位置は UTF-16 の位置で数える(slice と合わせるため)
const NOTE_EXCERPT_LENGTH = 20;
const NOTE_EXCERPT_MAX = 30;
const OPENERS = Object.freeze({ '（': '）', '「': '」' });
function noteExcerpt(line) {
  const text = String(line).trim();
  const end = text.indexOf('。');
  let cut = end >= 0 && end < NOTE_EXCERPT_LENGTH + 5 ? text.slice(0, end + 1) : text.slice(0, NOTE_EXCERPT_LENGTH);
  /** @type {{ index: number, close: string }[]} */
  const open = [];
  for (let index = 0; index < cut.length; index += 1) {
    const char = cut[index];
    if (Object.hasOwn(OPENERS, char)) open.push({ index, close: OPENERS[/** @type {'（'|'「'} */ (char)] });
    else if (open.at(-1)?.close === char) open.pop();
  }
  if (open.length) {
    const first = open[0];
    const closeAt = text.indexOf(first.close, cut.length);
    if (closeAt >= 0 && closeAt < NOTE_EXCERPT_MAX) cut = text.slice(0, closeAt + 1);
    else if (first.index > 0) cut = text.slice(0, first.index);
  }
  return cut.length < text.length ? cut + '…' : cut;
}

module.exports = { NOTE_MARKER, blankNoteParagraphs, noteExcerpt, remainingTemplateNotes, templateNoteRanges };
