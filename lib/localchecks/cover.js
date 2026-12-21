'use strict';

// 表紙の記載チェック(版・項目番号・未記入・診断名とICD・診療期間の条件・通院・指導医・転院)

const { cleanDiagnosis } = require('../docx/reporttext');
const { admissionTypeOf: normalizeAdmissionType, isIsoDate } = require('../docx/reportfacts');
const { coverMarkerFromText, coverMarks } = require('../docx/covermarkers');
const { add, withBasis } = require('./issues');
const { addDaysIso, addMonthsIso, subtractYears } = require('../docx/datemath');
const { summarize } = require('./quotes');
const { admissionsFullyRead, isBlankValue, latestCareEnd } = require('./coverfields');
const { REQUIRED_COVER_FIELDS } = require('../docx/sections');

// 診断名のキーワード → 想定される疾病ブロック(FのN十番台)。
// 診断名から候補ブロックを推定し、記載ICDのブロックがどの候補にも一致しない場合のみ指摘する
// (複数候補に一致する診断名は指摘しない=fail-open)。
// ただし物質関連(F1)のキーワードを含む場合は F0 系より F1 を優先する
// (ICD-10 ではアルコール離脱せん妄=F10.4、アルコール性認知症=F10.7 などいずれも F1。2026-07 利用者決定)。
const DIAGNOSIS_BLOCK_KEYWORDS = [
  { block: 0, pattern: /認知症|せん妄|器質性|症状性/ },
  { block: 1, pattern: /アルコール|覚醒剤|大麻|有機溶剤|精神作用物質|依存|離脱/ },
  { block: 2, pattern: /統合失調|妄想性障害/ },
  { block: 3, pattern: /うつ病|抑うつ|双極性|躁病|躁うつ|気分障害/ },
  { block: 4, pattern: /不安障害|強迫|適応障害|解離|身体表現性|パニック|恐怖症|ストレス関連/ },
  { block: 5, pattern: /摂食障害|神経性やせ症|神経性無食欲症|神経性過食症|非器質性睡眠/ },
  { block: 6, pattern: /パーソナリティ障害|人格障害/ },
  { block: 7, pattern: /精神遅滞|知的障害|知的能力障害/ },
  { block: 8, pattern: /広汎性発達|自閉|アスペルガー|発達障害|学習障害/ },
  { block: 9, pattern: /多動性障害|注意欠如|注意欠陥|チック|行為障害/ },
];

function checkVersion(report, issues) {
  if (report.version.value !== report.definition.version.expected) add(issues, 'CL-TEMPLATE-VERSION', 'cover', `表紙の版の表記が、現行の版（${report.definition.version.expected}）と一致しません。`, 'レポートの内容を、厚生労働省の現行の様式に転記してください。');
}

function checkCoverNumbering(report, issues) {
  const coverDefinition = report.definition?.cover;
  const table = report.document?.tables?.[coverDefinition?.table_index];
  if (!coverDefinition?.fields || !table?.rows) return;

  const expected = Object.values(coverDefinition.fields)
    .filter((field) => field.marker)
    .map((field) => ({
      marker: normalizeCoverMarker(field.marker),
      row: field.rows?.[0] ?? field.row,
      cell: field.cell ?? 0,
    }))
    .filter((field) => field.marker && Number.isInteger(field.row))
    .sort((left, right) => left.row - right.row || left.cell - right.cell)
    .map((field) => field.marker);
  const actual = table.rows.flatMap((row) => (
    (row.cells || []).map((cell) => leadingCoverMarker(cell.text, cell.numberingPrefix)).filter(Boolean)
  ));
  if (!expected.length || arraysEqual(actual, expected)) return;

  const expectedCounts = markerCounts(expected);
  const actualCounts = markerCounts(actual);
  const missing = expected.filter((marker) => !actualCounts.has(marker));
  const duplicates = [...actualCounts.entries()]
    .filter(([marker, count]) => expectedCounts.has(marker) && count > expectedCounts.get(marker))
    .map(([marker]) => marker);
  const unexpected = [...actualCounts.keys()].filter((marker) => !expectedCounts.has(marker));
  const details = [];
  if (missing.length) details.push(`足りない番号：${missing.join('・')}`);
  if (duplicates.length) details.push(`重複：${duplicates.join('・')}`);
  if (unexpected.length) details.push(`様式にない番号：${unexpected.join('・')}`);
  details.push(`読み取れた順：${actual.length ? actual.join('→') : '番号なし'}`);

  add(
    issues,
    'CL-COVER-NUMBERING-ORDER',
    'cover',
    `表紙の項目番号に、抜け・重複・順番の違いがあります（${details.join('／')}）。`,
    `項目番号を、元の様式どおり（${expected.join('→')}）に修正してください。`,
  );
}

function markerCounts(markers) {
  const counts = new Map();
  for (const marker of markers) counts.set(marker, (counts.get(marker) || 0) + 1);
  return counts;
}

function leadingCoverMarker(text, numberingPrefix = '') {
  return coverMarkerFromText(`${numberingPrefix}${text || ''}`);
}

function normalizeCoverMarker(marker) {
  return leadingCoverMarker(marker);
}

function arraysEqual(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function checkCover(report, issues, options) {
  const marks = coverMarks(report.definition);
  const cover = report.cover;
  // ⑩の有・無のどちらにもチェックがないこと(下の CL-RESTRAINT-UNCHECKED の条件)
  const restraintYesChecked = (cover.restraints.checked || []).some((label) => /^有/.test(label));
  const restraintUnchecked = !options.skipCoverBlankCheck && !restraintYesChecked && !cover.restraints.no_restraint;
  // 表紙の記載漏れで指摘した欄。同じ欠けを別の指摘で重ねて言わないために使う
  const blankKeys = new Set();
  if (!options.skipCoverBlankCheck) {
    // 見る欄と名前は lib/docx/sections.js の表紙の欄の表(required)。①申請者氏名・⑦-3・⑧-3の署名欄は自筆(印刷後に手書き)のため、
    // docx上は空欄が正常なので入れていない。原本の自筆署名の有無は提出前チェックリスト(目視)で確認する。
    for (const [key, label] of REQUIRED_COVER_FIELDS) {
      if (cover[key]?.confidence === '解析不能' || isBlankValue(cover[key]?.value)) {
        // ⑩は、直し方まで具体的な CL-RESTRAINT-UNCHECKED(有・無のどちらにもチェックがない)だけを出す
        if (key === 'restraints' && restraintUnchecked) continue;
        blankKeys.add(key);
        // 空欄と読み取れない欄は読み取りの仕組みでは見分けないので(AI送信の安全の判定にも使うため変えない)、1つの言い方にする
        add(issues, 'CL-COVER-BLANK', 'cover', `${label}が記載されていないか、読み取れません。`, `記載されていない場合は、${label}を記載してください。記載済みの場合は、今の表紙の内容を、未記入の様式に転記してください。表の行・欄や書き方が元の様式と異なると、読み取れないことがあります。`);
        // 画面で同じ基準の指摘を1枚にまとめるとき、欄の名前を札にする(docs/画面/指摘一覧.md)
        // field_id は画面の「読み取れなかった項目」と結ぶ(指摘の出ている欄はそちらに重ねて出さない)
        Object.assign(issues.at(-1), { field_label: label, field_id: `cover.${key}` });
      }
    }
  }

  if (cover.icd_code.value && !/^F\d{2}(?:\.\d+)?$/i.test(cover.icd_code.value)) add(issues, 'CL-ICD-FORMAT', 'cover.final_diagnosis', `${marks.final_diagnosis}のICDコード「${cover.icd_code.value}」が、「F」と2桁の数字の形式ではありません。`, 'ICDコードは、「F」と2桁の数字で記載してください。小数点以下は任意です（例：F20、F20.0）。');
  // ②が空欄・読み取れないときは、表紙の記載漏れ(②最終診断名及びICDコード)で指摘済みなので重ねない
  if (!cover.icd_code.value && !options.skipCoverBlankCheck && !blankKeys.has('final_diagnosis')) add(issues, 'CL-ICD-FORMAT', 'cover.final_diagnosis', `${marks.final_diagnosis}に、ICDコード（「F」と2桁の数字）が見つかりません。`, `${marks.final_diagnosis}にICDコードを記載してください（例：F20、F20.0）。`);

  if (cover.case_number.value && cover.icd_code.value) {
    const block = Number(cover.icd_code.value[1]);
    const expected = cover.case_number.value;
    // 第5症例は F4〜F8 と F90-F98(C-R03-019-1)。F99 などは通さない
    const fifthCase = (block >= 4 && block <= 8) || (block === 9 && Number(cover.icd_code.value[2]) <= 8);
    const valid = expected <= 4 ? block === expected - 1 : fifthCase;
    if (!valid) add(issues, 'CL-CASE-ICD-MISMATCH', 'cover.final_diagnosis', `ICDコード「${cover.icd_code.value}」（F${block}台）は、第${expected}症例の対象ではありません。`, '症例番号とICDコードを確認し、誤っている方を修正してください。');
    if (!valid) withBasis(issues, '第1症例はF0、第2症例はF1、第3症例はF2、第4症例はF3、第5症例はF4〜F8・F90〜F98の診断の症例。');
  }

  // ② 診断名とICDコードの対応(キーワード判定)
  if (cover.icd_code.value && /^F\d/i.test(cover.icd_code.value)) {
    const diagnosisText = String(cover.final_diagnosis.value || cover.final_diagnosis.raw || '');
    let blocks = DIAGNOSIS_BLOCK_KEYWORDS.filter((entry) => entry.pattern.test(diagnosisText)).map((entry) => entry.block);
    if (blocks.includes(1)) blocks = blocks.filter((block) => block !== 0); // 物質関連はF1を優先(アルコール離脱せん妄等)
    const icdBlock = Number(cover.icd_code.value[1]);
    if (blocks.length && !blocks.includes(icdBlock)) {
      add(issues, 'CL-DIAGNOSIS-ICD-MISMATCH', 'cover.final_diagnosis', `${marks.final_diagnosis}の診断名「${summarize(diagnosisText)}」に合うICDコードは、「${cover.icd_code.value}」ではなく${blocks.map((value) => `F${value}台`).join('か')}と考えられます。`, '診断名とICDコードを確認し、誤っている方を修正してください。');
    }
  }

  // ⑦-2・⑧-2 指定医番号は5桁以内(固定)。5桁の決まりは出典にないが、利用者が正しいと確かめたので
  // 推奨基準として持つ
  for (const [key, label] of [['inpatient_supervisor', marks.inpatient_supervisor], ['outpatient_supervisor', marks.outpatient_supervisor]]) {
    const raw = String(cover[key]?.raw || '').normalize('NFKC');
    for (const match of raw.matchAll(/指定医番号\s*[:：]?\s*([0-9]+)/g)) {
      if (match[1].length > 5) add(issues, 'CL-SHITEI-NUMBER-DIGITS', `cover.${key}`, `指定医番号は5桁以内ですが、${label}の指定医番号「${match[1]}」は${match[1].length}桁です。`, '正しい指定医番号に修正してください。');
    }
  }

  // ⑩ 「無」と「有・種類」の同時チェック
  if (cover.restraints.has_restraint && cover.restraints.no_restraint) {
    add(issues, 'CL-RESTRAINT-BOTH-CHECKED', 'cover.restraints', `${marks.restraints}で「無」にチェックがありますが、「有」または行動制限の種類にもチェックがあります。`, '「有」「無」の一方だけにチェックし、「無」の場合は種類のチェックをすべて外してください。');
  }

  // ⑩ 行動制限(表紙注記: 有無のどちらかにチェック、有の場合は種類にもチェック)。
  // 種類にチェックがあっても「有」自体のチェック漏れは別に判定する(有・無の明示チェックが必須のため)。
  if (restraintUnchecked) {
    const typeNote = (cover.restraints.selected || []).length ? '種類にはチェックがあるため、「有」のチェック漏れの可能性があります。' : '';
    add(issues, 'CL-RESTRAINT-UNCHECKED', 'cover.restraints', `${marks.restraints}に、「有」「無」のどちらのチェックも見つかりません。${typeNote}`, '「有」「無」のどちらか一方にチェックしてください。');
  }
  if (cover.restraints.has_restraint && (cover.restraints.selected || []).length === 0) {
    add(issues, 'CL-RESTRAINT-TYPE-BLANK', 'cover.restraints', `${marks.restraints}で「有」にチェックがありますが、行動制限の種類のチェックが見つかりません。`, '実施した行動制限の種類にチェックしてください。');
  }

  // ③ 主な評価対象とする入院形態は措置入院・医療保護入院のどちらか一方だけを選択する
  const primarySelected = cover.primary_admission_type?.selected || [];
  if (primarySelected.length > 1) {
    add(issues, 'CL-PRIMARY-ADMISSION-MULTI', 'cover.primary_admission_type', `${marks.primary_admission_type}の「${primarySelected.join('」と「')}」の両方にチェックがあります。`, 'どちらか一方だけにチェックしてください。');
  }

  // ⑥ 入院形態は、1行に1つ、正式な名前で書く(出典にない決まりなので推奨基準として持つ)。略した名前(「医療保護」)は
  // 1つなら正式な名前として読むが、2つ書いた欄は入院形態を決められず、⑥の入院形態を使うほかの確認がその症例で働かなくなるため
  checkAdmissionTypeNames(cover.admissions?.types || [], marks, issues);

  // ⑩ 任意入院者の開放処遇の制限は、⑥に任意入院がある症例でのみ選択しうる
  // (本人希望による閉鎖病棟入院は開放処遇の制限に当たらない。推奨基準で頻出のミス)
  const admissionTypes = new Set((cover.admissions.parsed || []).map((item) => normalizeAdmissionType(item.type)).filter(Boolean));
  if ((cover.restraints.selected || []).includes('任意入院者の開放処遇の制限')
    && admissionsFullyRead(cover) && !admissionTypes.has('任意入院')) {
    add(issues, 'CL-OPEN-WARD-NO-VOLUNTARY', 'cover.restraints', `${marks.restraints}で「任意入院者の開放処遇の制限」が選択されていますが、${marks.admissions}に任意入院の期間がありません。`, `${marks.admissions}の入院形態と${marks.restraints}のチェックのうち、誤っている方を修正してください。本人の意思による閉鎖環境への入院は、開放処遇の制限に当たりません。`);
  }

  // 7年以内(事務取扱要領 2(2)ケ): 7年より前に診療を始めていても、申請前7年以内に引き続き従事していれば対象になる。
  // そのため入院日ではなく、担当の終わり(⑦-1・⑧-1の終了日のうち遅い方。どちらも読めなければ⑥の最後の退院日)で見る。
  const application = cover.application_date.value;
  const careEnd = latestCareEnd(cover);
  const cutoff = application ? subtractYears(application, 7) : null;
  if (cutoff && careEnd && careEnd < cutoff) add(issues, 'CL-WITHIN-SEVEN-YEARS', 'cover.inpatient_care_period', `担当の終了日（${careEnd}）が、申請日の7年前の日（${cutoff}）より前です。申請前7年以内に診療していない症例は、対象外です。`, '日付が誤っている場合は修正してください。正しい場合は、申請前7年以内に担当した症例に差し替えてください。');
}

// 入院形態の正式な名前と、略した書き方で残る語(「医療保護入院」→「医療保護」)。緊急措置入院を先に置き、その中の「措置」は数えない
const ADMISSION_TYPE_NAMES = Object.freeze(['緊急措置入院', '医療保護入院', '措置入院', '応急入院', '任意入院']);
function namesIn(text, names) {
  const hits = names.filter((name) => text.includes(name));
  const urgent = names[0];
  const plain = names[2];
  return hits.includes(urgent) && hits.includes(plain) && !text.replaceAll(urgent, '').includes(plain) ? hits.filter((name) => name !== plain) : hits;
}

// ⑥の入院形態の欄に書いた文ごとに、入院形態がちょうど1つ、正式な名前で書いてあるか。正式な名前と、正式な名前を除いた
// 残りにある略した語(「医療保護入院→任意」の「任意」)を合わせて数え、2つ以上なら行を分けるよう求める。1つで略した語なら
// 改善案でその正式な名前を示し、0なら例を示す。入院形態の欄が空の行はここでは見ない(types に入らない)
const ADMISSION_TYPE_STEMS = Object.freeze(ADMISSION_TYPE_NAMES.map((name) => name.replace(/入院$/, '')));
function checkAdmissionTypeNames(types, marks, issues) {
  // types は解析で全角・半角をそろえた文(parseAdmissionRows)
  for (const type of new Set(types.map((value) => String(value || '').trim()).filter(Boolean))) {
    const names = namesIn(type, ADMISSION_TYPE_NAMES);
    const stems = namesIn(ADMISSION_TYPE_NAMES.reduce((rest, name) => rest.replaceAll(name, ''), type), ADMISSION_TYPE_STEMS);
    const count = names.length + stems.length;
    if (count === 1 && names.length === 1) continue;
    if (count > 1) {
      add(issues, 'CL-ADMISSION-TYPE-NAME', 'cover.admissions', `${marks.admissions}の「${summarize(type)}」の行に、入院形態が${count}つ記載されています。`, '入院形態ごとに行を分け、それぞれの入退院年月日を記載してください。');
      continue;
    }
    const suggestion = stems.length === 1 ? `正式な名称の「${stems[0]}入院」に修正してください。` : '「医療保護入院」「任意入院」のような正式な名称で記載してください。';
    add(issues, 'CL-ADMISSION-TYPE-NAME', 'cover.admissions', `${marks.admissions}の入院形態「${summarize(type)}」は、正式な名称ではありません。`, suggestion);
  }
}

// 例外(要領 2(2)キ・別紙1 3(2)): 症状性を含む器質性精神障害(老年期認知症を除く)と、精神作用物質使用による障害(依存症)。
// ICD から「当たる」「当たらない」「決められない」を分ける(資料に ICD との対応表はなく、アプリの判断):
// F04〜F09 と F1x.2(依存症候群)は当たる、F0・F1 以外は当たらない、F00〜F03(認知症)と細分類のない F1x などは決められない
function transferException(icd, diagnosis) {
  if (/^F0[4-9]/.test(icd) || /^F1\d\.2/.test(icd)) return '当たる';
  if (/^F1\d/.test(icd) && /依存/.test(diagnosis)) return '当たる';
  if (/^F[0-1]/.test(icd) || !/^F\d/.test(icd)) return '決められない';
  return '当たらない';
}

// from を1日目として to までで Nヶ月に届くか。Nヶ月後の同じ日の前日まで届けばよい(ゆるい数え方)。同じ日がない月は
// 月末まで届けばよい(1月31日からの1ヶ月は2月末まで)。資料に数え方の定めはなく、アプリの判断
function reachesMonths(from, to, months) {
  const { iso, clamped } = addMonthsIso(from, months);
  return to >= (clamped ? iso : addDaysIso(iso, -1));
}

// 別紙1「ケースレポートの対象となる診療期間の条件」(別紙1 は AI ではなく
// 記載チェックで見る)。③で選んだ入院形態の⑥の行と、⑦-1 の担当期間から、図の経路(J-R03-073-1 の24の経路)に当てはめる。
// - 場面: 基本(③の形態だけ)/ ③の形態から任意入院(図 2(1))/ 措置入院から医療保護入院(図 2(2))/ ⑨の同一入院形態の
//   ままの転院(図 3(1)。F0(老年期認知症を除く)・F1 依存症は 3(2) で日数の条件なし)。
// - 月の数え方: 担当の始めの日を1日目とし、Nヶ月後の同じ日の前日まで届けば Nヶ月とする(誤った指摘を避ける、ゆるい数え方)。
//   同じ日がない月は月末まで。「1ヶ月を経過し」はちょうど1ヶ月を含めて読む。資料に数え方の定めはない。
// - 確かめないとき: ⑥をすべて読めない・⑦-1・③・申請日を読めない・③の形態の行が1つでない・入院が申請日現在も続いている
//   (⑥の最後の退院日が申請日以後か、⑥・⑦-1 に「継続中」)・⑦-1 が⑥の外に出る・転入など転院が絡むのに⑨で説明がつかない・
//   転院の例外(F0・F1 依存症)に当たるかを ICD から決められない・図にあるかどうかがはっきりしない担当の仕方。
// - 出すとき: 図のどの経路にも当たらないと決められたとき(必須。どの場面・経路で見て、何が足りないかを書く)。
function checkCarePeriodRoute(report, issues) {
  const marks = coverMarks(report.definition);
  const cover = report.cover;
  const target = normalizeAdmissionType(cover.primary_admission_type?.value);
  const care = cover.inpatient_care_period?.parsed;
  if (!['措置入院', '医療保護入院'].includes(target || '') || !care?.start || !care?.end || !admissionsFullyRead(cover)) return;
  const rows = [...(cover.admissions.parsed || [])].sort((left, right) => (left.start < right.start ? -1 : 1));
  const index = rows.findIndex((row) => normalizeAdmissionType(row.type) === target);
  if (index < 0 || rows.filter((row) => normalizeAdmissionType(row.type) === target).length !== 1) return;
  const row = rows[index];
  const prev = rows[index - 1] || null;
  const next = rows[index + 1] || null;
  // 入院が続いている(退院がまだ)ときは確かめない。継続中は申請日以前の任意の日を書けるので、日付だけでなく
  // ⑥・⑦-1 の「継続中」の記載も見る。申請日を読めなければ確かめない
  const application = cover.application_date?.value;
  if (!isIsoDate(application) || rows.at(-1).end >= application) return;
  if (/継続中/.test(`${cover.admissions?.raw || ''}\n${cover.inpatient_care_period?.raw || ''}`.normalize('NFKC'))) return;
  // ⑦-1 が⑥の外に出る(入院前や退院後の日を含む)ときは確かめない(CL-CARE-NOT-IN-ADMISSION が出す)
  if (care.start < rows[0].start || care.end > rows.at(-1).end) return;
  const transferred = (cover.transfer?.checked || []).length > 0;
  const bodyText = Object.values(report.body?.sections || {}).map((section) => section?.physician_text || section?.text || '').join('\n');
  if (!transferred && /転入|転院/.test(bodyText)) return; // 転院が絡むのに⑨で説明がつかない
  const { start: cs, end: ce } = care;
  const icd = String(cover.icd_code?.value || '').toUpperCase();
  const typeOf = (r) => normalizeAdmissionType(r?.type);
  const months3 = (from, to) => reachesMonths(from, to, 3);
  let scene;
  /** @type {{ok: boolean, route: string, detail?: string}|null} */
  let verdict = null;
  const fail = (route, detail) => { verdict = { ok: false, route, detail }; };
  const ok = (route) => { verdict = { ok: true, route }; };

  if (transferred) {
    // 図 3: 同一入院形態のままの転院(当院では入院から転院まで)。入院形態の変更がある場合は除く
    scene = '同一入院形態のままの転院（転院前の病院）';
    if (prev || next) return;
    if (cs > row.start) return; // 入院の途中から担当して転院まで: 図にない
    const until = ce < row.end ? ce : row.end; // 当院での担当の終わり(転院の日まで)
    const exception = transferException(icd, String(cover.final_diagnosis?.value || cover.final_diagnosis?.raw || ''));
    if (until === row.end && exception === '当たる') ok('3(2) F0（老年期認知症を除く）・F1 依存症は入院から転院まで日数の条件なし');
    else if (months3(cs, until)) ok('3(1) 入院から転院まで3ヶ月以上');
    else if (until === row.end && exception === '決められない') return; // 例外に当たるかを ICD から決められない
    else fail('3(1) 転院前の病院で担当した場合は、入院から転院までの担当期間が3ヶ月以上', `担当期間（${cs}〜${until}）が3ヶ月未満です`);
  } else if (!prev && !next) {
    scene = '入院形態の変更・転院がない';
    const fromAdmission = cs <= row.start;
    const toDischarge = ce >= row.end;
    if (fromAdmission && toDischarge) ok('1 入院から退院まで（日数の条件なし）');
    else if (fromAdmission) { if (months3(cs, ce)) ok('1 入院時から担当し診療終了まで3ヶ月以上'); else fail('1 入院時から担当し、退院前に診療を終了した場合は、3ヶ月以上', `担当期間（${cs}〜${ce}）が3ヶ月未満です`); }
    else if (toDischarge) { if (months3(cs, ce)) ok('1 入院の途中から担当し退院まで3ヶ月以上'); else fail('1 入院の途中から退院まで担当した場合は、3ヶ月以上', `担当期間（${cs}〜${ce}）が3ヶ月未満です`); }
    else fail('1 基本的条件（次のいずれか：入院から退院まで、入院時から診療終了まで3ヶ月以上、入院の途中から退院まで3ヶ月以上）', `担当（${cs}〜${ce}）が入院の途中から始まり、退院（${row.end}）の前に終わっています`);
  } else if (!prev && typeOf(next) === '任意入院' && (!rows[index + 2])) {
    // 図 2(1): 医療保護入院(措置入院)から任意入院
    scene = `${target}から任意入院`;
    const change = row.end;
    const discharge = next.end;
    if (cs <= row.start && ce >= change) ok('2(1) 医療保護（措置）入院の期間全体（日数の条件なし）');
    else if (cs > row.start && ce <= change) { if (ce < change) fail('2(1) 次のいずれか：期間全体、入院の途中から入院形態の変更まで3ヶ月以上、入院の途中から任意入院の退院まで（aが1ヶ月以上かつa+bが3ヶ月以上）', `担当（${cs}〜${ce}）が、${target}の途中で終わっています`); else if (months3(cs, change)) ok('2(1) 途中から形態の変更まで3ヶ月以上'); else fail('2(1) 入院の途中から担当し、入院形態の変更時に担当を終了した場合は、3ヶ月以上', `担当期間（${cs}〜${change}）が3ヶ月未満です`); }
    else if (cs > row.start && ce > change) {
      // 形態の変更は変更前の形態の退院とみなす(要領 2(2)イ 注1)ので、途中から形態の変更まで3ヶ月以上なら、そのあと
      // 任意入院の途中で担当を終えても成立する。成立しないときに、カの経路(退院まで)を見る
      if (months3(cs, change)) ok('2(1) 途中から形態の変更まで3ヶ月以上');
      else if (ce < discharge) fail('2(1) 入院の途中から担当し、任意入院への変更後も続けて担当した場合は、aが3ヶ月以上、または任意入院から退院するまで担当し、aが1ヶ月以上かつa+bが3ヶ月以上', `入院形態変更までの担当期間（${cs}〜${change}）が3ヶ月未満で、担当が任意入院からの退院より前に終わっています`);
      else if (!reachesMonths(cs, change, 1)) fail('2(1) 入院の途中から担当し、任意入院から退院するまで担当した場合は、aが1ヶ月以上かつa+bが3ヶ月以上', `入院形態変更までの担当期間（${cs}〜${change}）が1ヶ月未満です`);
      else if (!months3(cs, ce)) fail('2(1) 入院の途中から担当し、任意入院から退院するまで担当した場合は、aが1ヶ月以上かつa+bが3ヶ月以上', `担当期間全体（${cs}〜${ce}）が3ヶ月未満です`);
      else ok('2(1) 途中から担当し任意入院の退院まで（a が1ヶ月以上かつ a+b が3ヶ月以上）');
    } else return; // 入院時から担当し形態の変更の前に終えた: 図にあるかがはっきりしない
  } else if (target === '措置入院' && !prev && typeOf(next) === '医療保護入院' && !rows[index + 2]) {
    // 図 2(2): 措置入院から医療保護入院、③は措置入院
    scene = `措置入院から医療保護入院（${marks.primary_admission_type}は措置入院）`;
    const change = row.end;
    const discharge = next.end;
    if (cs <= row.start && ce >= change) ok('2(2) 措置入院の期間全体（日数の条件なし）');
    else if (cs > row.start && ce === change) { if (months3(cs, change)) ok('2(2) 途中から形態の変更まで3ヶ月以上'); else fail('2(2) 措置入院の途中から担当し、入院形態の変更時に担当を終了した場合は、3ヶ月以上', `担当期間（${cs}〜${change}）が3ヶ月未満です`); }
    else if (cs > row.start && ce > change) {
      if (months3(cs, change)) ok('2(2) 形態の変更をまたいで担当し a が3ヶ月以上');
      else if (ce >= discharge && reachesMonths(cs, change, 1) && months3(cs, ce)) ok('2(2) 医療保護入院の退院まで担当し a が1ヶ月以上かつ a+b が3ヶ月以上');
      else fail('2(2) 措置入院の症例として提出する場合は、aが3ヶ月以上、または医療保護入院から退院するまで担当し、aが1ヶ月以上かつa+bが3ヶ月以上', ce < discharge ? `入院形態変更までの担当期間（${cs}〜${change}）が3ヶ月未満で、担当が医療保護入院からの退院より前に終わっています` : (!reachesMonths(cs, change, 1) ? `入院形態変更までの担当期間（${cs}〜${change}）が1ヶ月未満です` : `担当期間全体（${cs}〜${ce}）が3ヶ月未満です`));
    } else if (cs > row.start && ce < change) fail('2(2) 次のいずれか：期間全体、入院の途中から入院形態の変更まで3ヶ月以上、入院形態の変更をまたいで担当しaが3ヶ月以上、医療保護入院から退院するまで担当しaが1ヶ月以上かつa+bが3ヶ月以上', `担当（${cs}〜${ce}）が、措置入院の途中で終わっています`);
    else return;
  } else if (target === '医療保護入院' && typeOf(prev) === '措置入院' && !rows[index - 2] && !next) {
    // 図 2(2): 措置入院から医療保護入院、③は医療保護入院
    scene = `措置入院から医療保護入院（${marks.primary_admission_type}は医療保護入院）`;
    const change = row.start;
    const discharge = row.end;
    if (cs <= change && ce >= discharge) ok('2(2) 医療保護入院の期間全体（日数の条件なし）');
    else if (cs < change && ce > change) { if (months3(change, ce)) ok('2(2) 形態の変更をまたいで担当し b が3ヶ月以上'); else fail('2(2) 医療保護入院の症例として提出する場合は、期間全体を担当（日数の条件なし）、または入院形態の変更をまたいで担当し、bが3ヶ月以上', `入院形態変更後の担当期間（${change}〜${ce}）が3ヶ月未満です`); }
    else if (cs === change && ce < discharge) { if (months3(change, ce)) ok('2(2) 形態の変更から診療終了まで3ヶ月以上'); else fail('2(2) 入院形態の変更時から担当し、医療保護入院中に診療を終了した場合は、3ヶ月以上', `担当期間（${change}〜${ce}）が3ヶ月未満です`); }
    else return; // 医療保護入院の途中から担当: 図にあるかがはっきりしない
  } else {
    return; // ほかの並び(任意入院から医療保護入院、3つ以上の形態など)は確かめない
  }
  // verdict は上の fail・ok(関数の中)で入るので、型検査にはここで null に見える
  const decided = /** @type {{ok: boolean, route: string, detail?: string}|null} */ (verdict);
  if (!decided || decided.ok) return;
  // どの場面・図の経路で見たかは、確かめるときの手がかりなので文に入れず「根拠・詳細」に置く
  add(issues, 'CL-CARE-PERIOD-ROUTE', 'cover.inpatient_care_period', `${decided.detail}。${marks.admissions}・${marks.inpatient_care_period}が、別紙1の診療期間の条件に合わない可能性があります。`, `${marks.admissions}・${marks.inpatient_care_period}の日付や入院形態が誤っている場合は修正してください。正しい場合は、別紙1の図のどの場合に当たるかを確認してください。どれにも当たらない場合、この症例はケースレポートの対象外です。`);
  withBasis(issues, `確認した場面：${scene}。当てはめた図の条件：${decided.route}。${/(^|[^A-Za-z])[ab]([^A-Za-z]|$)/.test(`${decided.route} ${decided.detail}`) ? 'a・bは別紙1の図の記号で、aは入院形態の変更までの担当、bは変更後の担当。' : ''}`, { document: '事務取扱要領', section: '別紙1 ケースレポートの対象となる診療期間の条件' });
}

// ⑧-1 と⑧-2 は、退院後の通院治療を行った症例として出すときに両方書き、出さないときはどちらも書かない(J-N-S1-02-1・2)
// ⑧-1 の通院の期間は概ね1ヶ月以上が望ましい(目安。J-R03-083-1)
function checkOutpatientFields(report, issues) {
  const marks = coverMarks(report.definition);
  const cover = report.cover;
  // 記入あり・空欄・解析不能を分け、どちらかが解析不能なら空欄と決めない
  const state = (field) => (field?.confidence === '解析不能' ? '不明' : (field?.parsed || (field?.dates || []).length ? '記入' : '空欄'));
  const filled = (field) => state(field) === '記入';
  const period = cover.outpatient_care_period;
  const supervisor = cover.outpatient_supervisor;
  if (!period || !supervisor) return;
  if (state(period) !== '不明' && state(supervisor) !== '不明' && filled(period) !== filled(supervisor)) {
    add(issues, 'CL-OUTPATIENT-INCOMPLETE', 'cover.outpatient_care_period', filled(period) ? `${marks.outpatient_care_period}は記載されていますが、${marks.outpatient_supervisor}が記載されていません。` : `${marks.outpatient_supervisor}は記載されていますが、${marks.outpatient_care_period}が記載されていません。`, `通院治療の症例として申請する場合は${marks.outpatient_care_period}・${marks.outpatient_supervisor}の両方を記載し（${marks.outpatient_signature}は印刷後に署名）、申請しない場合はどちらの記載も削除してください。`);
  }
  const p = period.parsed;
  if (p?.start && p?.end && p.start <= p.end && !reachesMonths(p.start, p.end, 1)) {
    add(issues, 'CL-OUTPATIENT-SHORT', 'cover.outpatient_care_period', `${marks.outpatient_care_period}の通院の担当期間（${p.start}〜${p.end}）が1ヶ月未満です。`, `${marks.outpatient_care_period}の日付が誤っている場合は修正してください。正しい場合はこのままでも申請できますが、通院治療の期間はおおむね1ヶ月以上が望ましいとされています。`);
  }
}

// 指導期間の数だけ氏名・指定医番号・指導期間がそろっているか(J-R03-074-2・075-4)。指導期間(日付の組)の数より、記入の
// ある氏名・指定医番号が少ないときに出す。指導医が1人(期間が1組)でも見る。日付の数が奇数なら期間の組が決まらないので
// 確かめない(supervisionCovers と同じ)
function checkSupervisorEntries(report, issues) {
  const marks = coverMarks(report.definition);
  for (const [key, label] of [['inpatient_supervisor', marks.inpatient_supervisor], ['outpatient_supervisor', marks.outpatient_supervisor]]) {
    const field = report.cover[key];
    const raw = String(field?.raw || '').normalize('NFKC');
    const dates = field?.dates || [];
    if (!dates.length || dates.length % 2) continue;
    const periods = dates.length / 2;
    // ラベルのあとの空白は改行を越えない(次の行の「指定医番号：」を氏名と数えない)
    const names = [...raw.matchAll(/氏名[ \t　]*[:：][ \t　]*([^\n]*)/g)].filter((m) => m[1].replace(/[\s()（）]/g, '').length > 0).length;
    const numbers = [...raw.matchAll(/指定医番号\s*[:：]?\s*([0-9]+)/g)].length;
    if (names >= periods && numbers >= periods) continue;
    add(issues, 'CL-SUPERVISOR-INCOMPLETE', `cover.${key}`, `${label}の指導期間は${periods}つですが、記載されている氏名は${names}人分、指定医番号は${numbers}人分です。`, '指導した精神保健指定医ごとに、氏名・指定医番号・指導期間を記載してください。');
  }
}

// ⑨(同一入院形態のまま転院を行った)にチェックがあるのに、本文に他の病院からの転入の記載がある(J-R03-084-2)
function checkTransferInbound(report, issues) {
  const marks = coverMarks(report.definition);
  if (!(report.cover.transfer?.checked || []).length) return;
  const text = Object.values(report.body?.sections || {}).map((section) => section?.physician_text || section?.text || '').join('\n');
  if (!/転入/.test(text)) return;
  // 語だけの候補なので、担当を始めたのが転入によるかは確かめるよう促す文にする
  add(issues, 'CL-TRANSFER-INBOUND', 'cover.transfer', `${marks.transfer}にチェックがありますが、本文に「転入」の記載があります。`, `転入により担当を始めた症例の場合は、${marks.transfer}のチェックを外してください。過去の転入を記載しているだけの場合は、修正は不要です。`);
}

function checkCoverBodyDiagnosis(report, issues) {
  const marks = coverMarks(report.definition);
  const coverDiagnosis = diagnosisKey(report.cover?.final_diagnosis?.value || report.cover?.final_diagnosis?.raw);
  const bodyDiagnosis = diagnosisKey(report.body?.final_diagnosis?.value);
  if (!coverDiagnosis || !bodyDiagnosis || coverDiagnosis === bodyDiagnosis) return;
  add(
    issues,
    'CL-COVER-BODY-DIAGNOSIS-MISMATCH',
    'body.final_diagnosis',
    `表紙${marks.final_diagnosis}と本文冒頭の最終診断名が一致しません（「${summarize(report.cover.final_diagnosis.value || report.cover.final_diagnosis.raw)}」と「${summarize(report.body.final_diagnosis.value)}」）。`,
    `表紙${marks.final_diagnosis}と本文冒頭の「最終診断名（主病名）」を統一してください。`,
  );
}

// 表紙②と本文の最終診断名を突き合わせるための正規化キー。
// 記入値を取れなかった場合はセル全文(raw)が渡るため、ラベル・ICD欄・テンプレートの
// 注記・副病名を落としてから比較する。
// 注意1: NFKC は丸数字を潰す(② → 2)ので、番号の除去は正規化後の字形で判定する。
// 注意2: 副病名・注記は改行の後に続くことがある。. は改行に一致しないため [\s\S] を使う。
function diagnosisKey(text) {
  return String(cleanDiagnosis(text) || '')
    .normalize('NFKC')
    .replace(/^\s*(?:[②2]\s*[.．、]?\s*)?最終診断名\s*[:：]?\s*/u, '')
    .replace(/^\s*主病名\s*[:：]?\s*/u, '')
    .replace(/\s*副病名\s*[:：][\s\S]*$/u, '')
    .replace(/\s*注\s*[:：][\s\S]*$/u, '')
    .replace(/\s*(?:ICD(?:-\d+)?\s*コード)?\s*[:：]?\s*F\s*\d{2}(?:\s*\.\s*\d+)?\b/giu, '')
    .replace(/[\s　・･,，、。．:：()（）[\]［］「」]/gu, '')
    .toLowerCase();
}

module.exports = {
  checkVersion,
  checkCoverNumbering,
  checkCover,
  checkCarePeriodRoute,
  checkOutpatientFields,
  checkSupervisorEntries,
  checkTransferInbound,
  checkCoverBodyDiagnosis,
};
