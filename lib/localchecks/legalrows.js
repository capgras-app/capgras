'use strict';

// 関係法規欄の行・設問・日付の欄を読む部品

const { isoDate, WRITTEN_DATE_PATTERN } = require('../docx/reporttext');
const { admissionTypeOf: normalizeAdmissionType } = require('../docx/reportfacts');
const { definitionOrCurrent } = require('../docx/covermarkers');

// 関係法規欄の設問ごとに行をまとめる(設問文が空の行は、直前の設問の続き。表の見出しの行は除く)
function legalQuestions(section) {
  const questions = [];
  for (const row of section.rows || []) {
    const prompt = String(row.prompt || '').trim();
    if (/^関係法規に定める手続/.test(prompt)) continue;
    if (prompt || !questions.length) questions.push({ prompt, rows: [row] });
    else questions.at(-1).rows.push(row);
  }
  return questions;
}

// 関係法規欄の日付の欄(「2024 6 28」の形)の日付。自由記載の中の「2025年3月1日」は、満了日など出来事の日付でない
// ことがあるので読まない
function cellDates(text) {
  const out = [];
  for (const match of String(text || '').normalize('NFKC').matchAll(DATE_IN_CELL)) {
    const [year, month, day] = match[0].trim().split(/\s+/).map(Number);
    if (year < 1900 || year > 2100) continue;
    const iso = isoDate(year, month, day);
    if (iso) out.push(iso);
  }
  return out;
}

// 欄の1つ目の日付(措置の症状消退の行の判断日)。1つ目が書きかけ(「2024 6」)・実在しない日付なら、2つ目(届出日)を
// 繰り上げずに読まない
function firstCellDate(text) {
  const normalized = String(text || '').normalize('NFKC');
  // 最初の数字が4桁の年でなければ(判断日の年が欠けているなど)読まない
  const at = normalized.search(/\d/);
  if (at < 0 || !/^\d{4}(?!\d)/.test(normalized.slice(at))) return [];
  const match = normalized.slice(at).match(/^\d{4}\s+\d{1,2}\s+\d{1,2}(?!\d)/);
  return match ? cellDates(match[0]) : [];
}

// 様式の定義の follow_ups で in_admission を持つ欄(出来事の日付の欄)から、選んだ選択肢に続く日付を読む
function legalEventDates(report) {
  const out = [];
  for (const section of report.legal || []) {
    if (!section.present) continue;
    for (const rule of section.definition?.follow_ups || []) {
      if (!rule.in_admission) continue;
      if (rule.when) {
        const labels = answerLabels(legalRow(section, rule.table, rule.row));
        if (!rule.when.some((word) => labels.some((label) => label.includes(String(word).normalize('NFKC'))))) continue;
      }
      const rows = rule.rows.map((index) => legalRow(section, rule.table, index));
      if (rows.some((row) => !row)) continue;
      const text = rows.map((row) => row.free_text || '').join('\n');
      out.push({ section, rule, dates: rule.in_admission.dates === 'first' ? firstCellDate(text) : cellDates(text) });
    }
  }
  return out;
}

// 関係法規欄の行(表・行番号)。様式の定義の行番号は空の様式を parseReport で読んで確かめた
function legalRow(section, table, row) {
  return (section.rows || []).find((candidate) => candidate.template_table_index === table && candidate.row_index === row) || null;
}

// コードが引く行の名前(欄 id ごと)。様式の定義の named_rows にこれらがそろっていることを、目印の点検
// (tests/helpers/template-anchors.js)が確かめる。ここにない名前を引くのはコードの誤りなので止める
const LEGAL_ROW_NAMES = Object.freeze({
  legal_iryohogo: Object.freeze(['consent_question', 'consent_relation', 'notice']),
});

// 様式の定義で名前を付けた行(legal_sections の named_rows)。表と行の番号をコードに書かず、様式の改定で行が
// 増減しても定義を直せば済むようにする。名前が定義にないときは止める(別の行を黙って読まないため)。
// 様式の定義の節でないもの(table_indexes を持たない。解析を通らずに作った節・テスト)は、対応する版の定義の同じ節の名前を使う。
// 様式の定義の節は、名前がなければ今の版に戻らずに止める(改定した定義で名前を付け忘れたとき、古い行を読まないため)
function namedLegalRow(section, name) {
  if (!LEGAL_ROW_NAMES[section.id]?.includes(name)) throw new Error(`LEGAL_ROW_NAME_UNKNOWN: ${section.id} ${name}`);
  const own = section.definition?.table_indexes ? section.definition : null;
  const named = (own || definitionOrCurrent(null).legal_sections.find((item) => item.id === section.id))?.named_rows || {};
  const at = named[name];
  if (!at) throw new Error(`LEGAL_ROW_NAME_MISSING: ${section.id} ${name}`);
  return legalRow(section, at.table, at.row);
}
const DATE_IN_CELL = /(?:\d{4})\s+\d{1,2}\s+\d{1,2}(?!\d)/g; // 日付の欄(「2023 6 28」)
function datesIn(text) {
  const normalized = String(text || '').normalize('NFKC');
  return (normalized.match(DATE_IN_CELL) || []).length + (normalized.match(new RegExp(WRITTEN_DATE_PATTERN.source, 'g')) || []).length;
}
function textWithoutDates(text, definition) {
  const normalized = String(text || '').normalize('NFKC').replace(DATE_IN_CELL, '').replace(new RegExp(WRITTEN_DATE_PATTERN.source, 'g'), '');
  return meaningfulText(normalized, definition).replace(/[()（）西暦日付]/g, '');
}

// 選んだ選択肢の「続きの欄」(日付・続柄・経緯・具体的な内容)が空でないか(様式の定義の follow_ups)。
// 今の CL-LEGAL-CHECKBOX-BLANK は設問の行そのものしか見ないので、続きの欄はここで見る
// 様式の説明文がチェックの選択肢のように読み取られたもの(「(該当項目に✓又は具体的な内容を記載)」など)は、記入に数えない
function answerLabels(row) {
  return (row?.checked || []).map((label) => String(label).normalize('NFKC')).filter((label) => !/(?:記載|付ける)\)$|記載する\)$/.test(label));
}

// 様式の定義の ignored_rows(症例として考えない欄。今は医療保護 4-2・4-3 の旧法の欄)を除いた行
function legalRowsInScope(section) {
  const ignored = new Set((section.definition?.ignored_rows || []).flatMap((rule) => rule.rows.map((row) => `${rule.table}:${row}`)));
  return (section.rows || []).filter((row) => !ignored.has(`${row.template_table_index}:${row.row_index}`));
}

// チェックボックス記号・記号類・空白を除いた実質的な記入内容。'☐' だけの欄は未記入扱いにする
function meaningfulText(text, definition) {
  const glyphs = [...(definition?.checkboxes?.checked || []), ...(definition?.checkboxes?.unchecked || []), '・'];
  let out = String(text || '');
  for (const glyph of glyphs) out = out.split(glyph).join('');
  return out.replace(/\s+/g, '');
}

// 時期の条件は、その項目の入院形態(行の admission_type、なければセクションの admission_types)の回ごとに見る。
// from は既定では入院日が境の日以後の回があること。since: "inpatient" の行は、境の日に入院中の回も含める
// (施行日時点入院者を含む設問。措置3、医療保護8)。until は入院日が境の日以前の回があること。
function legalRuleApplies(rule, admissions, definition = {}) {
  const types = rule.admission_type ? [rule.admission_type] : (definition.admission_types || null);
  const relevant = types ? admissions.filter((item) => types.includes(normalizeAdmissionType(item.type))) : admissions;
  if (!relevant.length) return false;
  const starts = relevant.map((item) => item.start).filter(Boolean);
  const reachesFrom = (item) => Boolean(item.start) && (item.start >= rule.from || (rule.since === 'inpatient' && Boolean(item.end) && item.end >= rule.from));
  if (rule.from && !relevant.some(reachesFrom)) return false;
  if (rule.until && !starts.some((date) => date <= rule.until)) return false;
  if (rule.when === 'has_discharge' && !relevant.some((item) => item.end)) return false;
  return true;
}

// 指摘の文で設問を指す言い方(「設問4-1」)。指摘一覧の見出しと Word のコメントの付け先で欄(＜医療保護入院＞など)は
// 分かるので、文では番号だけを言う(設問の頭を引くと語の途中で切れ、長くなるため)。番号を読めない設問は頭を引く
function questionRef(prompt) {
  const text = String(prompt || '').normalize('NFKC').trim();
  const match = text.match(/^(\d{1,2}(?:\s*[-‐−]\s*\d{1,2})?)\s*\./);
  if (match) return `設問${match[1].replace(/\s+/g, '').replace(/[‐−]/g, '-')}`;
  const clean = text.replace(/\s+/g, ' ');
  return `「${clean.length > 35 ? `${clean.slice(0, 35)}…` : clean}」`;
}

module.exports = {
  LEGAL_ROW_NAMES,
  questionRef,
  legalQuestions,
  legalEventDates,
  legalRow,
  namedLegalRow,
  datesIn,
  textWithoutDates,
  answerLabels,
  legalRowsInScope,
  meaningfulText,
  legalRuleApplies,
};
