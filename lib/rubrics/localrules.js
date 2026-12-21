'use strict';

// 追加ルール(利用者が画面で追加した基準。ファイルは 04_施設ルール_追記.md)の読み書き — D1 層4 / R6。
//
// このファイルはアプリが全面的に生成・解析する。利用者は画面の追記フォームに1行の文を書くだけで、
// rule_id と見出しはアプリが決める。自由記述の Markdown 編集をやめたのは次の2点を
// 構造的に防ぐため:
//   1. rule_id の無い基準 … AI が黙って飛ばすか ID を捏造し、捏造分は根拠未確認へ降格/破棄される
//   2. 独自の ## 見出し … prompt.js のパス振り分けに一致せず、AI へ一度も届かない
// 追加ルールはすべて固定の rule_id(LOCAL_RULE_ID)1つにまとめ、prompt.js は法規・本文の両パスに全文を載せる。
// 以前は「確認する場所」と「観点」(既存の rule_id)を利用者に選ばせていたが、
// AI への指示を書くたびにそこまで考えたくないという利用者の判断でやめた(docs/DESIGN.md 第5節)。
//
// 配布物を差し替えても施設の追記が消えないよう、配布ベースライン(04_施設ルール.md)とは別ファイルに置く。

const LOCAL_RUBRIC_NAME = '04_施設ルール_追記.md';
// ファイル名を層番号へそろえる前の名前。旧版のフォルダーから
// このファイルだけ持ち込まれたときに引き継ぐ(rubricstore の migrateLegacyLocalRules)。
// 配布物には収録しない(lib/distribution/distribution.js)。
const LEGACY_LOCAL_RUBRIC_NAMES = Object.freeze(['07_shisetsu_local.md']);
const LOCAL_RULE_ID = 'SR-LOCAL';
const TITLE = '# 追加ルール(利用者が追加した基準)';
const PREAMBLE = [
  '利用者が追加した基準です。指摘の重要度は「推奨」になります。',
  '編集は、アプリの評価基準の画面の「追加ルール」で行ってください。直接書き換えると形式が崩れ、AIに送信されなくなることがあります。',
].join('\n');
const HEADING = '追加ルール';
// 「追加ルール」へ改名する前の見出し。中身の形は同じなので、そのまま今の一覧として読む。
const PREVIOUS_HEADINGS = Object.freeze(['施設ルール']);
// 場所ごとに見出しを分けていた頃の見出し。その頃の基準も読み戻して1つの一覧へまとめる。
const LEGACY_HEADINGS = Object.freeze(['表記の統一', '表紙', '関係法規', '本文']);

// 追記はプロンプトへそのまま載る。際限なく増やされると実効プロンプトが膨らみ
// 検出精度が落ちる(D14 の背景)ため、件数と長さに上限を設ける。
const MAX_ITEMS = 60;
const MAX_TEXT_LENGTH = 200;

function ruleError(code, message, status = 400) {
  return Object.assign(new Error(code), { code, status, publicMessage: message });
}

// 1行の基準文として成立する形に整える。改行やバッククォートが混ざると
// Markdown の箇条書きが壊れ、rule_id の抽出にも影響するため落とす。
function normalizeText(value) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/`/g, '').trim().replace(/\s{2,}/g, ' ');
  if (!text) throw ruleError('LOCAL_RULE_TEXT_REQUIRED', '追加ルールの内容を入力してください。');
  if (text.length > MAX_TEXT_LENGTH) throw ruleError('LOCAL_RULE_TEXT_TOO_LONG', `追加ルールの内容は${MAX_TEXT_LENGTH}文字以内で入力してください。`);
  return text;
}

function normalizeInput(input = {}) {
  return { text: normalizeText(input.text) };
}

// 生成した Markdown を読み戻す。想定外の行(手で編集された等)は取り込まず捨てる。
// 捨てても元ファイルは serialize で作り直されるため、壊れた行が残り続けることはない。
// 旧形式(場所ごとの見出しと観点の rule_id)の行は、文だけを取り出して引き継ぐ。
function parseLocalRules(text) {
  const items = [];
  /** @type {string|null} */
  let current = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const value = heading[1];
      current = value === HEADING || PREVIOUS_HEADINGS.includes(value) ? 'current' : LEGACY_HEADINGS.includes(value) ? 'legacy' : null;
      continue;
    }
    if (!current) continue;
    const bullet = line.match(/^-\s+`(SR-[A-Z0-9][A-Z0-9-]*)`\s+(.+?)\s*$/);
    if (!bullet) continue;
    if (current === 'current' && bullet[1] !== LOCAL_RULE_ID) continue;
    const entry = bullet[2].trim();
    if (!items.some((item) => item.text === entry)) items.push({ text: entry });
  }
  return items;
}

// 基準の見出しの下にある空でない行のうち、parseLocalRules が基準として読まなかった行の数。
// 旧名のファイルを取り込むとき、これが残っていれば旧ファイルを消さない(手で書き換えた行などを黙って失わないため)
function unreadRuleLines(text) {
  /** @type {string|null} */
  let current = null;
  let count = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const value = heading[1];
      current = value === HEADING || PREVIOUS_HEADINGS.includes(value) ? 'current' : LEGACY_HEADINGS.includes(value) ? 'legacy' : 'unknown';
      continue;
    }
    // 箇条書きの記号によらず、空でない行はすべて見る(「1. 基準」のような番号付きの行も読めない行に数える)
    if (!current || !line.trim()) continue;
    // 様式にない見出し(利用者が足した「## 独自基準」など)の下の行は、parseLocalRules がすべて読み飛ばすので、すべて読めない行に数える
    // (最初の見出しより前の題名・説明は数えない)
    if (current === 'unknown') { count += 1; continue; }
    const bullet = line.match(/^-\s+`(SR-[A-Z0-9][A-Z0-9-]*)`\s+(.+?)\s*$/);
    if (!bullet || (current === 'current' && bullet[1] !== LOCAL_RULE_ID)) count += 1;
  }
  return count;
}

// 項目が1件も無いときは見出しごと落とす。空見出しだけがプロンプトへ載るのを避ける。
function serializeLocalRules(items) {
  const body = items.length
    ? [`## ${HEADING}`, '', ...items.map((item) => `- \`${LOCAL_RULE_ID}\` ${item.text}`)].join('\n')
    : '（追加された基準はまだありません）';
  return `${TITLE}\n\n${PREAMBLE}\n\n${body}\n`;
}

function assertIndex(items, index) {
  const value = Number(index);
  if (!Number.isInteger(value) || value < 0 || value >= items.length) {
    throw ruleError('LOCAL_RULE_NOT_FOUND', '対象の追加ルールが見つかりません。画面を再読み込みしてください。', 404);
  }
  return value;
}

function assertUnique(items, entry, except = -1) {
  if (items.some((item, position) => position !== except && item.text === entry.text)) {
    throw ruleError('LOCAL_RULE_DUPLICATE', '同じ内容の追加ルールがすでにあります。');
  }
}

function addLocalRule(items, input) {
  if (items.length >= MAX_ITEMS) throw ruleError('LOCAL_RULE_TOO_MANY', `追加ルールの上限は${MAX_ITEMS}件です。不要な追加ルールを削除してください。`);
  const entry = normalizeInput(input);
  assertUnique(items, entry);
  // 位置を省くと末尾に足す。削除の「元に戻す」は消す前の位置を渡し、AI へ送る順も元に戻す
  if (input.position === undefined) return [...items, entry];
  const at = input.position;
  if (!Number.isInteger(at) || at < 0 || at > items.length) {
    throw ruleError('LOCAL_RULE_POSITION_INVALID', '削除した追加ルールを元に戻せませんでした。画面を再読み込みして、もう一度追加してください。');
  }
  return [...items.slice(0, at), entry, ...items.slice(at)];
}

function updateLocalRule(items, index, input) {
  const at = assertIndex(items, index);
  const entry = normalizeInput(input);
  assertUnique(items, entry, at);
  return items.map((item, position) => (position === at ? entry : item));
}

function removeLocalRule(items, index) {
  const at = assertIndex(items, index);
  return items.filter((_item, position) => position !== at);
}

// 画面表示用に並び順の位置を添える(編集・削除の対象の指定に使う)。
function describeLocalRules(items) {
  return items.map((item, index) => ({ index, text: item.text }));
}

// 旧名の追記ファイルの基準を現行の基準へ重複なく合わせる(ファイル操作は rubricstore の
// migrateLegacyLocalRules が保存用ロックの中で行う)。上限件数を超えるなら null を返し、
// 呼び出し側はどちらのファイルも変えない。
function mergeLegacyLocalRules(currentText, legacyText) {
  const merged = parseLocalRules(currentText);
  for (const item of parseLocalRules(legacyText)) {
    if (!merged.some((row) => row.text === item.text)) merged.push(item);
  }
  return merged.length > MAX_ITEMS ? null : merged;
}

module.exports = {
  LEGACY_LOCAL_RUBRIC_NAMES,
  LOCAL_RUBRIC_NAME,
  LOCAL_RULE_ID,
  MAX_ITEMS,
  MAX_TEXT_LENGTH,
  addLocalRule,
  unreadRuleLines,
  describeLocalRules,
  mergeLegacyLocalRules,
  parseLocalRules,
  removeLocalRule,
  serializeLocalRules,
  updateLocalRule,
};
