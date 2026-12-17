'use strict';

// 置き換えの実行: 元の文の位置で決めた置き換え({ start, end, replacement })を文へ当てる

function applyMaskOperations(text, operations) {
  let out = String(text);
  // 後ろから当てる。同じ位置では幅のある置き換えを先に当て、幅0の挿入(自動の段落番号)を後にする(挿入をその前に置くため)
  for (const operation of [...operations].sort((a, b) => b.start - a.start || b.end - a.end)) {
    out = out.slice(0, operation.start) + operation.replacement + out.slice(operation.end);
  }
  return out;
}

module.exports = { applyMaskOperations };
