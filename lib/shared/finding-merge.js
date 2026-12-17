'use strict';

// 同じ指摘をまとめる決まり(D13)と、「判断できない」一覧の鍵。
// サーバー(Word に書く指摘)と画面(一覧に出す指摘。サーバーが /finding-merge.js として配り、app-findings.js が window.FindingMerge を使う)の
// 両方で、このファイルだけを使う(写しを置くと、片方だけ直したときに画面と Word で件数・重要度が食い違う)。
// 照合の正規化は text-match.js(画面では先に読む)。DOM にも Node の部品にも触れない純粋な関数だけを置く

(function attach(root) {
  const { normalizeForMatch } = typeof module === 'object' && module.exports ? require('./text-match') : root.TextMatch;

  // 「判断できない」一覧の重なりを除く鍵(点の番号+根拠の文)
  function notAssessableKey(item) {
    return [
      String(item?.rule_id || '').trim().toUpperCase(),
      normalizeForMatch(item?.basis),
    ].join('|');
  }

  const PRIORITY_LAYERS = new Set([1, 2, 3, 4, 5]);
  const SEVERITY_RANK = { should: 1, must: 2 };

  function normalizedQuotes(finding) {
    return (Array.isArray(finding?.quote) ? finding.quote : [finding?.quote])
      .map(normalizeForMatch)
      .filter(Boolean);
  }

  function findingsEquivalent(left, right) {
    if (String(left?.section_id || 'document').trim() !== String(right?.section_id || 'document').trim()) return false;
    if (!normalizeForMatch(left?.message) || normalizeForMatch(left?.message) !== normalizeForMatch(right?.message)) return false;

    const leftQuotes = normalizedQuotes(left);
    const rightQuotes = normalizedQuotes(right);
    if (!leftQuotes.length || !rightQuotes.length) return true;
    return leftQuotes.some((quote) => rightQuotes.includes(quote));
  }

  function findingPriority(finding) {
    const layer = PRIORITY_LAYERS.has(finding?.layer) ? finding.layer : 99;
    return [
      layer,
      finding?.source === 'ai' ? 1 : 0,
      finding?.verify ? 1 : 0,
    ];
  }

  function comparePriority(left, right) {
    const a = findingPriority(left);
    const b = findingPriority(right);
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return a[index] - b[index];
    }
    return 0;
  }

  const rankOf = (finding) => SEVERITY_RANK[finding?.severity] ?? 0;

  // 2つの同じ指摘から残す1件を決める:
  // - 優先の順(層 → 記載チェック → 根拠確認済み)で1件を選ぶ
  // - 記載チェックの指摘が残るときは、重要度を変えない(記載チェックの重要度はアプリの決まりで、画面の記載チェックの欄と合わせる)
  // - 根拠未確認(verify)の指摘は、重要度を上げる元にしない(根拠未確認の必須を推奨に下げる決まり D13 を、まとめで崩さない)
  // - 残る AI の指摘が根拠未確認で、根拠確認済みのもっと重い指摘があれば、確認済みの方を残す
  // - 残る AI の指摘が確認済みで、確認済みのもっと重い指摘があれば、重要度をそれに合わせ、元の重要度を severity_merged_from に残す
  function chooseMerged(existing, finding) {
    const kept = comparePriority(finding, existing) < 0 ? finding : existing;
    if (kept?.source !== 'ai') return kept;
    const confirmed = [existing, finding].filter((item) => item && !item.verify && Object.hasOwn(SEVERITY_RANK, item.severity));
    const heaviest = confirmed.reduce((best, item) => (!best || rankOf(item) > rankOf(best) || (rankOf(item) === rankOf(best) && comparePriority(item, best) < 0) ? item : best), null);
    if (!heaviest || rankOf(heaviest) <= rankOf(kept)) return kept;
    if (kept.verify) return heaviest;
    return { ...kept, severity: heaviest.severity, severity_merged_from: kept.severity ?? null, severity_merge_reason: '同じ指摘をまとめたので、根拠を確かめられた指摘のいちばん重い重要度にした' };
  }

  // 同じ指摘(箇所・指摘の文・引用が同じ)は1件にする。残すのは層の小さい方 → 記載チェック → 根拠確認済みの順で1件だが、
  // 重要度はまとめた指摘のいちばん重いものにする(必須の指摘が推奨の方に負けて軽くならない)。
  // まとめる範囲は広げない(回をまたいで言い方の違う指摘はまとめない。同じ引用・同じ判定項目でも別の不足のことがあるため)
  function mergeFindings(findings) {
    const merged = [];
    for (const finding of Array.isArray(findings) ? findings : []) {
      const index = merged.findIndex((existing) => findingsEquivalent(existing, finding));
      if (index < 0) { merged.push(finding); continue; }
      merged[index] = chooseMerged(merged[index], finding);
    }
    return merged;
  }

  const api = { comparePriority, findingPriority, findingsEquivalent, mergeFindings, normalizedQuotes, notAssessableKey };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FindingMerge = api;
}(typeof window === 'undefined' ? globalThis : window));
