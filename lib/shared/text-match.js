'use strict';

// 照合のための文の正規化。引用の実在チェック(lib/ai/aivalidate.js)・マスキングの復元(lib/mask/restore.js)・
// Word のコメントの位置決め(lib/export/comment-anchor.js)・同じ指摘をまとめる決まり(finding-merge.js)で同じ物差しを使う。
// 画面も指摘をまとめるのに使うので、サーバーが /text-match.js として配る(lib/shared/browser-scripts.js)。
// DOM にも Node の部品にも触れない純粋な関数だけを置く

(function attach(root) {
  // NFKC にそろえ、空白と句読点・かっこ類を除く
  function normalizeForMatch(text) {
    return String(text || '')
      .normalize('NFKC')
      .replace(/[\s　]+/g, '')
      .replace(/[、。「」『』（）()・:：,.\-—―…〜~%／/]/g, '');
  }

  const api = { normalizeForMatch };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TextMatch = api;
}(typeof window === 'undefined' ? globalThis : window));
