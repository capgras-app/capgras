'use strict';

const crypto = require('node:crypto');

// 利用者が「スキップ」した指摘を、再点検でも同じ指摘として見分けるための鍵。
// 鍵は画面を開いている間だけ画面が持ち、PC には保存しない。中身はハッシュなので、本文はのせない
// (ただし候補が少ない文は照合で推測できうるので、鍵を外へ出さない)。
// - 記載チェック: 確認の ID・箇所・指摘の文(読み取った値を含む確認では、欄を直せば文が変わって鍵も変わる)。
//   値を文に書かず引用だけに出す確認(QUOTE_KEYED_RULES)は引用も加える
// - AI: 判定項目(まとめた点の項目すべて。順は問わない)・箇所・マスキング前のその箇所の文。AI が引用や言い回しを
//   変えても外れず、欄を直したときや別の箇所に出た指摘はもう一度出る。箇所の文がないときは引用で代える。
//   同じ回の結果で、同じ判定項目・同じ箇所の指摘が2件以上あるとき(同じ欄の別の隔離など)は、引用も加えて
//   見分ける(assignAiSkipKeys)。1件をスキップして別の件まで隠さないため。
// rule_id だけで見分けると別の入院・別の隔離の指摘まで隠すので、必ず箇所と文を組み合わせる。
// 全角・半角は区別する(数字の表記の直しを変更として扱う)。空白の違いだけは同じとみなす。
/** @typedef {import('./findings').LocalFinding} LocalFinding */
/** @typedef {import('./findings').AiFinding} AiFinding */

const KEY_PATTERN = /^[0-9a-f]{32}$/;
const MAX_SKIPPED = 2000;

function digest(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

const normalize = (value) => String(value ?? '').replace(/[\s　]+/g, '');
const quotesOf = (finding) => (Array.isArray(finding?.quote) ? finding.quote : [finding?.quote]).map(normalize).filter(Boolean);
const itemsOf = (finding) => [...new Set(String(finding?.rule_id || '').split('、').map((item) => item.trim()).filter(Boolean))].sort();

// 読み取った値を指摘の文に書かず引用の欄だけに出す確認。文が欄を直しても変わらないので、引用も鍵に加える
// (書きかけの日付を直してもまだ書き終えていないとき、指摘が隠れたままにならないように)
const QUOTE_KEYED_RULES = new Set(['CL-DATE-INCOMPLETE']);

/** @param {LocalFinding} finding */
function localSkipKey(finding) {
  const quotes = QUOTE_KEYED_RULES.has(String(finding?.rule_id || '')) ? ['quote', ...quotesOf(finding)] : [];
  return digest(['local', String(finding?.rule_id || ''), String(finding?.section_id || 'document'), normalize(finding?.message), ...quotes]);
}

// withQuotes: 箇所の文があっても引用を加える(同じ回に同じ判定項目・箇所の指摘が並んだとき)
/**
 * @param {AiFinding} finding
 * @param {string} sectionText
 * @param {{withQuotes?: boolean}} [options]
 */
function aiSkipKey(finding, sectionText, { withQuotes = false } = {}) {
  const section = normalize(sectionText);
  const where = section ? ['section', section] : [];
  const quotes = !section || withQuotes ? ['quote', ...quotesOf(finding)] : [];
  return digest(['ai', ...itemsOf(finding), '|', String(finding?.section_id || 'document'), ...where, ...quotes]);
}

// 同じ回の AI の指摘に鍵を付ける。sectionTextOf と unmask はマスキング前の文を返す(マスクの番号の振り直しで
// 鍵が変わらないように。引用も戻す)。同じ鍵になる指摘が2件以上あれば、それらだけ引用を加えた鍵にする
/**
 * @param {AiFinding[]} findings
 * @param {{sectionTextOf?: (finding: AiFinding) => string, unmask?: (text: string) => string}} [options]
 */
function assignAiSkipKeys(findings, { sectionTextOf = () => '', unmask = (text) => text } = {}) {
  const prepared = findings.map((finding) => ({
    finding: { ...finding, quote: (Array.isArray(finding.quote) ? finding.quote : [finding.quote]).filter((quote) => quote != null).map((quote) => unmask(String(quote))) },
    section: unmask(sectionTextOf(finding) || ''),
  }));
  const base = prepared.map(({ finding, section }) => aiSkipKey(finding, section));
  const count = new Map();
  for (const key of base) count.set(key, (count.get(key) || 0) + 1);
  return findings.map((finding, index) => ({
    ...finding,
    skip_key: count.get(base[index]) > 1 ? aiSkipKey(prepared[index].finding, prepared[index].section, { withQuotes: true }) : base[index],
  }));
}

// 画面から届いた鍵の一覧を読む。形の崩れた値は捨てる
function parseSkippedKeys(value) {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.slice(0, MAX_SKIPPED).filter((key) => typeof key === 'string' && KEY_PATTERN.test(key)));
}

function splitSkipped(findings, skippedKeys) {
  const kept = [];
  const skipped = [];
  for (const finding of findings) (finding?.skip_key && skippedKeys.has(finding.skip_key) ? skipped : kept).push(finding);
  return { kept, skipped };
}

module.exports = { aiSkipKey, assignAiSkipKeys, localSkipKey, parseSkippedKeys, splitSkipped };
