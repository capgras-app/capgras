'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { APP_NAME } = require('../shared/app-name');

// 知っている様式の版の一覧。対応する版は1つだけ(CURRENT_TEMPLATE_ID)で、ほかの版は見分けて断るためだけに持つ
// (2つの版を同時には扱わない)。対応する版は、様式の定義(definitionPath)・空の様式(blankPath)を一組で持つ。
// 新しい版に対応するときは、ここに一組を足して CURRENT_TEMPLATE_ID をその id にする。前の版は断る側に回る
// (手順は開発の手引きの「様式・評価基準の改定に対応する」)
const TEMPLATES = [
  {
    id: 'reiwa7-02',
    version: '令和7年2月版',
    definitionPath: path.join(__dirname, '..', '..', 'templates', 'teigi_reiwa7-02.json'),
    blankPath: path.join(__dirname, '..', '..', 'templates', 'blank_reiwa7-02.docx'),
    // 同じ版の前の掲載。厚労省が同じ番号のまま文言を直して掲載し直した(関係法規の12－２の「（市町村長から同意を得た場合、その」が
    // 上の行へ移った、隔離の注書きのエ「急性期精神運動興奮等」を告示と同じ「急性精神運動興奮等」に直した、など)。
    // 前の掲載から書いたレポートで、移っただけの様式の文を記入と見なさないために使う(lib/docx/diff.js の diffAgainstBlank)
    alternateBlankPaths: [path.join(__dirname, '..', '..', 'templates', 'blank_reiwa7-02_old.docx')],
  },
  { id: 'reiwa6-04', version: '令和6年4月版' },
];
const CURRENT_TEMPLATE_ID = 'reiwa7-02';
const CURRENT_TEMPLATE = /** @type {typeof TEMPLATES[number]} */ (TEMPLATES.find((item) => item.id === CURRENT_TEMPLATE_ID));

// 版の表記がない文書と、利用者が定義だけを渡したときに使う版(対応する版)
const DEFAULT_DEFINITION = /** @type {string} */ (CURRENT_TEMPLATE.definitionPath);
const DEFAULT_BLANK = /** @type {string} */ (CURRENT_TEMPLATE.blankPath);

// 版の判定。表紙の版表記は「【表紙】」と「令和○年○月版」が別の段落に分かれることがあるため、
// 表内も含む全段落をつなげて探す。表紙の表が令和6年4月版の形なら、版表記より表の形を優先する
// (版表記を書き足すだけで手順①の令和6年版の拒否を迂回させないため)。
// 判定が矛盾するとき(版表記が複数ある、表の形と版表記が食い違う)は CONFLICT を返す。
const CONFLICT = Object.freeze({ id: 'conflict' });
const UNKNOWN = Object.freeze({ id: 'unknown' });
function detectTemplate(document) {
  const head = (document.paragraphs || []).map((paragraph) => paragraph.text).join('');
  const versions = [...new Set([...String(head).normalize('NFKC').replace(/\s+/g, '').matchAll(/令和(\d+)年(\d+)月版/g)]
    .map((match) => '令和' + Number(match[1]) + '年' + Number(match[2]) + '月版'))];
  const reiwa6 = /** @type {typeof TEMPLATES[number]} */ (TEMPLATES.find((item) => item.id === 'reiwa6-04'));
  if (looksLikeReiwa6Cover(document)) return versions.every((version) => version === reiwa6.version) ? reiwa6 : CONFLICT;
  if (versions.length > 1) return CONFLICT;
  // 知らない版の表記がある文書は、表の形が似ていても対応外として扱う
  if (versions.length === 1) return TEMPLATES.find((item) => item.version === versions[0]) || UNKNOWN;
  return null;
}

// 令和6年4月版の表紙の表: ⑧が行動制限、⑩が指導医(令和7年2月版は⑧が通院、⑩が行動制限)。
// 行の追加・削除があっても見分けられるよう、行数ではなく行の見出しで判定する。NFKC で丸数字は数字になる(⑧→8)。
function looksLikeReiwa6Cover(document) {
  const rows = document.tables?.[0]?.rows || [];
  const texts = rows.map((row) => (row.cells || []).map((cell) => cell.text).join('').normalize('NFKC').replace(/\s+/g, ''));
  return texts.some((text) => /^8行動制限/.test(text)) && texts.some((text) => /^10指導を行った精神保健指定医/.test(text));
}

/**
 * 文書の版を判定し、解析に使う様式の定義と空の様式の場所を一組で返す(lib/docx/parse.js の parseReport から呼ぶ)。
 * - 知らない版・令和6年4月版・判定が矛盾する文書は断る。ただし定義を渡されたとき(テスト・道具)は断らない
 * - 空の様式は、渡されたもの → 定義の template_id に合う版のもの → 既定の版のもの、の順に選ぶ
 */
async function resolveTemplate(document, options = {}) {
  const detected = detectTemplate(document);
  if (detected === UNKNOWN && !options.definition && !options.definitionPath) throw unsupportedTemplateError();
  if (detected === CONFLICT && !options.definition && !options.definitionPath) throw unsupportedTemplateError('', true);
  // 対応する版のほかは、知っている版でも断る(新しい版に対応したあとの前の版も)
  if (!options.definition && !options.definitionPath && detected?.id && detected.id !== CURRENT_TEMPLATE_ID) throw unsupportedTemplateError('version' in detected ? detected.version : '');
  const definition = options.definition || JSON.parse(await fs.readFile(options.definitionPath || DEFAULT_DEFINITION, 'utf8'));
  const matching = TEMPLATES.find((item) => definition.template_id === 'teigi_' + item.id);
  // 空の様式を渡されたとき(テスト・道具)は、その1つとだけ比べる
  const template = options.blankPath ? null : (matching || CURRENT_TEMPLATE);
  return { definition, blankPath: options.blankPath || template?.blankPath || DEFAULT_BLANK, alternateBlankPaths: template?.alternateBlankPaths || [] };
}

// legacy は断る版の名前(知っている前の版のとき)。文は1行目が起きたこと、2行目から次にすること(画面で改行する)。
// 知らない版は新しい様式のことが多いので、アプリをアップデートする案内も添える
function unsupportedTemplateError(legacy = '', conflict = false) {
  const current = CURRENT_TEMPLATE.version;
  const publicMessage = conflict
    ? `様式の版の表記が2つ以上あるか、表紙と一致しないため、版を特定できません。\n${current}の様式で作成したレポートを選択してください。`
    : legacy
    ? `${legacy}の様式は読み込めません。\n${current}の様式で作成したレポートを選択してください。`
    : `この様式の版は読み込めません。\n${current}の様式で作成したレポートを選択してください。\n様式が新しくなっている場合は、${APP_NAME}をアップデートしてください。`;
  return Object.assign(new Error('UNSUPPORTED_TEMPLATE_VERSION'), { code: 'UNSUPPORTED_TEMPLATE_VERSION', status: 400, publicMessage });
}

module.exports = { CONFLICT, CURRENT_TEMPLATE, DEFAULT_BLANK, DEFAULT_DEFINITION, UNKNOWN, TEMPLATES, detectTemplate, resolveTemplate, unsupportedTemplateError };
