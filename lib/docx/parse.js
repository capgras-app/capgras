'use strict';

const { diffAgainstBlank } = require('./diff');
const { readDocx } = require('./docx');
// 様式の定義・空の様式・版の判定は lib/docx/templates.js が一組で持つ。
// DEFAULT_* は今までどおりここからも出す(記載チェックとテストが読む)
const { DEFAULT_BLANK, DEFAULT_DEFINITION, resolveTemplate } = require('./templates');
const { coverMarkerFromText, duplicatedHeadings, headingIdentifiesField, startsWithCircledMarker } = require('./covermarkers');
const { legalSectionText } = require('./reportfacts');
const { cleanDiagnosis, normalizeWidth, parseDates, WRITTEN_DATE_PATTERN } = require('./reporttext');

// ---- report の形と意味(仕様は docs/REQUIREMENTS.md の D4)
// parseReport は2層を返す: 文書の構造(document: 段落・表・セル・internal_id。lib/docx/docx.js)と、ケースレポートとしての
// 解釈(cover・legal・body)。記載チェック・匿名化・AI 添削の組み立ては解釈を読み、位置が要るもの(匿名化の置き換え・
// Word のコメント)だけが文書の構造を読む。report の値から計算する共通の事実は lib/docx/reportfacts.js にある。
//
// 信頼度(confidence)と、そこから確定してよいこと:
//   'ok'      … 医師の記入を読み取れた。値(value・parsed)を事実として使ってよい
//   '低信頼'  … 表紙の任意の欄(⑧・⑨など)が空か、行ごと消されている。記入がないものとして扱う(関係法規欄の節と版表記の
//               低信頼は意味が違う。それぞれの型の説明を見る)
//   '解析不能' … 必須の欄が空、または空の様式の欄と1対1に対応しない(重複・欠落)。**空欄も解析不能に入る**。
//               値は null。「書かれていない」とも「読めなかった」とも確定せず、条件の判定では「分からない」にする
// ⑥(admissions)は confidence が 'ok' でも complete が false なら、一部の行を読めていない。期間の表と、
// 期間に頼る判定(全期間を把握した前提の記載チェック、時期の条件で AI の判定項目を外すこと)に使わない。
//
/**
 * 表紙・本文の1つの欄。
 * @typedef {object} ReportField
 * @property {*} value 医師が記入した部分(空の様式との差分)を整えた値。欄ごとに型が違う(case_number は数、③ は入院形態の名前)。
 *   読めないときは null
 * @property {'ok'|'低信頼'|'解析不能'} confidence
 * @property {string|null} internal_id 値を取った段落・セルの id(document の中の位置。コメントの位置決めに使う)
 * @property {string} [raw] 欄のセル・段落の文の全体(様式の文を含む。差分ではない)
 * @property {string[]} [dates] raw から読んだ日付(YYYY-MM-DD)。書きかけの日付は入らない
 * @property {string[]} [checked] raw のうち、チェック済みの印(☑ など)の後ろのラベル
 * @property {'ok'|'missing'|'ambiguous'|'absent'} [mapping_status] 空の様式の欄との対応(absent は消してよい欄が行ごと消されている)
 */
/**
 * @typedef {object} ReportCover 表紙(①〜⑩)。すべて ReportField に、欄ごとの読み取りを足したもの
 * @property {ReportField} case_number 症例番号(value は 1〜5 の数)
 * @property {ReportField} application_date 申請日(value は YYYY-MM-DD)
 * @property {ReportField} applicant_name ① 申請者氏名(自筆署名の欄で、docx では空欄が正常)
 * @property {ReportField} final_diagnosis ② 最終診断名(value は診断名の文。ICD コードは icd_code)
 * @property {ReportField} icd_code ② の ICD コード(value は F20 などの大文字)
 * @property {ReportField & {selected: string[]}} primary_admission_type ③(value は1つだけ選ばれたときの '措置入院' か '医療保護入院'。
 *   選ばれていない・両方選ばれているときは 解析不能)
 * @property {ReportField} institution ④ 医療機関名
 * @property {ReportField} patient ⑤ 患者情報(dates[0] が生年月日)
 * @property {ReportField & {parsed: {start: string, end: string|null, type: string}[], complete: boolean, types: string[]}} admissions
 *   ⑥ 入退院年月日と入院形態。parsed は読めた行だけ(end の null は「現在」「継続中」)。complete は記入済みの行がすべて読めたか。
 *   types は日付が未完成の行も含めて書かれていた入院形態
 * @property {ReportField & {parsed: {start: string, end: string}|null}} inpatient_care_period ⑦-1 担当期間(入院日ではない)
 * @property {ReportField & {parsed: {start: string, end: string}|null}} inpatient_supervisor ⑦-2 指導医と指導期間
 * @property {ReportField} inpatient_signature ⑦-3 指導医の署名(空欄が正常)
 * @property {ReportField & {parsed: {start: string, end: string}|null}} [outpatient_care_period] - ⑧-1 通院の期間
 * @property {ReportField & {parsed: {start: string, end: string}|null}} [outpatient_supervisor] - ⑧-2
 * @property {ReportField} [outpatient_signature] - ⑧-3
 * @property {ReportField} transfer ⑨ 同一の入院形態での転院
 * @property {ReportField & {selected: string[], has_restraint: boolean, no_restraint: boolean}} restraints
 *   ⑩ 行動制限。selected は選ばれた種類(有・無を除く)
 */
/**
 * 関係法規欄の節(＜措置入院＞など)。使わない節は消すのが正常なので、present が false でも誤りではない。
 * @typedef {object} ReportLegalSection
 * @property {string} id legal_sochi などの id(テンプレート定義の legal_sections)
 * @property {string} heading 節の見出し
 * @property {boolean} present 見出しが文書にあるか
 * @property {'ok'|'低信頼'|'解析不能'} confidence 見出しと表がそろって見つかれば ok、片方だけなら 低信頼、どちらもなければ 解析不能
 * @property {string|null} internal_id 見出しの段落の id
 * @property {{table_index: number, template_table_index: number, row_index: number, prompt: string, response: string,
 *   internal_id: string|null, checked: string[], free_text: string}[]} rows
 *   表の行。prompt は設問のセル、response は答えのセル(様式の文を含む)、checked はチェック済みの選択肢、
 *   free_text は答えのセルのうち医師が書いた部分
 * @property {string} text 節の文(行ごとの設問と答えのセルの文。様式の文を含む。lib/docx/reportfacts.js の legalSectionText)
 * @property {object} definition テンプレート定義の節(admission_types など)
 */
/**
 * @typedef {object} ReportBodySection 本文の見出しごとの節
 * @property {string} id
 * @property {string} heading 見出しの目印(【現病歴】など)
 * @property {boolean} present 見出しが見つかったか(見つからなければ confidence は '解析不能'、text は空)
 * @property {'ok'|'解析不能'} confidence
 * @property {string|null} internal_id 見出しの段落の id
 * @property {string} text 見出しと同じ段落に続けて書いた文(見出しと様式の注記を除く)と、次の見出しまでの段落の文(様式の注書きを含む)
 * @property {string[]} [paragraph_ids]
 * @property {string} [physician_text] text のうち医師が書いた部分(空の様式との差分)
 */
/**
 * @typedef {object} ReportBody
 * @property {Object<string, ReportBodySection>} sections テンプレート定義の body.headings の id ごと
 * @property {string[]} order 見つかった節の文書の順
 * @property {ReportField} admission_diagnosis 本文冒頭の入院時診断名の主病名(admission_secondary_diagnosis は副病名)
 * @property {ReportField} final_diagnosis 本文冒頭の最終診断名の主病名(final_secondary_diagnosis は副病名)
 * @property {ReportField} declared_count 文字数の欄(value は数)
 * @property {ReportField} patient_age 担当医になった時の年齢(value は数)
 * @property {{present: boolean, checked: boolean, raw: string}} patient_gender 患者の性別の欄(present: 欄の行がある、
 *   checked: チェック済みの印がある)
 */
/**
 * parseReport の戻り値。
 * @typedef {object} Report
 * @property {string} template_id 様式の定義の id(teigi_reiwa7-02 など)
 * @property {ReportField} version 表紙の版表記
 * @property {ReportCover} cover
 * @property {ReportLegalSection[]} legal テンプレート定義の legal_sections の順
 * @property {ReportBody} body
 * @property {{code: string, message: string}[]} warnings
 * @property {*} document 文書の構造(lib/docx/docx.js の readDocx。paragraphs・tables・text など)
 * @property {*} diff 空の様式との差分(lib/docx/diff.js。physicianRanges が医師の書いた範囲)
 * @property {object} definition 様式の定義(templates/teigi_*.json)
 * @property {*} pages
 */

/** @returns {Promise<Report>} */
async function parseReport(input, options = {}) {
  const document = input?.tables ? input : await readDocx(input, options);
  const { definition, blankPath, alternateBlankPaths } = await resolveTemplate(document, options);
  const diff = options.diff || await diffAgainstBlank(document, blankPath, alternateBlankPaths, definition);
  const warnings = [];
  const version = extractVersion(document, definition);
  if (version.confidence !== 'ok' || normalizeWidth(version.value) !== definition.version.expected) {
    warnings.push({ code: 'TEMPLATE_VERSION_UNKNOWN', message: `表紙の様式の版が、対応している版と異なるか、読み取れません（対応している版：${definition.version.expected}）。` });
  }
  const cover = extractCover(document, definition, diff);
  const legal = extractLegal(document, definition, diff);
  const body = { ...extractBody(document, definition, diff), patient_gender: extractPatientGender(document, definition) };
  return { template_id: definition.template_id, version, cover, legal, body, warnings, document, diff, definition, pages: document.pages };
}

// 記載チェック・マスキングの入口は、解析した Report か docx のどちらでも受ける。解析済みならそのまま使い、
// docx なら解析する(同じ文書を2度読まない。解析と、解析結果に対する確認・伏せ字の処理を分けておくため)
/**
 * @param {Report|Buffer|string} input 解析済みの Report か、docx(中身か道)
 * @param {object} [options] parseReport に渡す
 * @returns {Promise<Report>}
 */
async function toReport(input, options = {}) {
  if (isReport(input)) return input;
  return parseReport(input, options);
}

/** @returns {input is Report} */
function isReport(input) { return Boolean(input && typeof input === 'object' && !Buffer.isBuffer(input) && /** @type {any} */ (input).cover); }

function extractVersion(document, definition) {
  const paragraph = document.paragraphs.find((item) => definition.version.markers.every((marker) => normalizeWidth(item.text).includes(normalizeWidth(marker))));
  if (!paragraph) return value(null, '解析不能', null);
  const match = normalizeWidth(paragraph.text).match(/令和\s*(\d+)\s*年\s*(\d+)\s*月版/);
  return match ? value(`令和${Number(match[1])}年${Number(match[2])}月版`, 'ok', paragraph.id) : value(paragraph.text.trim(), '低信頼', paragraph.id);
}

// 表紙の欄は様式の定義(definition.cover.fields)のとおりに作る。ReportCover で必ずあるとした欄が定義に無ければ、
// 欄が欠けたまま記載チェックへ渡さないよう、作り終えた所で止める
const REQUIRED_COVER_FIELDS = Object.freeze([
  'applicant_name', 'final_diagnosis', 'primary_admission_type', 'institution', 'patient', 'admissions',
  'inpatient_care_period', 'inpatient_supervisor', 'inpatient_signature', 'transfer', 'restraints',
]);

/** @returns {ReportCover} */
function extractCover(document, definition, diff) {
  const result = /** @type {ReportCover} */ ({});
  const topParagraphs = document.paragraphs.filter((paragraph) => !paragraph.parentCellId);
  const caseParagraph = topParagraphs.find((paragraph) => normalizeWidth(paragraph.text).includes(definition.cover.case_number_marker));
  const caseMatch = normalizeWidth(caseParagraph?.text || '').match(/第\s*([1-5])\s*症例/);
  result.case_number = value(caseMatch ? Number(caseMatch[1]) : null, caseMatch ? 'ok' : '解析不能', caseParagraph?.id || null);
  const applicationParagraph = topParagraphs.find((paragraph) => normalizeWidth(paragraph.text).includes('申請日'));
  const applicationDates = parseDates(applicationParagraph?.text || '');
  // raw は記載チェックの書き終えていない日付の確認(CL-DATE-INCOMPLETE)が読む
  result.application_date = value(applicationDates[0] || null, applicationDates.length ? 'ok' : '解析不能', applicationParagraph?.id || null, { raw: applicationParagraph?.text || '' });

  // 差分は空様式の表を一度しか割り当てないため、未対応の表も含めて表紙候補を数える。
  const prefix = (cell) => normalizeWidth(cell.text).replace(/\s/g, '').slice(0, 12);
  const coverPrefixes = new Set((diff.blank?.tables[definition.cover.table_index]?.rows || [])
    .flatMap((row) => row.cells).map(prefix).filter((text) => text.length === 12));
  const coverCandidates = document.tables.filter((table) => new Set(table.rows.flatMap((row) => row.cells)
    .map(prefix).filter((text) => coverPrefixes.has(text))).size >= 3);
  const multipleCovers = coverCandidates.length > 1;
  const positionsOf = (fieldDefinition) => fieldDefinition.cells
    || (fieldDefinition.rows || [fieldDefinition.row]).map((row) => ({ row, cell: fieldDefinition.cell }));
  const coverDuplicates = duplicatedHeadings((diff.blank?.tables[definition.cover.table_index]?.rows || []).flatMap((row) => row.cells).map((item) => item.text));
  // 差分の項目対応を値の抽出にも使う。行追加・削除後の固定位置は別の個人情報欄を指しうる。
  const mapPositions = (positions) => positions.map(({ row, cell }) => {
    const baseline = diff.blank?.tables[definition.cover.table_index]?.rows[row]?.cells[cell];
    if (!baseline) return [];
    const ids = (diff.entries || []).filter((entry) => entry.template_internal_id === baseline.id).map((entry) => entry.internal_id);
    const marker = coverMarkerFromText(baseline.text);
    return document.tables.flatMap((item) => item.rows.flatMap((r) => r.cells)).filter((candidate) => {
      if (!ids.includes(candidate.id)) return false;
      const targetMarker = coverMarkerFromText(`${candidate.numberingPrefix || ''}${candidate.text}`);
      // 番号だけがずれた欄(自動の段落番号で ① が ② と表示されるなど)は、見出しの文で同じ欄とする
      // (文字の番号が食い違う欄や、見出しが重なる欄では合わせない。lib/docx/covermarkers.js)
      return !marker || !targetMarker || targetMarker === marker || headingIdentifiesField(candidate, baseline.text, coverDuplicates);
    });
  });
  for (const [fieldName, fieldDefinition] of Object.entries(definition.cover.fields)) {
    const positions = positionsOf(fieldDefinition);
    const mapped = mapPositions(positions);
    let mappingStatus = multipleCovers || mapped.some((matches) => matches.length > 1) ? 'ambiguous'
      : mapped.some((matches) => matches.length !== 1) ? 'missing' : 'ok';
    // 「該当する場合のみ」の欄(⑧・⑨)は、使わないときに行ごと消されることがある。どの行も残っておらず、
    // 欄の目印も見出しの文も文書のどこにもなければ、消された(=記入がない)ものとして扱う。
    // 欄の一部だけ残っている、見出しの文が別の欄へ移っているなどは、記入が伏せられずに残りうるので止める。
    // 記入だけを見出し付きで本文へ移した場合(「署名：…」など)は、表紙が完全なときと同じく、本文の
    // 個人情報の候補として送信前に確認を求める(lib/mask/candidates.js の LABELED_VALUE_PATTERN)。
    if (mappingStatus === 'missing' && fieldDefinition.removable && mapped.every((matches) => !matches.length)
      && !coverFieldRemains(document, positions, definition, diff)) mappingStatus = 'absent';
    const cells = mapped.flat();
    const extra = { mapping_status: mappingStatus, marker: fieldDefinition.marker || null, ...(multipleCovers ? { multiple_covers: true } : {}) };
    if (mappingStatus === 'absent') {
      result[fieldName] = value(null, fieldDefinition.optional ? '低信頼' : '解析不能', null, { raw: '', dates: [], checked: [], ...extra });
      continue;
    }
    if (mappingStatus !== 'ok') {
      result[fieldName] = value(null, '解析不能', null, { raw: '', dates: [], checked: [], ...extra });
      continue;
    }
    const text = cells.map((cell) => cell.text).join('\n');
    const physicianText = cells.flatMap((cell) => diff.physicianRanges.filter((range) => range.internal_id === cell.id).map((range) => range.text)).join(' ').trim();
    const confidence = physicianText ? 'ok' : (fieldDefinition.optional ? '低信頼' : '解析不能');
    result[fieldName] = value(physicianText || null, confidence, cells[0].id, {
      raw: text,
      ...extra,
      dates: parseDates(text),
      checked: checkedLabels(text, definition),
    });
  }
  const missingFields = REQUIRED_COVER_FIELDS.filter((name) => !result[name]);
  if (missingFields.length) throw new Error(`TEMPLATE_DEFINITION_INVALID: 様式の定義に表紙の欄がありません(${missingFields.join(', ')})`);
  const diagnosisRaw = result.final_diagnosis.raw || '';
  // 「F 20」「F20 . 0」のように F・数字・小数点の間に空白を入れて書いても、F20・F20.0 として読む
  const icdMatch = normalizeWidth(diagnosisRaw).match(/\bF ?(\d{2})(?: ?\. ?(\d+))?\b/i);
  const icdCode = icdMatch ? `F${icdMatch[1]}${icdMatch[2] ? `.${icdMatch[2]}` : ''}` : null;
  result.icd_code = value(icdCode, icdCode ? 'ok' : '解析不能', result.final_diagnosis.internal_id);
  const diagnosis = cleanDiagnosis(result.final_diagnosis.value);
  result.final_diagnosis = {
    ...result.final_diagnosis,
    value: diagnosis,
    confidence: diagnosis ? result.final_diagnosis.confidence : '解析不能',
  };
  result.primary_admission_type = selectedAdmission(result.primary_admission_type.raw || '', definition, result.primary_admission_type.internal_id);
  const admissions = parseAdmissionRows(result.admissions.raw || '');
  result.admissions.parsed = admissions.parsed;
  result.admissions.complete = admissions.complete;
  result.admissions.types = admissions.types;
  result.inpatient_care_period.parsed = pairDates(result.inpatient_care_period.dates);
  result.inpatient_supervisor.parsed = pairDates(result.inpatient_supervisor.dates);
  if (result.outpatient_care_period) result.outpatient_care_period.parsed = pairDates(result.outpatient_care_period.dates);
  if (result.outpatient_supervisor) result.outpatient_supervisor.parsed = pairDates(result.outpatient_supervisor.dates);
  result.restraints.selected = selectedRestraints(result.restraints.raw || '', definition);
  result.restraints.has_restraint = (result.restraints.checked || []).some((label) => /^有(?:[・\s）)]|$)/.test(label)) || result.restraints.selected.length > 0;
  result.restraints.no_restraint = (result.restraints.checked || []).some((label) => /^無(?:[・\s）)]|$)/.test(label));
  return result;
}

function extractLegal(document, definition, diff) {
  const headingParagraphs = new Map();
  for (const paragraph of document.paragraphs.filter((item) => !item.parentCellId)) headingParagraphs.set(normalizeWidth(paragraph.text).trim(), paragraph);
  return definition.legal_sections.map((section) => {
    const heading = [...headingParagraphs.entries()].find(([text]) => text.includes(normalizeWidth(section.heading)))?.[1];
    const tables = section.table_indexes.map((templateIndex, position) => {
      const marker = section.table_markers?.[position];
      const table = marker
        ? document.tables.find((candidate) => candidate.rows.some((row) => row.cells.some((cell) => normalizeWidth(cell.text).includes(normalizeWidth(marker)))))
        : document.tables[templateIndex];
      return table ? { table, templateIndex } : null;
    }).filter(Boolean);
    const rows = [];
    for (const { table, templateIndex } of tables) {
      for (const row of table.rows) {
        const prompt = row.cells[0]?.text || '';
        const response = row.cells[1]?.text || '';
        const responseCell = row.cells[1];
        rows.push({
          table_index: table.index,
          template_table_index: templateIndex,
          row_index: row.index,
          prompt,
          response,
          internal_id: responseCell?.id || row.cells[0]?.id || null,
          checked: checkedLabels(response, definition),
          free_text: responseCell ? diff.physicianRanges.filter((range) => range.internal_id === responseCell.id).map((range) => range.text).join(' ').trim() : '',
        });
      }
    }
    return { id: section.id, heading: section.heading, present: Boolean(heading), confidence: heading && tables.length === section.table_indexes.length ? 'ok' : (heading || tables.length ? '低信頼' : '解析不能'), internal_id: heading?.id || null, rows, text: legalSectionText({ rows }), definition: section };
  });
}

function extractBody(document, definition, diff) {
  const allParagraphs = document.paragraphs.filter((paragraph) => !paragraph.parentCellId);
  const bodyStart = allParagraphs.findIndex((paragraph) => normalizeHeading(paragraph.text) === normalizeHeading(definition.body.start_marker));
  const paragraphs = bodyStart >= 0 ? allParagraphs.slice(bodyStart + 1) : allParagraphs;
  const starts = [];
  for (const heading of definition.body.headings) {
    const normalizedMarker = normalizeHeading(heading.marker);
    const index = paragraphs.findIndex((paragraph) => {
      const normalized = normalizeHeading(paragraph.text);
      return normalized === normalizedMarker || normalized.startsWith(normalizedMarker) || (heading.parenthesized && normalized.includes(normalizedMarker) && normalized.length <= normalizedMarker.length + 20);
    });
    starts.push({ ...heading, index, paragraph: index >= 0 ? paragraphs[index] : null });
  }
  const firstHeadingIndex = starts.filter((heading) => heading.index >= 0).sort((a, b) => a.index - b.index)[0]?.index ?? paragraphs.length;
  const bodyHeaderParagraphs = bodyStart >= 0 ? paragraphs.slice(0, firstHeadingIndex) : [];
  const admissionDiagnoses = extractLabeledDiagnosis(bodyHeaderParagraphs, '入院時診断名');
  const finalDiagnoses = extractLabeledDiagnosis(bodyHeaderParagraphs, '最終診断名');
  const sections = {};
  for (const heading of starts) {
    if (heading.index < 0) { sections[heading.id] = { id: heading.id, heading: heading.marker, present: false, confidence: '解析不能', internal_id: null, text: '' }; continue; }
    const nextIndex = starts.filter((candidate) => candidate.index > heading.index).sort((a, b) => a.index - b.index)[0]?.index ?? paragraphs.length;
    const content = paragraphs.slice(heading.index + 1, nextIndex);
    // 見出しと同じ段落に続けて書いた本文(「＜入院前経過＞〇〇で出生し…」)も節の文に入れる。
    // 以前は見出しの次の段落からしか読まず、この書き方の節は空になっていた
    const inline = inlineHeadingText(heading.paragraph, heading, diff);
    const texts = [...(inline ? [inline.text] : []), ...content.map((paragraph) => paragraph.text)];
    const physicianTexts = [
      ...(inline ? inline.physician : []),
      ...content.flatMap((paragraph) => diff.physicianRanges.filter((range) => range.internal_id === paragraph.id).map((range) => range.text)),
    ];
    sections[heading.id] = {
      id: heading.id,
      heading: heading.marker,
      present: true,
      confidence: 'ok',
      internal_id: heading.paragraph.id,
      text: texts.join('\n'),
      paragraph_ids: content.map((paragraph) => paragraph.id),
      physician_text: physicianTexts.join('\n'),
    };
  }
  const countParagraph = paragraphs.find((paragraph) => normalizeWidth(paragraph.text).includes(normalizeWidth(definition.body.declared_count_marker)))
    || paragraphs.slice(0, Math.max(0, starts.find((heading) => heading.id === 'chief_complaint')?.index || 15)).find((paragraph) => /\d+\s*文字/.test(normalizeWidth(paragraph.text)));
  // 「1,500文字」のような桁区切りも読む(指摘の文の数は桁区切りで書くので、それを写した記入を誤って読まないように)。
  // 数字とカンマの並びの途中からは読まない(「1,23,456文字」の末尾だけを拾わず、読み取れないとする)
  const declared = normalizeWidth(countParagraph?.text || '').match(/(?:文字数\s*[:：]\s*)?(?<![\d,])(\d{1,3}(?:,\d{3})+|\d+)\s*文字/)?.[1]?.replace(/,/g, '');
  const ageParagraph = paragraphs.find((paragraph) => normalizeWidth(paragraph.text).includes('担当医になった時の患者の年齢'));
  const age = normalizeWidth(ageParagraph?.text || '').match(/年齢\s*[:：]\s*(\d{1,3})\s*歳/)?.[1];
  return {
    sections,
    order: starts.filter((heading) => heading.index >= 0).sort((a, b) => a.index - b.index).map((heading) => heading.id),
    admission_diagnosis: admissionDiagnoses.primary,
    admission_secondary_diagnosis: admissionDiagnoses.secondary,
    final_diagnosis: finalDiagnoses.primary,
    final_secondary_diagnosis: finalDiagnoses.secondary,
    declared_count: value(declared ? Number(declared) : null, declared ? 'ok' : '解析不能', countParagraph?.id || null),
    patient_age: value(age ? Number(age) : null, age ? 'ok' : '解析不能', ageParagraph?.id || null),
  };
}

// 本文冒頭の「患者の性別」のチェック欄。文書の文の行から探す(様式では段落の中の1行。以前は記載チェックが
// document.text を直接探していた)。
// present: 欄の行がある / checked: その行にチェック済みの印がある(男女のどちらかは見ない)
function extractPatientGender(document, definition) {
  const line = String(document.text || '').split('\n').find((item) => item.includes('患者の性別'));
  if (line === undefined) return { present: false, checked: false, raw: '' };
  const checkedGlyphs = definition.checkboxes?.checked || ['☑', '🗹'];
  return { present: true, checked: checkedGlyphs.some((glyph) => line.includes(glyph)), raw: line };
}

function extractLabeledDiagnosis(paragraphs, label) {
  const labelPattern = new RegExp(`^${escapeRegExp(label)}\\s*[:：]\\s*(?:主病名\\s*[:：]\\s*)?`);
  const paragraphIndex = paragraphs.findIndex((item) => labelPattern.test(normalizeWidth(item.text)));
  const paragraph = paragraphs[paragraphIndex];
  if (!paragraph) {
    return {
      primary: value(null, '解析不能', null),
      secondary: value(null, '解析不能', null, { label_present: false }),
    };
  }
  const raw = normalizeWidth(paragraph.text);
  const diagnosis = raw.replace(labelPattern, '').split(/\s*副病名\s*[:：]/)[0].trim();
  let secondaryParagraph = paragraph;
  let secondaryMatch = raw.match(/\s*副病名\s*[:：]\s*(.*)$/u);
  if (!secondaryMatch) {
    // Wordでは改行が別段落になることがある。直後の非空段落だけを追跡し、
    // 「副病名：」で始まる場合に限って正規の副病名欄として扱う。
    secondaryParagraph = paragraphs.slice(paragraphIndex + 1).find((item) => normalizeWidth(item.text)) || paragraph;
    secondaryMatch = normalizeWidth(secondaryParagraph.text).match(/^副病名\s*[:：]\s*(.*)$/u);
  }
  const secondary = secondaryMatch?.[1]?.trim() || null;
  return {
    primary: value(diagnosis || null, diagnosis ? 'ok' : '解析不能', paragraph.id, { raw: paragraph.text }),
    secondary: value(
      secondary,
      secondary ? 'ok' : '解析不能',
      secondaryMatch ? secondaryParagraph.id : paragraph.id,
      {
        raw: secondaryMatch ? secondaryParagraph.text : paragraph.text,
        label_present: Boolean(secondaryMatch),
      },
    ),
  };
}

function selectedAdmission(text, definition, internalId) {
  const labels = ['措置入院', '医療保護入院'];
  // 上の filter で labels のどれかを含むものだけ残すので、find は必ず見つかる
  const selected = checkedLabels(text, definition).filter((label) => labels.some((candidate) => label.includes(candidate))).map((label) => /** @type {string} */ (labels.find((candidate) => label.includes(candidate))));
  return value(selected.length === 1 ? selected[0] : null, selected.length === 1 ? 'ok' : '解析不能', internalId, { raw: text, selected });
}

function checkedLabels(text, definition) {
  const checked = new Set(definition.checkboxes.checked);
  const allSymbols = [...definition.checkboxes.checked, ...definition.checkboxes.unchecked];
  const symbols = allSymbols.map(escapeRegExp).join('|');
  // ラベル部分は次のチェック記号(定義由来)まで。字形を定義に追加したとき取りこぼさないよう動的に組み立てる
  const pattern = new RegExp(`(${symbols})\\s*([^${allSymbols.map(escapeRegExp).join('')}\\n]{1,80})`, 'gu');
  const result = [];
  for (const match of text.matchAll(pattern)) if (checked.has(match[1])) result.push(match[2].trim());
  return result;
}

function selectedRestraints(text, definition) {
  const labels = checkedLabels(text, definition);
  return labels.filter((label) => !/^(?:有|無)/.test(label));
}

function parseAdmissionRows(text) {
  // 入院形態の括弧までを1回として読む。壊れた日付を捨ててから全欄の日付を組み直さない。
  // 見出しと同じ行の記入を消さず、既知の見出しと注記番号だけを取り除く。
  const raw = String(text || '').normalize('NFKC').replace(/^\s*(?:6[.、]?\s*)?当該症例の入院形態に係る入退院年月日\s*(?:\(※\s*2\))?/, '');
  const parsed = [];
  const types = new Set();
  let complete = true;
  let end = 0;
  const hasEntry = (value) => Boolean(value.replace(/西暦|年|月|日|[\s()~～〜]/g, ''));
  for (const match of raw.matchAll(/([\s\S]*?)\(\s*入院形態\s*:\s*([^)]*)\)/g)) {
    end = match.index + match[0].length;
    const period = match[1].trim();
    const type = match[2].trim();
    if (type) types.add(type); // 日付が未完成でも、書かれた形態は保持する。
    if (!type && !hasEntry(period)) continue; // 未使用の空の様式行
    const parts = period.split(/[~～〜]/);
    const startDates = parseDates(parts[0]);
    const endDates = parseDates(parts[1] || '');
    const ongoing = /^(?:現在|継続中|入院中)$/.test((parts[1] || '').trim());
    const dateOnly = (part) => !part.replace(WRITTEN_DATE_PATTERN, '').replace(/\(\s*西暦\s*\)|\s/g, '');
    const valid = parts.length === 2 && type && startDates.length === 1 && dateOnly(parts[0])
      && ((endDates.length === 1 && dateOnly(parts[1])) || ongoing);
    if (!valid) { complete = false; continue; }
    parsed.push({ start: startDates[0], end: ongoing ? null : endDates[0], type });
  }
  if (hasEntry(raw.slice(end))) complete = false;
  return { parsed, complete, types: [...types] };
}

function normalizeHeading(text) {
  return normalizeWidth(text).replace(/[()（）]/g, '').replace(/必要に応じて記載/g, '');
}

// 見出しの段落で、見出しの後ろに続けて書いた本文。見出しが段落の先頭にないとき(括弧書きの見出しを含みで見つけたとき)と、
// 後ろに何も書いていないときは null。見出しの語のあとの「（必要に応じて記載）」は様式の注記なので除く。
// physician は医師が書いた範囲のうち見出しより後ろの部分(差分で見出しまで範囲に入ることがあるので切る)
function inlineHeadingText(paragraph, heading, diff) {
  const raw = String(paragraph?.text || '');
  const marker = normalizeHeading(heading.marker);
  // 見出しとみなせる最も長い先頭(「（【考察】必要に応じて記載）」の括弧と注記まで含める)。括弧の対がそろわない先頭は
  // 見出しにしない(「＜入院時の状況＞（家族同伴）…」の開き括弧は本文)
  let end = -1;
  for (let k = 1; k <= Math.min(raw.length, marker.length + 40); k += 1) {
    const prefix = raw.slice(0, k);
    const open = (prefix.match(/[（(]/g) || []).length;
    const close = (prefix.match(/[）)]/g) || []).length;
    if (open === close && normalizeHeading(prefix) === marker) end = k;
  }
  if (end < 0) return null;
  const note = raw.slice(end).match(/^\s*[（(]\s*必要に応じて記載\s*[）)]/);
  if (note) end += note[0].length;
  const rest = raw.slice(end);
  const lead = rest.length - rest.trimStart().length;
  const text = rest.trim();
  if (!text) return null;
  const from = end + lead;
  const physician = diff.physicianRanges
    .filter((range) => range.internal_id === paragraph.id && Number.isInteger(range.end) && range.end > from)
    .map((range) => (Number.isInteger(range.start) && range.start < from ? raw.slice(from, range.end) : range.text))
    .filter((value) => value.trim());
  return { text, physician };
}

function pairDates(dates = []) { return dates.length >= 2 ? { start: dates[0], end: dates[1] } : null; }
// 消してよい表紙の欄(⑧・⑨)が、文書のどこかに残っていないか。残っていれば、対応づけに失敗しただけで
// 記入があるかもしれないので「消された」とはみなさない。見るのは目印のある行(⑧－２など)だけで、
// 目印のない続きの行(指導期間)は ⑦ にも同じ文があるので見ない。
// 見出しは1行目の先頭24文字で比べる(⑦－３と⑧－３は「指導期間に指導を行った精神保健指定医署名」まで同じで、
// ⑧－３だけ後ろに「（※５）」が付く)。
function coverFieldRemains(document, positions, definition, diff) {
  const flat = (text) => String(text || '').normalize('NFKC').replace(/[\s☐☑☒■□✓✔]/g, '');
  // 見出しは1行目だけを使う(2行目の「指定医番号：」などは、移したときに付いてこないことがある)
  const label = (text) => flat(String(text || '').split('\n')[0]).replace(/^\d+(?:-\d)?/, '').slice(0, 24);
  // 本文の表(空の様式の本文の表と対応した表)には「９．病院において…」のような番号の項目があるので、
  // そこでは目印を見ず、見出しの文だけを探す。
  const templateOf = new Map((diff.entries || []).map((entry) => [entry.internal_id, entry.template_internal_id]));
  const coverIds = new Set((diff.blank?.tables[definition.cover.table_index]?.rows || []).flatMap((row) => row.cells).map((item) => item.id));
  const bodyIds = new Set((diff.blank?.tables || []).filter((_, index) => index !== definition.cover.table_index)
    .flatMap((table) => table.rows.flatMap((row) => row.cells)).map((item) => item.id));
  const isBodyTable = (table) => {
    const ids = table.rows.flatMap((row) => row.cells).map((item) => templateOf.get(item.id)).filter(Boolean);
    return ids.some((id) => bodyIds.has(id)) && !ids.some((id) => coverIds.has(id));
  };
  const items = [
    ...(document.tables || []).flatMap((table) => table.rows.flatMap((row) => row.cells).map((item) => ({ item, markable: !isBodyTable(table) }))),
    ...(document.paragraphs || []).filter((paragraph) => !paragraph.parentCellId).map((item) => ({ item, markable: startsWithCircledMarker(item.text) })),
  ].map(({ item, markable }) => ({ marker: markable ? coverMarkerFromText(`${item.numberingPrefix || ''}${item.text || ''}`) : null, text: flat(item.text) }));
  return positions.some(({ row, cell }) => {
    const baseline = diff.blank?.tables[definition.cover.table_index]?.rows[row]?.cells[cell];
    const marker = coverMarkerFromText(baseline?.text);
    if (!marker) return false;
    const heading = label(baseline.text);
    return items.some((item) => item.marker === marker || (heading.length >= 12 && item.text.includes(heading)));
  });
}

/**
 * @template {object} [T={}]
 * @param {*} rawValue
 * @param {ReportField['confidence']} confidence
 * @param {string|null} internalId
 * @param {T} [extras]
 * @returns {ReportField & T}
 */
function value(rawValue, confidence, internalId, extras = /** @type {T} */ ({})) { return { value: rawValue, confidence, internal_id: internalId, ...extras }; }
function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

module.exports = {
  DEFAULT_BLANK, DEFAULT_DEFINITION, parseAdmissionRows, parseReport, toReport,
};
