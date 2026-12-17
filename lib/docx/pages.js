'use strict';

// 解析した報告書(Report)の中で、段落・欄・引用がどのページにあるかを探す。
// 記載チェックと AI の指摘の両方が使う(どちらか固有の処理ではない)

function pageForUnit(report, internalId) {
  const byId = report.pages?.byId;
  const page = internalId && byId ? byId.get(internalId) : null;
  return Number.isInteger(page) ? page : null;
}

function pageForSection(report, sectionId) {
  const byId = report.pages?.byId;
  if (!byId) return null;
  if (sectionId === 'cover' || sectionId.startsWith('cover')) return 1; // 表紙は1ページ目
  if (sectionId.startsWith('body.')) {
    const id = sectionId.slice(5).split('.')[0];
    const section = report.body.sections[id];
    if (section?.internal_id && byId.has(section.internal_id)) return byId.get(section.internal_id);
    return bodyStartPage(report, byId);
  }
  if (sectionId === 'body' || sectionId === 'document') return bodyStartPage(report, byId);
  const legal = report.legal.find((section) => section.id === sectionId);
  if (legal?.internal_id && byId.has(legal.internal_id)) return byId.get(legal.internal_id);
  return null;
}

// AI の指摘の引用から概算ページを探す。引用は段落をまたぐことがあるので各行で探し、空白・全角半角の違いは無視する。
// 様式の固定の文(☑ 提出した など)はほかの欄にも出るので、欄の見出しの段落から後ろで探す(同じページにある前の欄の文を拾わない)。
// 表紙・文書全体・欄が分からないときは文書の頭から探す。短い引用(F20 など)はほかの所にも出やすいので、探す範囲で1か所だけのときに使う。
// 見つからなければ欄の位置から補う
const QUOTE_LINE_SHORT = 4;
function pageForQuotes(report, quotes, sectionId) {
  const found = foundPageForQuotes(report, quotes, sectionId);
  if (Number.isInteger(found)) return found;
  const id = String(sectionId || 'document');
  // 本文の冒頭の欄は pageForSection では本文の始まりになるので、欄の段落のページで補う
  const topField = report.body?.[BODY_TOP_FIELDS[id.slice(5)]];
  const topPage = id.startsWith('body.') && topField?.internal_id ? pageForUnit(report, topField.internal_id) : null;
  return Number.isInteger(topPage) ? topPage : pageForSection(report, id);
}

// 引用ごとのページ(指摘の pages に使う)。探す範囲で1か所だけに見つかる引用だけを使い、ほかは null にする。
// 欄の位置でも補わない(補うと、引用のない欄の始まりのページが並びに混ざるため)。ありふれた語(「医療保護入院」)や
// 同じ書き出しの文が前にもあると、前の所のページを並びに足してしまうため、長い引用も1か所だけのときに限る
// 引用が改行で段落をまたぐときは、行ごとにページを探す(行が別のページにあると、最初の行のページだけになるため)
function pagesForQuotes(report, quotes, sectionId) {
  return quotes.flatMap((quote) => String(quote || '').split('\n')).map((line) => foundPageForQuotes(report, [line], sectionId, { unique: true }));
}

// 引用が文書の段落に見つかったときだけ、そのページを返す(見つからなければ null)。unique のときは長さによらず1か所だけのときに使う
function foundPageForQuotes(report, quotes, sectionId, { unique = false } = {}) {
  const id = String(sectionId || 'document');
  const paragraphs = report.document?.paragraphs || [];
  const indexOf = (unitId) => (unitId ? paragraphs.findIndex((paragraph) => paragraph.id === unitId || paragraph.parentCellId === unitId) : -1);
  const starts = sectionStartUnits(report, id).map(indexOf).filter((index) => index >= 0);
  const scope = paragraphs.slice(starts.length ? Math.min(...starts) : 0).filter((paragraph) => Number.isInteger(paragraph.page));
  // 「…」は NFKC で「...」になるので、正規化の前に除く
  const key = (text) => String(text || '').replace(/…/g, '').normalize('NFKC').replace(/\s/g, '');
  const lines = (Array.isArray(quotes) ? quotes : [quotes]).flatMap((quote) => String(quote || '').split('\n')).map(key).filter(Boolean);
  for (const line of lines) {
    const found = scope.filter((paragraph) => key(paragraph.text).includes(line));
    if (!found.length) continue;
    // 字数はコードポイントで数え(𠮷 なども1字)、短い引用は段落の数ではなく出てくる回数で1か所かを見る
    const onlyOnce = unique || [...line].length < QUOTE_LINE_SHORT;
    if (!onlyOnce || found.reduce((count, paragraph) => count + countOverlapping(key(paragraph.text), line), 0) === 1) return found[0].page;
  }
  return null;
}

// 重なる一致も数える(「111」の中の「11」は2回)
function countOverlapping(text, part) {
  let count = 0;
  for (let index = text.indexOf(part); index >= 0; index = text.indexOf(part, index + 1)) count += 1;
  return count;
}

// 本文の冒頭の欄(主訴の見出しより前)の段落は本文の節ではなく report.body の欄にある
const BODY_TOP_FIELDS = Object.freeze({ admission_diagnosis: 'admission_diagnosis', final_diagnosis: 'final_diagnosis', patient_age: 'patient_age', character_count: 'declared_count' });

// 探し始める段落(または表のセル)の id の候補。いちばん前のものから探す。表紙・文書全体・欄が分からないときは空(文書の頭から探す)
function sectionStartUnits(report, sectionId) {
  const body = report.body || {};
  if (sectionId === 'body' || sectionId.startsWith('body.')) {
    // 欄の名前は全体で照らす(body.patient_age.value のような分からない名前を patient_age として扱わない)
    const name = sectionId.slice(5);
    if (Object.hasOwn(body.sections || {}, name) && body.sections[name]?.internal_id) return [body.sections[name].internal_id];
    if (Object.hasOwn(BODY_TOP_FIELDS, name) && body[BODY_TOP_FIELDS[name]]?.internal_id) return [body[BODY_TOP_FIELDS[name]].internal_id];
    // 本文全体・分からない本文の欄は、本文の冒頭の欄と本文の見出しのうち、いちばん前にあるものから
    return [...Object.values(BODY_TOP_FIELDS).map((field) => body[field]?.internal_id), ...Object.values(body.sections || {}).map((item) => item?.internal_id)].filter(Boolean);
  }
  return [(report.legal || []).find((section) => section.id === sectionId)?.internal_id].filter(Boolean);
}

function bodyStartPage(report, byId) {
  for (const id of ['chief_complaint', 'present_illness', 'on_admission']) {
    const section = report.body.sections[id];
    if (section?.internal_id && byId.has(section.internal_id)) return byId.get(section.internal_id);
  }
  return null;
}

module.exports = { pageForUnit, pageForSection, pageForQuotes, pagesForQuotes };
