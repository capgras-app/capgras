'use strict';

const { coverMarks } = require('./covermarkers');

// 指摘の箇所(section_id)の画面の名前と、文書の上からの順の番号。
// 記載チェックの指摘と AI の指摘の両方に使う(docs/画面/指摘一覧.md)。

// 表紙の欄の表。並びは様式の上から(①〜⑩)で、指摘のまとまりの順にもなる。
// 名前は用途ごとに少しずつ違い、利用者に見える文言なので、そろえずにそのまま持つ:
// - section: 指摘のまとまりの名前(docs/画面/指摘一覧.md)
// - required: 未記入を見る欄(記載チェック CL-COVER-BLANK)の欄の名前。読み取れなかった項目(画面のお知らせ)にも数える。
//   ①申請者氏名・⑦-3・⑧-3 の署名欄は自筆(印刷後に手書き)のため、docx 上は空欄が正常なので入れない
// - unparseable: 読み取れなかった項目の名前が required と違うときだけ書く
// - date: 書き終えていない日付を見る欄(記載チェック CL-DATE-INCOMPLETE)の欄の名前
// - sameAs: 指摘のまとまりを別の欄と同じにする(ICD コードは最終診断名の欄から読む)
// 名前の頭の欄の番号(①・⑦-1 など)は、対応する版の様式の定義から差し込む(mark は番号を引く欄。様式の改定で番号が付け替わるため)
const COVER_FIELD_NAMES = [
  { id: 'case_number', section: '症例番号', required: '症例番号' },
  { id: 'application_date', section: '申請日', required: '申請日', date: '申請日' },
  { id: 'applicant_name', mark: 'applicant_name', section: '申請者氏名' },
  { id: 'final_diagnosis', mark: 'final_diagnosis', section: '最終診断名', required: '最終診断名' },
  { id: 'icd_code', mark: 'final_diagnosis', section: '最終診断名', sameAs: 'final_diagnosis' },
  { id: 'primary_admission_type', mark: 'primary_admission_type', section: '主な評価対象とする入院形態', required: '主な評価対象とする入院形態', unparseable: '入院形態' },
  { id: 'institution', mark: 'institution', section: '医療機関名', required: '医療機関名' },
  { id: 'patient', mark: 'patient', section: '患者情報', required: '患者情報', date: '生年月日' },
  { id: 'admissions', mark: 'admissions', section: '入退院年月日・入院形態', required: '入退院年月日・入院形態', date: '入退院年月日' },
  { id: 'inpatient_care_period', mark: 'inpatient_care_period', section: '担当期間', required: '担当期間', date: '担当期間' },
  { id: 'inpatient_supervisor', mark: 'inpatient_supervisor', section: '指導期間', required: '指導医情報', date: '指導期間' },
  { id: 'inpatient_signature', mark: 'inpatient_signature', section: '指導医の署名' },
  { id: 'outpatient_care_period', mark: 'outpatient_care_period', section: '通院担当期間', date: '通院の担当期間' },
  { id: 'outpatient_supervisor', mark: 'outpatient_supervisor', section: '通院指導期間', date: '指導期間' },
  { id: 'outpatient_signature', mark: 'outpatient_signature', section: '指導医の署名' },
  { id: 'transfer', mark: 'transfer', section: '同一入院形態での転院' },
  { id: 'restraints', mark: 'restraints', section: '行動制限', required: '行動制限' },
];
const COVER_MARKS = coverMarks(null);
const COVER_FIELDS = Object.freeze(COVER_FIELD_NAMES.map(({ mark, ...field }) => {
  const prefix = mark ? COVER_MARKS[mark] : '';
  const named = Object.fromEntries(['required', 'unparseable', 'date'].filter((use) => field[use]).map((use) => [use, `${prefix}${field[use]}`]));
  return Object.freeze({ ...field, ...named, section: `表紙 ${prefix}${field.section}` });
}));

// 用途ごとの [欄の id, 名前] の並び(表の順)
const coverFieldsWith = (use) => Object.freeze(COVER_FIELDS.filter((field) => field[use]).map((field) => Object.freeze([field.id, field[use]])));
const REQUIRED_COVER_FIELDS = coverFieldsWith('required');
const COVER_DATE_FIELDS = coverFieldsWith('date');
const UNPARSEABLE_COVER_LABELS = Object.freeze(Object.fromEntries(COVER_FIELDS.filter((field) => field.required)
  .map((field) => [field.id, field.unparseable || field.required])));

// AI が関係法規欄の箇所を日本語で書いたとき(legal_措置入院 など)の読み替え。Word のコメントの位置決め(lib/export/comments.js)に使う
const LEGAL_SECTION_ALIASES = Object.freeze({ 措置入院: 'legal_sochi', 医療保護入院: 'legal_iryohogo', 応急入院: 'legal_emergency', 任意入院: 'legal_voluntary', 行動制限: 'legal_restraint' });

const SECTION_LABELS = Object.freeze({
  cover: '表紙',
  ...Object.fromEntries(COVER_FIELDS.map((field) => [`cover.${field.id}`, field.section])),
  body: '本文',
  'body.admission_diagnosis': '本文 入院時診断名',
  'body.character_count': '本文 文字数欄',
  'body.final_diagnosis': '本文 最終診断名',
  'body.patient_age': '本文 患者年齢',
  document: '文書全体',
});

function sectionLabel(sectionId, report) {
  if (SECTION_LABELS[sectionId]) return SECTION_LABELS[sectionId];
  // 対応表にない欄でも内部の項目IDは見せず、表紙・本文・文書全体のまとまりの名前にする
  if (sectionId.startsWith('cover.')) return SECTION_LABELS.cover;
  if (sectionId.startsWith('body.')) {
    const heading = report.body.sections[sectionId.slice(5)]?.heading;
    return heading ? `本文 ${heading}` : SECTION_LABELS.body;
  }
  // 関係法規欄の見出し(＜医療保護入院＞など)は本文の見出しと同じ形なので、どの欄かが分かるよう「関係法規」を前に付ける
  const legalHeading = report.legal.find((section) => section.id === sectionId)?.heading;
  return legalHeading ? `関係法規 ${legalHeading}` : SECTION_LABELS.document;
}

// 指摘のまとまりを文書の上から並べるための番号(docs/画面/指摘一覧.md)。
// 表紙(①〜⑩) → 関係法規の欄 → 本文の冒頭の欄(様式での並び) → 本文の見出し → 文書全体の順。
// まとまりは名前で分けるので、同じ名前になる欄(対応表にない表紙の欄=「表紙」など)には同じ番号を付ける
const COVER_ORDER = ['cover', ...COVER_FIELDS.filter((field) => !field.sameAs).map((field) => `cover.${field.id}`)];
const COVER_SAME_AS = Object.fromEntries(COVER_FIELDS.filter((field) => field.sameAs).map((field) => [`cover.${field.id}`, `cover.${field.sameAs}`]));
// 本文の冒頭は 入院時診断名 → 最終診断名 → 性別・年齢 → 文字数欄 の順。性別と本文全体の指摘は「本文」のまとまりで、文字数欄の後ろに置く
const BODY_TOP_ORDER = ['body.admission_diagnosis', 'body.final_diagnosis', 'body.patient_age', 'body.character_count', 'body'];
const SECTION_ORDER_STEP = 100;

function sectionOrder(sectionId, report) {
  const id = String(sectionId || 'document');
  if (COVER_SAME_AS[id]) return sectionOrder(COVER_SAME_AS[id], report);
  if (id === 'cover' || id.startsWith('cover.')) return Math.max(0, COVER_ORDER.indexOf(id));
  const legalIndex = report.legal.findIndex((section) => section.id === id);
  if (legalIndex >= 0) return SECTION_ORDER_STEP + legalIndex;
  const bodyBase = SECTION_ORDER_STEP * 2;
  if (id === 'body' || id.startsWith('body.')) {
    const topIndex = BODY_TOP_ORDER.indexOf(id);
    if (topIndex >= 0) return bodyBase + topIndex;
    const headings = report.definition?.body?.headings?.map((heading) => heading.id) || report.body.order || [];
    const headingIndex = headings.indexOf(id.slice(5));
    // 見出しが分からない本文の欄は「本文」のまとまりになるので、同じ番号にする
    return headingIndex >= 0 && report.body.sections[id.slice(5)]?.heading
      ? bodyBase + BODY_TOP_ORDER.length + headingIndex
      : bodyBase + BODY_TOP_ORDER.indexOf('body');
  }
  return SECTION_ORDER_STEP * 3;
}

// AIの指摘にも、記載チェックと同じまとまりの名前と文書の順の番号を付ける(docs/画面/指摘一覧.md)
function withSection(finding, report) {
  if (!report) return finding;
  const sectionId = String(finding.section_id || 'document');
  return { ...finding, section: sectionLabel(sectionId, report), section_order: sectionOrder(sectionId, report) };
}

module.exports = {
  COVER_DATE_FIELDS,
  COVER_FIELDS,
  LEGAL_SECTION_ALIASES,
  REQUIRED_COVER_FIELDS,
  SECTION_LABELS,
  UNPARSEABLE_COVER_LABELS,
  sectionLabel,
  sectionOrder,
  withSection,
};
