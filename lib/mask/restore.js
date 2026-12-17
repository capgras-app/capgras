'use strict';

// 復元: AI の返事の伏せ字・記号を、手元に残した対応表で元の文へ戻す。対応表は buildMask が作り、PC の外へは出さない

const { DATE_TOKEN, unmaskDates } = require('./maskdates');
const { unmaskRelativeYears } = require('./maskyears');
const { normalizeForMatch } = require('../shared/text-match');

// 伏せ字・記号ごとに戻す。表(Map)は buildMask があとから足すことがあるので、写さずにそのまま持つ
/**
 * @param {{ entries: Array<{ token: string, value: string }>, dateRestore: Map<string, { value: string, full: boolean }>, dateIso: string|null, writtenDateTokens: Set<string>,
 *   admissionYear: number|null, hiddenYears: Map<number, string>, kinshipRestore: Map<string, string> }} tables
 */
function createUnmask({ entries, dateRestore, dateIso, writtenDateTokens, admissionYear, hiddenYears, kinshipRestore }) {
  // 長い伏せ字から戻す(「〔性別1〕」を先に戻すと、それを含む伏せ字「〔性別1〕学院」が戻らなくなるため)
  const unmaskOrder = [...entries].sort((a, b) => b.token.length - a.token.length);
  return (text) => {
    let out = unmaskDates(String(text ?? ''), dateRestore, dateIso, writtenDateTokens);
    // 日付の戻しで戻らなかった年つきの記号(医師が書いた「X年Y月Z日」・暦にない「X-1年Y+13月」)は、年の部分だけ実の年に
    // 戻すと記号と実の年の混ざった字になるので、年も戻さない
    const kept = [];
    if (admissionYear) {
      out = out.replace(new RegExp(DATE_TOKEN.source, 'gu'), (token) => {
        if (!token.startsWith('X')) return token;
        kept.push(token);
        return `\u{F0000}${kept.length - 1}\u{F0001}`;
      });
    }
    if (admissionYear) {
      out = unmaskRelativeYears(out, admissionYear);
      // 守った記号を戻す(AI の文にもとからこの字があっても、守った数の外の番号は字のまま残す)
      if (kept.length) out = out.replace(/\u{F0000}(\d+)\u{F0001}/gu, (whole, index) => kept[Number(index)] ?? whole);
    } else {
      for (const [year, token] of hiddenYears) out = out.split(token).join(`${year}年`);
    }
    for (const entry of unmaskOrder) out = out.split(entry.token).join(entry.value);
    for (const [token, value] of kinshipRestore) out = out.split(token).join(value);
    return out;
  };
}

// AI の引用を元の文書の文へ戻す。送った文書の文(置き換えのあと)で引用を探し、置き換えの対応で元の文の範囲を切り出す
// (同じ日付を別の書き方で書いた所も、文書の書き方のまま戻る)。見つからなければ記号ごとに戻す
// scope は引用の箇所の文(送った形。aiSectionContext の節の文)。文書の中にあれば、まずその範囲で探す(同じ送る文が
// 2か所にあるとき、指摘の箇所でないほうの書き方に戻さないため)
/**
 * @param {{ documentText: string, documentOperations: () => Array<{ start: number, end: number, replacement: string }>, unmask: (text: string) => string }} source
 */
function createQuoteRestorer({ documentText, documentOperations, unmask }) {
  /** @type {{ masked: string, from: number[], to: number[], compact?: { text: string, at: number[] } }|null} */
  let quoteMap = null;
  return (quote, scope = '') => {
    const text = String(quote ?? '');
    if (!text || !documentText) return unmask(text);
    if (!quoteMap) {
      let masked = '';
      const from = [];
      const to = [];
      let cursor = 0;
      for (const operation of documentOperations()) {
        if (operation.start < cursor) continue;
        for (let at = cursor; at < operation.start; at += 1) { masked += documentText[at]; from.push(at); to.push(at + 1); }
        // 位置は UTF-16 の単位でそろえる(indexOf の位置と合わせるため)
        for (let index = 0; index < operation.replacement.length; index += 1) { masked += operation.replacement[index]; from.push(operation.start); to.push(operation.end); }
        cursor = operation.end;
      }
      for (let at = cursor; at < documentText.length; at += 1) { masked += documentText[at]; from.push(at); to.push(at + 1); }
      quoteMap = { masked, from, to };
    }
    const current = quoteMap;
    const scopeAt = scope ? quoteMap.masked.indexOf(String(scope)) : -1;
    const scopeEnd = scopeAt + String(scope).length;
    const slice = (start, end) => documentText.slice(current.from[start], current.to[end]);
    // 完全一致がなければ、引用の確認(lib/ai/aivalidate.js)と同じ正規化(空白・句読点を除き NFKC)で探す
    // (AI が空白を詰めた引用も、確認では実在とされるため、元の文の範囲へ戻す)。文書の側も引用の側も1字ずつ正規化して
    // そろえる(まとめて正規化すると、半角カナの濁点などの結び方が両側で変わり一致しなくなるため)。さらに分解した形(NFD)に
    // そろえ、全角の「ガ」と半角の「ｶﾞ」(1字ずつでは「カ」と結合用の濁点)を同じ並びにする
    const fold = (char) => normalizeForMatch(char).normalize('NFD');
    if (!quoteMap.compact) {
      let compact = '';
      const at_ = [];
      for (let index = 0; index < quoteMap.masked.length; index += 1) {
        for (const char of fold(quoteMap.masked[index])) { compact += char; at_.push(index); }
      }
      quoteMap.compact = { text: compact, at: at_ };
    }
    const needle = [...text].map(fold).join('');
    const { text: compact, at: positions } = quoteMap.compact;
    const exact = (from) => {
      const found = current.masked.indexOf(text, from);
      return found >= 0 ? { start: found, end: found + text.length - 1 } : null;
    };
    const normalized = (from) => {
      if (needle.length < 2) return null;
      const start = positions.findIndex((position) => position >= from);
      const found = start >= 0 ? compact.indexOf(needle, start) : -1;
      return found >= 0 ? { start: positions[found], end: positions[found + needle.length - 1] } : null;
    };
    const inside = (hit) => hit && hit.start >= scopeAt && hit.end < scopeEnd;
    // 探す順: 指摘の箇所の中で完全一致 → 箇所の中で正規化した一致 → 文書全体で完全一致 → 全体で正規化した一致
    // (ほかの節の完全一致より、指摘の箇所の中の一致を先にする)
    const scoped = scopeAt >= 0 ? [exact(scopeAt), normalized(scopeAt)].find(inside) : null;
    const hit = scoped || exact(0) || normalized(0);
    return hit ? slice(hit.start, hit.end) : unmask(text);
  };
}

module.exports = { createQuoteRestorer, createUnmask };
