'use strict';

// 表紙から本文まで通しのページ番号が付いているか(様式3-1 の提出前チェックリスト「表紙から本文まで通しページをつけているか」)。
// docx はページごとの番号を持たないので、Word がページ番号を描く元を見る:
// - 各セクションの各ページの種類(既定・先頭ページ・偶数ページ)が使うヘッダー・フッターに、PAGE のフィールドがあるか
// - 2つ目以降のセクションで番号を振り直していないか(w:pgNumType の w:start)、最初のセクションが1から始まるか
// 様式は1つ目のセクションのフッターに PAGE があり、以降のセクションは前と同じフッターを引き継ぐ作りなので、
// 様式のまま書けば指摘は出ない。手で打った番号の文字はフィールドではないので、通しの番号とみなさない。

const { add } = require('./issues');
const { decodeXml } = require('../docx/docx');
const { parseAttributes } = require('../docx/xml-elements');
const { relationshipsOf, resolvePartName } = require('../docx/xml-check');

const PART_TYPES = ['default', 'first', 'even'];

function checkPageNumbers(report, issues) {
  const result = inspectPageNumbers(report?.document);
  if (!result) return;
  const page = result.firstProblemPage ?? undefined;
  if (result.status === 'none') {
    add(issues, 'CL-PAGE-NUMBERS', 'document', 'ページ番号がありません。', 'フッターにページ番号（Wordの「挿入」→「ページ番号」）を入れ、表紙から本文まで通しの番号にしてください。');
    return;
  }
  if (result.status === 'missing') {
    add(issues, 'CL-PAGE-NUMBERS', 'document', 'ページ番号が入っていないページがあります。', 'ヘッダー・フッターを開き、「先頭ページのみ別指定」「奇数/偶数ページ別指定」にしたページや、「前と同じヘッダー/フッター」を外したページにも、ページ番号を入れてください。', undefined, page);
  }
  if (result.restart) {
    add(issues, 'CL-PAGE-NUMBERS', 'document', result.restart === 'first'
      ? 'ページ番号が1から始まっていません。'
      : '途中でページ番号を振り直しているため、表紙から本文までの通しの番号になっていません。',
    result.restart === 'first'
      ? 'Wordの「ページ番号」→「ページ番号の書式設定」で、最初のページの「開始番号」を1にしてください。途中で振り直している所があれば、前の番号から続けてください。'
      : 'Wordの「ページ番号」→「ページ番号の書式設定」で、振り直している所は前の番号から続けてください。', undefined, result.restartPage ?? undefined);
  }
}

// 読めない文書(文書の XML や部品の一覧がない、テスト用の最小の形)は null を返し、確かめない
function inspectPageNumbers(document) {
  const entries = document?.entries;
  const documentXml = document?.documentXml;
  if (!(entries instanceof Map) || typeof documentXml !== 'string') return null;
  const relationships = readRelationships(entryText(entries, 'word/_rels/document.xml.rels'));
  const evenAndOdd = /<w:evenAndOddHeaders\b(?![^>]*w:val="(?:0|false|off)")/.test(entryText(entries, 'word/settings.xml'));
  const sections = sectionProperties(documentXml);
  if (!sections.length) return null;
  const startPages = sectionStartPages(document, sections.length);
  const hasPageField = new Map();
  const partHasPage = (relationshipId) => {
    if (!relationshipId) return false;
    if (!hasPageField.has(relationshipId)) {
      const target = relationships.get(relationshipId);
      hasPageField.set(relationshipId, target ? containsPageField(entryText(entries, target)) : false);
    }
    return hasPageField.get(relationshipId);
  };

  const inherited = { header: {}, footer: {} };
  const missingSections = [];
  let anyPage = false;
  /** @type {'first' | 'middle' | null} */
  let restart = null;
  /** @type {number | null} */
  let restartPage = null;
  sections.forEach((xml, index) => {
    for (const kind of ['header', 'footer']) {
      for (const type of PART_TYPES) {
        const id = referenceId(xml, kind, type);
        if (id) inherited[kind][type] = id;
      }
    }
    const usedTypes = ['default'];
    if (titlePageOn(xml)) usedTypes.push('first');
    if (evenAndOdd) usedTypes.push('even');
    let sectionMissing = false;
    for (const type of usedTypes) {
      // 先頭ページ・偶数ページの指定がない(どのセクションにもない)ときは、Word は空のヘッダー・フッターを出す
      const numbered = partHasPage(inherited.header[type]) || partHasPage(inherited.footer[type]);
      if (numbered) anyPage = true;
      else sectionMissing = true;
    }
    if (sectionMissing) missingSections.push(index);
    const start = pageNumberStart(xml);
    if (!restart && start !== null && (index > 0 || start !== 1)) {
      restart = index === 0 ? 'first' : 'middle';
      restartPage = startPages[index];
    }
  });
  const status = !anyPage ? 'none' : (missingSections.length ? 'missing' : 'ok');
  return {
    status,
    restart,
    restartPage,
    missingSections,
    firstProblemPage: missingSections.length ? startPages[missingSections[0]] : null,
  };
}

// セクションの区切りは、段落の中の w:sectPr(その段落でセクションが終わる)と、本文の最後の w:sectPr。
// 変更履歴の前の設定(w:sectPrChange の中)は今の設定ではないので除く。
// 表のセルとテキストボックスの中の段落の w:sectPr は Word が区切りとして使わないので、表とテキストボックスを除いてから拾う
function sectionProperties(documentXml) {
  const body = documentXml.match(/<w:body\b[^>]*(?<!\/)>([\s\S]*)<\/w:body>/)?.[1] || '';
  const cleaned = removeElements(resolveAlternateContent(body), ['w:tbl', 'w:txbxContent'])
    .replace(/<w:sectPrChange\b[^>]*(?<!\/)>[\s\S]*?<\/w:sectPrChange>/g, '').replace(/<w:sectPrChange\b[^>]*\/>/g, '');
  return [...cleaned.matchAll(/<w:sectPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:sectPr>)/g)].map((match) => match[0]);
}

// 入れ子を数えて、指定した要素を中身ごと取り除く
function removeElements(xml, names) {
  const pattern = new RegExp(`<(/?)(${names.join('|')})\\b[^>]*?(/?)>`, 'g');
  let result = '';
  let depth = 0;
  let cursor = 0;
  for (const match of xml.matchAll(pattern)) {
    const [token, closing, , selfClosing] = match;
    if (selfClosing) {
      if (depth === 0) { result += xml.slice(cursor, match.index); cursor = match.index + token.length; }
      continue;
    }
    if (!closing) {
      if (depth === 0) result += xml.slice(cursor, match.index);
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) cursor = match.index + token.length;
    }
  }
  return depth === 0 ? result + xml.slice(cursor) : result;
}

// 互換のための書き分け(mc:AlternateContent)は、Word と同じく1つの分岐だけを読む。
// 今の Word は mc:Choice を選ぶので最初の mc:Choice を使い、なければ mc:Fallback を使う。入れ子は内側から解く
function resolveAlternateContent(xml) {
  const innermost = /<mc:AlternateContent\b[^>]*>((?:(?!<mc:AlternateContent\b)[\s\S])*?)<\/mc:AlternateContent>/g;
  let current = xml;
  for (let guard = 0; guard < 100 && /<mc:AlternateContent\b/.test(current); guard += 1) {
    // 自己終了の分岐(<mc:Choice …/>)は中身が空の分岐として選ぶ(分岐がないのとは違う)
    const branch = (inner, name) => {
      const match = inner.match(new RegExp(`<mc:${name}\\b[^>]*?(?:\\/>|>([\\s\\S]*?)<\\/mc:${name}>)`));
      return match ? (match[1] ?? '') : null;
    };
    const next = current.replace(innermost, (_, inner) => branch(inner, 'Choice') ?? branch(inner, 'Fallback') ?? '');
    if (next === current) break;
    current = next;
  }
  return current;
}

// 各セクションの始まりの概算ページ(指摘の「p.N付近」に使う)。セクションは w:sectPr を持つ段落の次から始まる
function sectionStartPages(document, count) {
  /** @type {(number | null)[]} */
  const pages = [1];
  for (const paragraph of document.paragraphs || []) {
    if (pages.length >= count) break;
    if (paragraph.parentCellId || !/<w:sectPr\b/.test(paragraph.xml || '')) continue;
    const index = document.paragraphs.indexOf(paragraph);
    const next = document.paragraphs.slice(index + 1).find((candidate) => Number.isInteger(candidate.page));
    pages.push(next?.page ?? null);
  }
  while (pages.length < count) pages.push(null);
  return pages;
}

function referenceId(sectionXml, kind, type) {
  // 属性は名前の全体で読む(接頭辞の付いた別の属性 x:r:id などを読まない。形の確かめと同じ読み方)
  for (const match of sectionXml.matchAll(new RegExp(`<w:${kind}Reference\\b([^>]*?)\\/?>`, 'g'))) {
    const attributes = parseAttributes(match[1]);
    if ((attributes.get('w:type') || 'default') === type) return attributes.get('r:id') || null;
  }
  return null;
}

function titlePageOn(sectionXml) {
  return /<w:titlePg\b(?![^>]*w:val="(?:0|false|off)")/.test(sectionXml);
}

function pageNumberStart(sectionXml) {
  // 開始番号の型は符号付きの整数なので、符号の付いた値も指定として読む
  const value = sectionXml.match(/<w:pgNumType\b[^>]*\bw:start="([+-]?\d+)"/)?.[1];
  return value === undefined ? null : Number(value);
}

// ヘッダー・フッターの中に、最初の語が PAGE のフィールドがあるか(NUMPAGES・PAGEREF・SECTIONPAGES は通しの番号ではない)。
// 複合フィールドの命令文は複数の w:instrText に分かれることがあるので、begin から separate(なければ end)までをつなげて読む
function containsPageField(rawXml) {
  if (!rawXml) return false;
  const xml = resolveAlternateContent(rawXml);
  const isPage = (instruction) => /^PAGE(?![A-Za-z])/i.test(instruction.trim());
  for (const match of xml.matchAll(/<w:fldSimple\b[^>]*\bw:instr="([^"]*)"/g)) if (isPage(decodeXml(match[1]))) return true;
  const stack = [];
  for (const token of xml.matchAll(/<w:fldChar\b[^>]*\bw:fldCharType="(begin|separate|end)"[^>]*\/?>|<w:instrText\b[^>]*(?<!\/)>([\s\S]*?)<\/w:instrText>/g)) {
    if (token[1] === 'begin') stack.push({ instruction: '', open: true });
    else if (token[1] === 'separate' || token[1] === 'end') {
      const field = token[1] === 'end' ? stack.pop() : stack.at(-1);
      if (field?.open && isPage(field.instruction)) return true;
      if (field) field.open = false;
    } else if (token[2] !== undefined) {
      const field = stack.at(-1);
      if (field?.open) field.instruction += decodeXml(token[2]);
    }
  }
  return false;
}

// 関係は、文書を読むときの形の確かめ(lib/docx/docx.js の checkReadableParts)と同じ読み方で読む。読み方が違うと、
// 確かめていない部品をここで読むことになるため。行き先は word/ からの相対か、パッケージの頭からの絶対
function readRelationships(xml) {
  const map = new Map();
  for (const relationship of relationshipsOf(String(xml || ''))) {
    const id = relationship.get('Id');
    const target = relationship.get('Target');
    if (!id || !target || relationship.get('TargetMode') === 'External') continue;
    map.set(id, resolvePartName('word/', target));
  }
  return map;
}

function entryText(entries, name) {
  return entries.get(name)?.data?.toString('utf8') || '';
}

module.exports = { checkPageNumbers, inspectPageNumbers };
