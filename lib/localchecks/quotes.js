'use strict';

// 指摘に添える引用・箇所の名前を作る部品(ページは lib/docx/pages.js)

const { maskLegalWording } = require('./legalreason');
const { pageForUnit } = require('../docx/pages');

// 医師記入範囲から term の出現箇所を前後の文脈付きで抜き出す(最大3件)。
// maskLegal=true のときは隔離・身体的拘束の法定文言を除外して走査する。
// 併せて最初の一致があった記入範囲の概算ページを返す。
// page は最初の引用のページ、pages は引用ごとのページ(分からない所は null)
function findQuotes(report, term, { context = 14, limit = 3, maskLegal = false } = {}) {
  const quotes = [];
  const pages = [];
  let page = null;
  const pattern = term instanceof RegExp ? term : null;
  for (const range of report.diff?.physicianRanges || []) {
    const original = range.text || '';
    // マスクは長さを保持するので、走査はマスク後・引用は元テキストの同一オフセットから行う
    const scanned = maskLegal ? maskLegalWording(original) : original;
    const rangePage = pageForUnit(report, range.internal_id);
    if (pattern) {
      for (const match of scanned.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))) {
        if (page === null) page = rangePage;
        quotes.push(excerpt(original, match.index, match[0].length, context));
        pages.push(rangePage);
        if (quotes.length >= limit) return { quotes, page, pages };
      }
    } else {
      let index = scanned.indexOf(term);
      while (index >= 0) {
        if (page === null) page = rangePage;
        quotes.push(excerpt(original, index, term.length, context));
        pages.push(rangePage);
        if (quotes.length >= limit) return { quotes, page, pages };
        index = scanned.indexOf(term, index + term.length);
      }
    }
  }
  return { quotes, page, pages };
}


function excerpt(text, index, length, context) {
  const start = Math.max(0, index - context);
  const end = Math.min(text.length, index + length + context);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function headingFor(report, id) { return report.definition.body.headings.find((heading) => heading.id === id)?.marker || id; }
function summarize(text) { const clean = String(text).replace(/\s+/g, ' ').trim(); return clean.length > 35 ? `${clean.slice(0, 35)}…` : clean; }
function sectionForText(report, term) { const match = Object.values(report.body.sections).find((section) => section.physician_text?.includes(term)); return match ? `body.${match.id}` : 'document'; }

module.exports = { findQuotes, excerpt, headingFor, summarize, sectionForText };
