'use strict';

// Word コメントの文面。
// ここで返すのは平文の行の並び([{ text, muted }])。XML への書き込み(エスケープ・使えない文字の除去・
// muted の行を灰色にする)は lib/export/comment-ooxml.js が行う。

const { quoteCandidates } = require('./comment-anchor');
const { ruleLabel } = require('../findings/rulelabels');

/** @typedef {import('../findings/findings').Finding} Finding */

const SEVERITY_LABELS = Object.freeze({ must: '必須', should: '推奨' });

// 1行目は「【重要度】見出し」から始める。コメント欄は狭く、拾い読みでは1行目の頭しか読まれないため。
// AI の指摘であること・根拠未確認であることは読み飛ばされては困るので、同じ1行目の見出しのすぐあとに添える。
/**
 * @param {Finding} finding
 * @param {(text: string) => string} [unmask]
 */
function formatComment(finding, unmask) {
  const apply = (value) => {
    const text = String(value || '');
    return unmask ? String(unmask(text)) : text;
  };
  const notes = [];
  if (finding.source === 'ai') notes.push('AIの参考意見');
  if ('verify' in finding && finding.verify === true) notes.push('根拠が見つからない');
  const severity = SEVERITY_LABELS[finding.severity] || SEVERITY_LABELS.should;
  const title = `【${severity}】${finding.rule_label || ruleLabel(finding.rule_id)}${notes.length ? `（${notes.join('・')}）` : ''}`;
  const lines = [{ text: title }, { text: apply(finding.message) }];
  const suggestion = apply(finding.suggestion);
  // 改善案がなければ行を出さない(画面の指摘一覧とそろえる)
  if (suggestion.trim()) lines.push({ text: `改善案：${suggestion}` });
  const quotes = quoteCandidates(finding.quote).map((quote) => apply(quote));
  if (quotes.length) lines.push({ text: `該当箇所：${quotes.map((quote) => `「${quote}」`).join('／')}` });
  // 根拠の本文と基準IDは書かず、出典(どの評価基準のどの見出しか)だけを1行残す。根拠の本文は画面の
  // 「根拠・詳細」で見られる。読む順の最後の補足なので灰色にする。
  const source = basisSourceText(finding.basis_source);
  if (source) lines.push({ text: `根拠：${source}`, muted: true });
  return lines;
}

// 画面から送られてくる値なので、文字列だけを短く取り出す
function basisSourceText(source) {
  if (!source || typeof source !== 'object') return '';
  return [source.document, source.section]
    .filter((part) => typeof part === 'string' && part.trim())
    .map((part) => part.trim().slice(0, 80))
    .join(' › ');
}

const SEVERITY_ORDER = Object.freeze(['must', 'should']);

function severityRank(finding) {
  const rank = SEVERITY_ORDER.indexOf(finding.severity);
  return rank === -1 ? SEVERITY_ORDER.length - 1 : rank;
}

// 重なる範囲をまとめた1つのコメントの文面。Word のコメント欄は畳むと2行ほどしか見えないため、
// 1行目に件数と重要度の内訳を置き、2行目から重い順に並べる(畳んだままで、ほかに指摘があることと
// いちばん重い指摘が分かるように)。0件の重要度は狭い欄なので書かない。
function formatCommentGroup(findings, unmask) {
  if (findings.length === 1) return formatComment(findings[0], unmask);
  const sorted = findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => severityRank(a.finding) - severityRank(b.finding) || a.index - b.index)
    .map(({ finding }) => finding);
  const counts = SEVERITY_ORDER
    .map((severity) => [severity, sorted.filter((finding) => SEVERITY_ORDER[severityRank(finding)] === severity).length])
    .filter(([, count]) => count > 0)
    .map(([severity, count]) => `${SEVERITY_LABELS[severity]}${count}`);
  return [
    { text: `指摘 ${sorted.length}件（${counts.join('・')}）` },
    // 1行目のすぐ下は空けない(畳んだ2行目にいちばん重い指摘の見出しを見せるため)。指摘どうしの間だけ空ける
    ...sorted.flatMap((finding, index) => [...(index ? [{ text: '' }] : []), ...formatComment(finding, unmask)]),
  ];
}

module.exports = { formatCommentGroup };
