'use strict';

// 隔離・身体的拘束の告示の理由の文(精神保健福祉法130号告示)と、文の中の理由の見分け方

// 様式25(隔離)・様式26(身体的拘束)の告知文書に特有の法定文言アンカー。
// 各理由(ア〜)を認識するための、言い換えられにくい特徴語を型ごとに持つ。
// アンカーの用途は表記ゆれチェックの除外(アンカーを含む文を対象外にする)。clauses は告示の理由の全文で、指摘の例文と
// 下の REASON_CLAUSES の text に使う。理由の文言の確認は、アンカーではなく REASON_CLAUSES で行う。
// 正しい法定要件(精神保健福祉法130号告示)。2026-07 利用者訂正:語尾は「場合」、
// ウは「暴力行為」、エは「急性精神運動興奮」、アは「著しく悪く影響する」。
// アンカーは「暴行/暴力」「急性/急性期」の揺れに影響されない特徴語を用いる。
const LEGAL_REASON = {
  '隔離': {
    form: '隔離の告示の要件',
    clauses: [
      '他の患者との人間関係を著しく損なうおそれがある等、その言動が患者の病状の経過や予後に著しく悪く影響する場合',
      '自殺企図又は自傷行為が切迫している場合',
      '他の患者に対する暴力行為や著しい迷惑行為、器物破損行為が認められ、他の方法ではこれを防ぎきれない場合',
      '急性精神運動興奮等のため、不穏、多動、爆発性などが目立ち、一般の精神病室では医療又は保護を図ることが著しく困難な場合',
      '身体的合併症を有する患者について、検査及び処置等のため、隔離が必要な場合',
    ],
    anchors: ['他の患者との人間関係を著しく損なう', 'その言動が患者の病状の経過や予後', '自殺企図又は自傷行為が切迫', '著しい迷惑行為、器物破損行為', '精神運動興奮', '身体的合併症を有する患者について'],
  },
  '身体的拘束': {
    form: '身体的拘束の告示の要件',
    clauses: [
      '自殺企図又は自傷行為が著しく切迫している場合',
      '多動又は不穏が顕著である場合',
      'ア又はイのほか精神障害のために、そのまま放置すれば患者の生命にまで危険が及ぶおそれがある場合',
    ],
    anchors: ['自殺企図又は自傷行為が著しく切迫', '多動又は不穏が顕著', 'そのまま放置すれば患者の生命にまで危険'],
  },
};
const LEGAL_ANCHORS = Object.values(LEGAL_REASON).flatMap((spec) => spec.anchors);

// 告示の理由ごとの「ほぼそのまま」の目安(一語の目印だけでは、告示の文を抜き出していない理由を
// 通していた)。parts はすべてが書かれていれば告示どおりとみなす部分、keys はどの理由を書いたつもりかを見分ける語。
// 文は上の clauses と同じ告示の文から取り、読点・空白・「など/等」・「おそれ/恐れ」の違いは見ない(reasonKey)。
// 語尾(「場合」「状態」)、「急性」の有無は問わない
const REASON_CLAUSES = {
  '隔離': [
    { label: 'ア', parts: ['他の患者との人間関係を著しく損なうおそれ', '病状の経過や予後に著しく悪く影響'], keys: ['人間関係', '経過や予後'] },
    { label: 'イ', parts: ['自殺企図又は自傷行為が切迫'], keys: ['自殺企図', '自傷行為'] },
    { label: 'ウ', parts: ['他の患者に対する暴力行為や著しい迷惑行為器物破損行為', '他の方法ではこれを防ぎきれない'], keys: ['暴力行為', '迷惑行為', '器物破損'] },
    { label: 'エ', parts: ['精神運動興奮', '不穏多動爆発性等が目立ち', '一般の精神病室では医療又は保護を図ることが著しく困難'], keys: ['精神運動興奮', '不穏', '多動', '爆発性'] },
    { label: 'オ', parts: ['身体的合併症を有する患者', '検査及び処置等のため'], keys: ['身体的合併症', '検査及び処置'] },
  ],
  '身体的拘束': [
    { label: 'ア', parts: ['自殺企図又は自傷行為が著しく切迫'], keys: ['自殺企図', '自傷行為'] },
    { label: 'イ', parts: ['多動又は不穏が顕著'], keys: ['多動', '不穏'] },
    { label: 'ウ', parts: ['精神障害のために', 'そのまま放置すれば患者の生命にまで危険が及ぶおそれ'], keys: ['生命'] },
  ],
};
for (const [type, clauses] of Object.entries(REASON_CLAUSES)) clauses.forEach((clause, index) => { clause.text = LEGAL_REASON[type].clauses[index]; });
function reasonKey(text) {
  return String(text || '').normalize('NFKC').replace(/\s/g, '').replace(/[、,，・]/g, '').replace(/など/g, '等').replace(/恐れ/g, 'おそれ');
}

// 文(の集まり)に、告示どおりに書いた理由(full)と、書こうとしたと読める理由(keyed)
function reasonsIn(type, text) {
  const key = reasonKey(text);
  const clauses = REASON_CLAUSES[type];
  return {
    full: clauses.filter((clause) => clause.parts.every((part) => key.includes(reasonKey(part)))),
    keyed: clauses.filter((clause) => clause.keys.some((word) => key.includes(word))),
    // 部分が最も多く書かれた理由(告示どおりでないときの案内に使う)
    nearest: clauses.map((clause) => ({ clause, hit: clause.parts.filter((part) => key.includes(reasonKey(part))).length + (clause.keys.some((word) => key.includes(word)) ? 0.5 : 0) }))
      .filter((row) => row.hit > 0).sort((a, b) => b.hit - a.hit)[0]?.clause || null,
  };
}
const SENTENCE_BOUNDARIES = '。\n';

// アンカーを含む文(直前の句点/改行の次〜次の句点まで)を、長さを保ったまま
// 〓 に置換する。オフセットが保たれるので引用は元テキストから取り出せる。
function maskLegalWording(text) {
  const src = String(text || '');
  if (!src) return src;
  const mask = new Array(src.length).fill(false);
  for (const anchor of LEGAL_ANCHORS) {
    let index = src.indexOf(anchor);
    while (index >= 0) {
      let start = index;
      while (start > 0 && !SENTENCE_BOUNDARIES.includes(src[start - 1])) start -= 1;
      let end = index + anchor.length;
      while (end < src.length && !SENTENCE_BOUNDARIES.includes(src[end])) end += 1;
      if (end < src.length && src[end] === '。') end += 1;
      for (let i = start; i < end; i += 1) mask[i] = true;
      index = src.indexOf(anchor, index + anchor.length);
    }
  }
  let out = '';
  for (let i = 0; i < src.length; i += 1) out += mask[i] ? '〓' : src[i];
  return out;
}

module.exports = { LEGAL_REASON, reasonKey, reasonsIn, maskLegalWording };
