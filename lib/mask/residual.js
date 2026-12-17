'use strict';

// 残存検査: 伏せたあとの文に、表紙から読んだ実値(表記ゆれを含む)が残っていないかを見る。送る前の最後の関所(lib/ai/prompt.js)が使う

/** @param {Array<{ kind: string, pattern: RegExp }>} ordered 実値ごとの照合の正規表現(長い実値から) */
function createKnownValueCheck(ordered) {
  return (text, { excludeKinds = [] } = {}) => {
    const source = String(text ?? '');
    return ordered.some((entry) => {
      if (excludeKinds.includes(entry.kind)) return false;
      // 元の実値と正規化後の文字列も検査し、置換処理の見逃しを補う。
      const matches = (text) => {
        entry.pattern.lastIndex = 0;
        const found = entry.pattern.test(text);
        entry.pattern.lastIndex = 0;
        return found;
      };
      return matches(source) || matches(source.normalize('NFKC'));
    });
  };
}

module.exports = { createKnownValueCheck };
