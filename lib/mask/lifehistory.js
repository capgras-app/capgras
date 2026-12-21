'use strict';

// 生育・生活歴を AI へ送らない設定(R5)。本文の節【生育・生活歴】の中身を、送る文で置き換える範囲を決める。
// 範囲は文書の文の上の位置で決める(節の段落で決めると、節の中の表の文が除かれて送る文に残るため)。
// 見出しの語は残し、見出しの直後から次の節の見出し【既往歴】の直前までを置き換える(見出しと同じ段落に続けて書いた文も除く)。
// 範囲を確かに決められないときは止める(推して広げると現病歴まで送られず、狭めると生活歴が送られるため)。

const LIFE_HISTORY_OMITTED = '（利用者の設定により、この節はAIに送信しません）';
const LIFE_HISTORY_MARKER = '【生育・生活歴】';
// 様式で【生育・生活歴】のすぐ次に来る見出し
const NEXT_MARKER = '【既往歴】';
const UNCERTAIN_MESSAGE = '【生育・生活歴】と【既往歴】の見出しが様式どおりに1つずつ並んでいないため、【生育・生活歴】だけを除くことができません。見出しを様式どおりに修正するか、「生育・生活歴を送信する」をオンにしてください。';

// 見出しの字の間の空白(全角を含む)を許す
function headingPattern(marker) {
  return new RegExp([...marker].map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[ \\t　]*'), 'gu');
}

function uncertain() {
  return Object.assign(new Error('LIFE_HISTORY_UNCERTAIN'), { code: 'LIFE_HISTORY_UNCERTAIN', status: 400, publicMessage: UNCERTAIN_MESSAGE });
}

/**
 * 文書の文(report.document.text)の上で、置き換える範囲 { start, end, replacement } を返す。決められなければ止める
 * @param {any} report
 */
function lifeHistoryReplacement(report) {
  const text = String(report?.document?.text || '');
  // 様式の本文の目印(【本文】)の後ろだけを見る(表紙・関係法規欄・注書きに見出しと同じ字があっても数えない)
  const bodyMarker = report?.definition?.body?.start_marker;
  if (!bodyMarker) throw uncertain();
  const bodyStarts = [...text.matchAll(headingPattern(bodyMarker))].map((match) => /** @type {number} */ (match.index) + match[0].length);
  if (bodyStarts.length !== 1) throw uncertain();
  const bodyStart = bodyStarts[0];
  const after = (marker) => [...text.matchAll(headingPattern(marker))].filter((match) => /** @type {number} */ (match.index) >= bodyStart);
  const lifeHeadings = after(LIFE_HISTORY_MARKER);
  if (lifeHeadings.length !== 1) throw uncertain();
  const start = /** @type {number} */ (lifeHeadings[0].index) + lifeHeadings[0][0].length;
  const next = after(NEXT_MARKER).filter((match) => /** @type {number} */ (match.index) >= start);
  if (next.length !== 1) throw uncertain();
  const end = /** @type {number} */ (next[0].index);
  // 間にほかの見出しがあれば、並びが様式と違う(範囲が別の節まで広がる)
  const headings = (report?.definition?.body?.headings || []).map((heading) => heading.marker).filter((marker) => marker && marker !== LIFE_HISTORY_MARKER && marker !== NEXT_MARKER);
  const between = text.slice(start, end);
  if (headings.some((marker) => headingPattern(marker).test(between))) throw uncertain();
  return { start, end, replacement: `\n${LIFE_HISTORY_OMITTED}\n` };
}

module.exports = { LIFE_HISTORY_MARKER, LIFE_HISTORY_OMITTED, NEXT_MARKER, lifeHistoryReplacement };
