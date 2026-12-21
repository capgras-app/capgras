'use strict';

// 申請の書類をまとめて確かめる(ケースレポート5症例・様式1-1・様式3-2。1つからでも確かめる)。
// 足りない書類が要る点検は合否に入れず「確かめていない」(skipped)にし、要る書類を missing に挙げる。
// 様式の読み取りは lib/application-set/application-forms.js、表紙から決める事実は lib/docx/reportfacts.js。

const { subtractYears, addMonthsIso } = require('../docx/datemath');
const { coverFacts, isIsoDate, yearsBetween } = require('../docx/reportfacts');
const { documentKind, parseForm11, parseForm32 } = require('./application-forms');

const REQUIRED_CASE_NUMBERS = [1, 2, 3, 4, 5];
const MISSING_LABELS = Object.freeze({ reports: '残りの症例', form11: '様式1-1', form32: '様式3-2' });

// 1つのファイルの要約。種類を見分け、判定に要る値だけを返す(本文は返さない)
function summarizeApplicationDocument(document, report, name = 'report.docx') {
  const kind = documentKind(document?.text);
  if (kind === 'form11') return { ignored: false, kind, form11: { ...parseForm11(document), fileName: name } };
  if (kind === 'form32') return { ignored: false, kind, form32: { ...parseForm32(document), fileName: name } };
  if (kind === 'form12') return { ignored: true, name, reason: '様式1-2（失効後1年未満の申請書）は、確認の対象外です。' };
  return summarizeApplicationReport(report, name);
}

function summarizeApplicationReport(report, name = 'report.docx') {
  const documentText = String(report?.document?.text || '');
  const isCaseReport = documentText.includes('【表紙】') && documentText.includes('ケースレポート');
  if (!isCaseReport) {
    return { ignored: true, name, reason: 'ケースレポート・様式1-1・様式3-2のいずれにも該当しません。' };
  }

  const iryohogo = (report.legal || []).find((section) => section.id === 'legal_iryohogo');
  const attendanceRow = iryohogo?.rows?.find((row) => (
    normalize(row.prompt).includes('医療保護入院を行う際の指定医による診察に、立ち会ったか')
  ));
  const facts = report.cover ? coverFacts(report) : null;

  return {
    ignored: false,
    kind: 'report',
    case: {
      name,
      caseNumber: integerOrNull(report.cover?.case_number?.value),
      applicationDate: isoDateOrNull(report.cover?.application_date?.value),
      admissionType: admissionTypeOrNull(report.cover?.primary_admission_type?.value),
      careStart: isoDateOrNull(report.cover?.inpatient_care_period?.parsed?.start),
      careEnd: isoDateOrNull(report.cover?.inpatient_care_period?.parsed?.end),
      attendedDesignatedExam: attendanceValue(attendanceRow?.checked),
      institution: institutionName(report.cover?.institution),
      outpatientStart: isoDateOrNull(report.cover?.outpatient_care_period?.parsed?.start),
      outpatientEnd: isoDateOrNull(report.cover?.outpatient_care_period?.parsed?.end),
      // 通院の欄の状態は 記入あり・読めない・欄が空 の3つ。欄が空なら通院なし(false)
      outpatient: facts ? (facts.outpatientState.care === '記入あり' ? true : (facts.outpatientState.care === '読めない' ? null : false)) : null,
      childCase: typeof facts?.childCase === 'boolean' ? facts.childCase : null,
      voluntaryAfter: voluntaryAfterInvoluntary(facts?.rows),
    },
  };
}

// ④の欄の「医療機関名：」の後ろ(同じ行か次の行)の記入
function institutionName(field) {
  const raw = String(field?.raw ?? field?.value ?? '');
  const lines = raw.split('\n').map((line) => line.trim());
  const index = lines.findIndex((line) => /医療機関名/.test(line));
  if (index < 0) return null;
  const sameLine = lines[index].replace(/^.*医療機関名\s*[:：]?/, '').trim();
  const value = sameLine || lines.slice(index + 1).find((line) => line && !/所在地/.test(line)) || '';
  return value.replace(/^[:：]/, '').trim() || null;
}

// 措置入院・医療保護入院のあとに任意入院へ変わったか(⑥をすべて読めたときだけ)
function voluntaryAfterInvoluntary(rows) {
  if (!Array.isArray(rows)) return null;
  const sorted = [...rows].sort((a, b) => (a.start < b.start ? -1 : 1));
  const firstInvoluntary = sorted.findIndex((row) => row.type === '措置入院' || row.type === '医療保護入院');
  return firstInvoluntary >= 0 && sorted.slice(firstInvoluntary + 1).some((row) => row.type === '任意入院');
}

function evaluateApplicationSet(input, ignored = []) {
  const payload = Array.isArray(input) ? { cases: input } : (input || {});
  const cases = Array.isArray(payload.cases) ? payload.cases.map((entry) => normalizeCase(entry && typeof entry === 'object' ? entry : {})) : [];
  const form11 = normalizeForm11(payload.form11);
  const form32 = normalizeForm32(payload.form32);
  // 5症例そろったとみなすのは、症例番号を読めたレポートが5つあるときだけ(番号を読めないレポートは、入れ直す前の同じ症例かもしれないので数えない)
  const context = { cases, form11, form32, allCases: cases.filter((entry) => Number.isInteger(entry.caseNumber)).length >= 5 };
  const checks = [];
  checks.push(checkCaseNumbers(cases));
  checks.push(checkApplicationDates(context));
  checks.push(requireCases(context, checkAdmissionType(cases, '措置入院', '措置入院症例（1例以上）')));
  checks.push(requireCases(context, checkAdmissionType(cases, '医療保護入院', '医療保護入院症例（1例以上）')));
  checks.push(requireCases(context, checkAttendance(cases)));
  checks.push(...checkStartPeriods(cases).map((check) => requireCases(context, check)));
  checks.push(...form32Checks(context));
  checks.push(...form11Checks(context));
  checks.push(checkFormsIdentity(context));
  checks.push(checkWorkPeriods(context));
  foldUnreadableTables(checks, { form11, form32 });

  const judged = checks.filter((check) => check.status !== 'skipped');
  const status = judged.some((check) => check.status === 'fail')
    ? 'fail'
    : (judged.some((check) => check.status === 'unknown') ? 'incomplete' : 'pass');
  return {
    status,
    complete: !checks.some((check) => check.status === 'skipped'),
    cases,
    documents: { form11: Boolean(form11), form32: Boolean(form32) },
    ignored: Array.isArray(ignored) ? ignored : [],
    checks,
  };
}

// 5症例の中で数える要件は、満たせば適合。満たさないときは、残りの症例があれば満たせるかもしれないので確かめない
function requireCases(context, check) {
  if (check.status === 'pass' || context.allCases) return check;
  return skipped(check.id, check.label, ['reports']);
}

function checkCaseNumbers(cases) {
  const label = '症例番号（第1〜第5症例が1例ずつ）';
  const numbers = cases.map((entry) => entry.caseNumber).filter(Number.isInteger);
  const duplicateNumbers = [...new Set(numbers.filter((value, index) => numbers.indexOf(value) !== index))].sort();
  const missingNumbers = REQUIRED_CASE_NUMBERS.filter((value) => !numbers.includes(value));
  const unknownCount = cases.length - numbers.length;
  if (!cases.length) return skipped('case_numbers', label, ['reports']);
  // 5症例そろっていないときの欠落は、書類の枠で「なし」として見えるので、欠落は5ファイル以上のときだけ見る
  // (5ファイルに満たないときは、重複がなければ残りの症例を待つ。下の skipped)
  const checkMissing = cases.length >= 5;
  const pass = !duplicateNumbers.length && unknownCount === 0 && (!checkMissing || !missingNumbers.length);
  const details = [];
  if (duplicateNumbers.length) details.push(`重複：第${duplicateNumbers.join('・第')}症例。`);
  if (checkMissing && missingNumbers.length) details.push(`不足：第${missingNumbers.join('・第')}症例。`);
  // 読めない番号のファイルは、欠けている症例のものなら表紙を直せば数える。そろっているなら余分なファイル
  // 5ファイルに満たないときは欠落を挙げないので、欠けている症例を前提にした補足は付けない
  if (unknownCount && !checkMissing) details.push(`症例番号を読み取れないレポートが${unknownCount}つあります。`);
  else if (unknownCount && missingNumbers.length) details.push(`症例番号を読み取れないレポートが${unknownCount}つあります。不足している症例のレポートの場合は、表紙の症例番号を修正してください。`);
  else if (unknownCount) details.push(`第1〜第5症例のほかに、症例番号を読み取れないレポートが${unknownCount}つあります。`);
  const status = pass ? 'pass' : (!duplicateNumbers.length && unknownCount ? 'unknown' : 'fail');
  // 5ファイルに満たないときは、足りない症例があることは確かなので、番号を読めないファイルがあっても残りの症例を待つ
  // (判定不能にすると、帯が足りない症例を挙げず、様式を足せば済むように読めるため。読めない番号は帯の補足の行で言う)
  if (!checkMissing && !duplicateNumbers.length) return skipped('case_numbers', label, ['reports']);
  if (pass) return makeCheck('case_numbers', label, 'pass', '第1〜第5症例が1例ずつそろっています。');
  return makeCheck('case_numbers', label, status, details.join(''));
}

const APPLICATION_DATES_LABEL = '申請日の一致（すべての書類）';

// 申請日の食い違い。ケースレポートの表紙・様式1-1・様式3-2の申請日を比べる
function checkApplicationDates({ cases, form11, form32 }) {
  /** @type {{name: string, date: string|null}[]} */
  const sources = cases.map((entry) => ({ name: caseName(entry), date: entry.applicationDate }));
  if (form11) sources.push({ name: '様式1-1', date: form11.applicationDate?.value || null });
  if (form32) sources.push({ name: '様式3-2', date: form32.applicationDate?.value || null });
  if (sources.length < 2) return skipped('application_dates', APPLICATION_DATES_LABEL, missingDocuments({ cases, form11, form32 }));
  const dated = sources.filter((source) => source.date);
  const unique = [...new Set(dated.map((source) => source.date))].sort();
  const undated = sources.filter((source) => !source.date);
  if (unique.length > 1) {
    // 日付ごとに書類を1行ずつ並べ、どの書類を直せばよいかを見比べられるようにする(1文に詰めると日付と書類の組が読みにくいため)
    const values = unique.map((date) => [date, dated.filter((source) => source.date === date).map((source) => source.name).join('・')]);
    if (undated.length) values.push(['読み取れない', undated.map((source) => source.name).join('・')]);
    return makeFindingsCheck('application_dates', APPLICATION_DATES_LABEL, 'fail', [finding('申請日が書類間で一致しません。', values)]);
  }
  if (undated.length) {
    return makeCheck('application_dates', APPLICATION_DATES_LABEL, 'unknown', `${undated.map((source) => source.name).join('・')}の申請日を読み取れません。`);
  }
  return makeCheck('application_dates', APPLICATION_DATES_LABEL, 'pass', `申請日：${unique[0]}。`);
}

function missingDocuments({ cases, form11, form32 }) {
  return [cases.length < 5 ? 'reports' : null, form11 ? null : 'form11', form32 ? null : 'form32'].filter(Boolean);
}

function checkAdmissionType(cases, type, label) {
  const matches = cases.filter((entry) => entry.admissionType === type);
  if (matches.length >= 1) return makeCheck(`admission_${type}`, label, 'pass', `${matches.length}例あります。`, matches);
  const unknown = cases.filter((entry) => !entry.admissionType);
  return makeCheck(
    `admission_${type}`,
    label,
    unknown.length ? 'unknown' : 'fail',
    // どの症例かを言う(表で探させないため)
    unknown.length ? `${caseNames(unknown)}の入院形態を読み取れません。` : `${type}症例がありません。`,
  );
}

function checkAttendance(cases) {
  const label = '指定医診察の立会い（医療保護入院で1例以上）';
  const medical = cases.filter((entry) => entry.admissionType === '医療保護入院');
  const attended = medical.filter((entry) => entry.attendedDesignatedExam === true);
  if (attended.length) return makeCheck('iryohogo_attendance', label, 'pass', `${attended.length}例あります。`, attended);
  const unknown = medical.filter((entry) => entry.attendedDesignatedExam === null);
  const untyped = cases.filter((entry) => !entry.admissionType);
  if (unknown.length || untyped.length) {
    // 入院形態を読めない症例は医療保護入院かもしれないので、立会いを数えられない理由として挙げる
    const texts = [
      unknown.length ? `${caseNames(unknown)}の「立ち会った／立ち会っていない」を読み取れません。` : '',
      untyped.length ? `${caseNames(untyped)}の入院形態を読み取れません。` : '',
    ];
    return makeCheck('iryohogo_attendance', label, 'unknown', texts.join(''));
  }
  return makeCheck('iryohogo_attendance', label, 'fail', '「立ち会った」が選択された医療保護入院症例がありません。');
}

function checkStartPeriods(cases) {
  const dates = [...new Set(cases.map((entry) => entry.applicationDate).filter(Boolean))];
  const labels = [
    ['recent_cases', '申請前1年以内の症例（1例以上）'],
    ['older_cases', '1年前より前の症例（2例以上）'],
  ];
  // 診療開始時期は申請日の1年前の日を境に数えるので、申請日が1つに決まらなければ判定できない。
  // 「判定できない」だけでは次にすることが分からないため、判定できる条件と、直す先の申請日の項目を示す
  if (dates.length !== 1 || cases.some((entry) => !entry.applicationDate)) {
    const detail = dates.length > 1
      ? `申請日が一致していないため、判定できません。先に「${SHORT_LABELS.application_dates}」の項目を確認してください。`
      : `申請日を読み取れない書類があるため、判定できません。先に「${SHORT_LABELS.application_dates}」の項目を確認してください。`;
    return labels.map(([id, label]) => makeCheck(id, label, 'unknown', detail));
  }
  const applicationDate = dates[0];
  const cutoff = subtractOneYear(applicationDate);
  const known = cases.filter((entry) => entry.careStart);
  const recent = known.filter((entry) => startPeriodOf(entry.careStart, applicationDate) === 'recent');
  const older = known.filter((entry) => startPeriodOf(entry.careStart, applicationDate) === 'older');
  const unknown = cases.filter((entry) => !entry.careStart);
  return [
    thresholdCheck('recent_cases', labels[0][1], recent, 1, unknown, `境界日：${cutoff}（この日以降）。`),
    thresholdCheck('older_cases', labels[1][1], older, 2, unknown, `境界日：${cutoff}（この日より前）。`),
  ];
}

// 診療開始日が申請前1年以内('recent')か、申請日の1年前の日より前('older')か
function startPeriodOf(careStart, applicationDate) {
  if (!careStart || !applicationDate) return null;
  const cutoff = subtractOneYear(applicationDate);
  if (careStart < cutoff) return 'older';
  return careStart <= applicationDate ? 'recent' : null;
}

function thresholdCheck(id, label, matches, minimum, unknown, boundary) {
  if (matches.length >= minimum) return makeCheck(id, label, 'pass', `${matches.length}例あります。${boundary}`, matches);
  if (matches.length + unknown.length >= minimum) {
    return makeCheck(id, label, 'unknown', `${caseNames(unknown)}の診療開始日を読み取れません。${boundary}`);
  }
  // 0例は「1例も」、1例以上は「N例しか」と言う(「0例です」は不自然なため)
  const text = matches.length
    ? `${matches.length}例しかありません。あと${minimum - matches.length}例必要です。${boundary}`
    : `1例もありません。あと${minimum}例必要です。${boundary}`;
  return makeCheck(id, label, 'fail', text, matches);
}

// ── 様式3-2 ──

// 様式3-2の記入欄の列。列の見出しは番号だけなので、番号に中身の短い名前を添えて呼ぶ
// (番号だけでは、ケースレポートの表紙の①②と取り違えるため)
const FORM32_LABELS = Object.freeze({
  1: '①入院形態', 2: '②指定医診察の立会い', 3: '③従事した時期', 4: '④18歳の年度末までの症例', 5: '⑤任意入院への移行', 6: '⑥退院後の通院治療',
});

function form32Checks(context) {
  const { form32, cases } = context;
  /** @type {[string, string][]} */
  const ids = [
    ['form32_shoulder', '様式3-2の記載漏れ'],
    ['form32_choices', '様式3-2のチェック漏れ'],
    ['form32_requirements', '様式3-2の症例の内訳'],
    ['form32_reports', '様式3-2のレポートとの一致'],
  ];
  if (!form32) return ids.map(([id, label]) => skipped(id, label, ['form32']));
  const rows = (form32.rows || []).filter((row) => Number.isInteger(row?.caseNumber));
  const tableMissing = !form32.tableFound || !rows.length;

  const blanks = [['申請日', form32.applicationDate], ['氏名', form32.name], ['生年月日', form32.birthDate], ['住所地都道府県', form32.prefecture]]
    .filter(([, field]) => !field?.filled).map(([label]) => label);
  const shoulder = blanks.length
    ? makeFindingsCheck(ids[0][0], ids[0][1], 'fail', [blankFinding(blanks)])
    : makeCheck(ids[0][0], ids[0][1], 'pass', '記載漏れはありません。');

  let choices;
  let requirements;
  if (tableMissing) {
    choices = tableUnreadable(makeCheck(ids[1][0], ids[1][1], 'unknown', '記入欄の表を読み取れません。'), 'form32');
    requirements = tableUnreadable(makeCheck(ids[2][0], ids[2][1], 'unknown', '記入欄の表を読み取れません。'), 'form32');
  } else {
    const problems = [];
    // 第1〜第5症例の行がそろい、重なっていないか(行を消した・見出しを書き換えたときに黙って通さない)
    const numbers = rows.map((row) => row.caseNumber);
    const missingRows = REQUIRED_CASE_NUMBERS.filter((number) => !numbers.includes(number));
    const duplicateRows = REQUIRED_CASE_NUMBERS.filter((number) => numbers.filter((value) => value === number).length > 1);
    if (missingRows.length) problems.push(finding(`第${missingRows.join('・第')}症例の行がありません。`));
    if (duplicateRows.length) problems.push(finding(`第${duplicateRows.join('・第')}症例の行が2つ以上あります。`));
    if (Number(form32.unnumberedRows) > 0) problems.push(finding(`症例番号を読み取れない行が${Number(form32.unnumberedRows)}つあります。`));
    for (const row of [...rows].sort((a, b) => a.caseNumber - b.caseNumber)) {
      const answers = row.answers || {};
      // ①が措置入院のときの②は、様式の注が「どちらにも☑の必要はない」とするだけで禁じていないので見ない
      const columns = answers[1] === '医療保護入院' ? [1, 2, 3, 4, 5, 6] : [1, 3, 4, 5, 6];
      const blank = columns.filter((column) => !answers[column]);
      const both = columns.filter((column) => answers[column] === 'both');
      const names = (list) => list.map((column) => FORM32_LABELS[column]).join('・');
      // 列がすべて空欄の症例は、列を並べず1文にする(書き始める前の様式で、同じ並びが5行続かないように)。
      // 見ない②にだけチェックがあるときは「どの列にも」と言わない
      const allBlank = [1, 2, 3, 4, 5, 6].every((column) => !answers[column]);
      if (allBlank) problems.push(finding(`第${row.caseNumber}症例は、どの列にもチェックがありません。`));
      else if (blank.length) problems.push(finding(`第${row.caseNumber}症例の${names(blank)}にチェックがありません。`));
      if (both.length) problems.push(finding(`第${row.caseNumber}症例の${names(both)}は、両方の選択肢にチェックがあります。`));
    }
    choices = problems.length
      ? makeFindingsCheck(ids[1][0], ids[1][1], 'fail', problems)
      : makeCheck(ids[1][0], ids[1][1], 'pass', `${rows.length}症例とも、チェック漏れはありません。`);
    const count = (column, value) => rows.filter((row) => row.answers?.[column] === value).length;
    const olderCount = count(3, '申請日の1年前より前');
    const shortfalls = [
      count(1, '措置入院') < 1 ? `${FORM32_LABELS[1]}が「措置入院」の症例が1例もありません。` : null,
      count(1, '医療保護入院') < 1 ? `${FORM32_LABELS[1]}が「医療保護入院」の症例が1例もありません。` : null,
      rows.filter((row) => row.answers?.[1] === '医療保護入院' && row.answers?.[2] === '該当').length < 1 ? `${FORM32_LABELS[1]}が「医療保護入院」で${FORM32_LABELS[2]}が「該当」の症例が1例もありません。` : null,
      count(3, '申請前1年以内') < 1 ? `${FORM32_LABELS[3]}が「申請前1年以内」の症例が1例もありません。` : null,
      olderCount === 1 ? `${FORM32_LABELS[3]}が「申請日の1年前より前」の症例が1例しかありません。あと1例必要です。` : null,
      olderCount === 0 ? `${FORM32_LABELS[3]}が「申請日の1年前より前」の症例が1例もありません。あと2例必要です。` : null,
    ].filter((text) => text !== null).map((text) => finding(text));
    requirements = shortfalls.length
      ? makeFindingsCheck(ids[2][0], ids[2][1], 'fail', shortfalls)
      : makeCheck(ids[2][0], ids[2][1], 'pass', '措置入院・医療保護入院・立会い・従事した時期について、必要な症例がすべてそろっています。');
  }

  let reports;
  if (!cases.length) reports = skipped(ids[3][0], ids[3][1], ['reports']);
  else if (tableMissing) reports = tableUnreadable(makeCheck(ids[3][0], ids[3][1], 'unknown', '記入欄の表を読み取れません。'), 'form32');
  else reports = compareForm32WithReports(ids[3], rows, cases, form32);
  return [shoulder, choices, requirements, reports];
}

// 様式3-2の各行を、同じ症例番号のケースレポートと比べる。両方が読めた項目だけを比べる
function compareForm32WithReports([id, label], rows, cases, form32) {
  const mismatches = [];
  let compared = 0;
  const applicationDate = form32.applicationDate?.value || null;
  for (const entry of [...cases].sort((a, b) => (a.caseNumber ?? 99) - (b.caseNumber ?? 99))) {
    if (!Number.isInteger(entry.caseNumber)) continue;
    // 同じ症例番号の行が2つ以上あると、どちらがこの症例か決められないので比べない(行の重なりは「チェック漏れ」で知らせる)
    const matching = rows.filter((item) => item.caseNumber === entry.caseNumber);
    if (matching.length !== 1) continue;
    const row = matching[0];
    const answers = row.answers || {};
    // [列, 様式3-2の答え, ケースレポートから決まる答え, ケースレポートのどこから決めたか]
    // ケースレポートの側も様式3-2と同じ選択肢の語で見せ、どこから決めたかを（）に添える(語が違うと、並べても見比べられないため)
    const pairs = [];
    pairs.push([1, answers[1], entry.admissionType, '表紙']);
    if (entry.admissionType === '医療保護入院' && typeof entry.attendedDesignatedExam === 'boolean') {
      pairs.push([2, answers[2], entry.attendedDesignatedExam ? '該当' : '非該当', `関係法規欄で「${entry.attendedDesignatedExam ? '立ち会った' : '立ち会っていない'}」`]);
    }
    const period = startPeriodOf(entry.careStart, entry.applicationDate || applicationDate);
    const periodAnswer = period === 'recent' ? '申請前1年以内' : (period === 'older' ? '申請日の1年前より前' : null);
    pairs.push([3, answers[3], periodAnswer, `診療開始日 ${entry.careStart}`]);
    pairs.push([4, answers[4], booleanAnswer(entry.childCase), '生年月日と表紙の期間から判定']);
    // ⑤・⑥は「望ましい」症例として出すかの選択で、当たっていても非該当にできる(⑥は様式の注に、出さないなら非該当とある)。
    // そのため、該当なのにケースレポートに当たる記載がない向きだけを食い違いにする
    if (entry.voluntaryAfter === false) pairs.push([5, answers[5], '非該当', '表紙の入院形態に任意入院への変更なし']);
    if (entry.outpatient === false) pairs.push([6, answers[6], '非該当', '表紙の通院の欄に記載なし']);
    for (const [column, written, expected, source] of pairs) {
      if (!written || written === 'both' || !expected) continue;
      compared += 1;
      if (written !== expected) mismatches.push(finding(`第${entry.caseNumber}症例の${FORM32_LABELS[column]}が一致しません。`, [['様式3-2', written], ['ケースレポート', `${expected}（${source}）`]]));
    }
  }
  if (mismatches.length) return makeFindingsCheck(id, label, 'fail', mismatches);
  if (!compared) return makeCheck(id, label, 'unknown', 'ケースレポートと比較できる欄がありません。');
  // 数え方を「か所」にする(「項目」は判定の一覧の項目の数と紛れるため)
  return makeCheck(id, label, 'pass', `ケースレポートと比較した${compared}か所は、すべて一致しています。`);
}

function booleanAnswer(value) {
  if (value === true) return '該当';
  if (value === false) return '非該当';
  return null;
}

// ── 様式1-1 ──

// 研修の修了証は、発行年月日の翌日から3年以内の申請に使える(厚生労働省「指定医の新規申請における提出書類」)
const TRAINING_VALID_YEARS = 3;
// 精神保健福祉法第18条第1項第1号・第2号(事務取扱要領 6(1)③④): 5年以上の診断又は治療、3年以上の精神障害の診断又は治療
const REQUIRED_TOTAL_MONTHS = 60;
const REQUIRED_PSYCHIATRIC_MONTHS = 36;

function form11Checks(context) {
  const { form11 } = context;
  const ids = [
    ['form11_blanks', '様式1-1の記載漏れ'],
    ['form11_age', '様式1-1の年齢'],
    ['form11_periods', '様式1-1の従事した期間'],
    ['form11_totals', '様式1-1の期間の合計'],
    ['form11_experience', '従事年数（合計5年以上・精神障害者の診断治療3年以上）'],
    ['form11_training', '研修の時期（修了から3年以内）'],
  ];
  if (!form11) return ids.map(([id, label]) => skipped(id, label, ['form11']));
  // 申請の要件の2項目は、要件ごとに確かめていないことが見えるよう1行ずつ残す。記入の4項目は表ごとの1行にまとめる(foldUnreadableTables)
  if (!form11.tableFound) {
    return ids.map(([id, label]) => (REQUIREMENT_CHECK_IDS.has(id)
      ? makeCheck(id, label, 'unknown', form11.layoutUnknown ? '様式1-1の行の見出しに、このアプリが対応していないものがあるため、判定できません。' : '様式1-1の表を読み取れないため、判定できません。')
      : tableUnreadable(makeCheck(id, label, 'unknown', '様式1-1の表を読み取れません。'), 'form11')));
  }
  const applicationDate = form11.applicationDate?.value || null;
  const psychiatric = form11.psychiatric || { rows: [], total: {} };
  const other = form11.other || { rows: [], total: {} };

  const blanks = [
    ['申請日', form11.applicationDate], ['氏名', form11.name], ['現住所', form11.address], ['生年月日', form11.birthDate], ['年齢', form11.age],
    ['医籍登録年月日', form11.registration?.date], ['医籍登録番号', form11.registration?.number],
    ['現在の勤務先の所在地', form11.workplace?.address], ['現在の勤務先の名称', form11.workplace?.name],
    ['研修の受講', form11.training],
  ].filter(([, field]) => !field?.filled).map(([label]) => label);
  if (!psychiatric.rows?.length) blanks.push('精神障害者の診断治療に従事した期間');
  // 書きかけの行(期間だけ・病院名だけ)。どちらの欄の行かを添える(精神障害者の欄の期間そのものの空欄と見分けるため)
  const rowBlanks = new Set();
  for (const [block, rows] of [['精神障害者の診断治療の欄', psychiatric.rows], ['その他の欄', other.rows]]) {
    for (const row of rows || []) {
      if (!row.hospital) rowBlanks.add(`${block}の従事した病院等の名称`);
      if (row.empty) rowBlanks.add(`${block}の従事した期間`);
    }
  }
  blanks.push(...rowBlanks);
  if (!psychiatric.total?.filled) blanks.push('精神障害者の診断治療に従事した期間の計');
  if ((other.rows || []).length && !other.total?.filled) blanks.push('その他の診断治療に従事した期間の計');
  if (!form11.grandTotal?.filled) blanks.push('合計');
  const blankCheck = blanks.length
    ? makeFindingsCheck(ids[0][0], ids[0][1], 'fail', [blankFinding(blanks)])
    : makeCheck(ids[0][0], ids[0][1], 'pass', '記載漏れはありません。');

  let ageCheck;
  const birth = form11.birthDate?.value;
  const age = form11.age?.value;
  if (!isIsoDate(birth) || !isIsoDate(applicationDate) || !Number.isInteger(age)) {
    // 読めなかった欄だけを挙げる(どれを直せばよいかを読む人に探させないため)
    const unreadableFields = [isIsoDate(birth) ? null : '生年月日', isIsoDate(applicationDate) ? null : '申請日', Number.isInteger(age) ? null : '年齢'].filter(Boolean);
    ageCheck = makeCheck(ids[1][0], ids[1][1], 'unknown', `${unreadableFields.join('・')}を読み取れません。`);
  } else {
    const expected = yearsBetween(birth, applicationDate);
    ageCheck = expected === age
      ? makeCheck(ids[1][0], ids[1][1], 'pass', `申請日時点の満年齢：${expected}歳。`)
      : makeFindingsCheck(ids[1][0], ids[1][1], 'fail', [finding('年齢が一致しません。', [['様式1-1', `${age}歳`], ['生年月日と申請日から計算', `${expected}歳`]])]);
  }

  const applicationMonth = isIsoDate(applicationDate) ? applicationDate.slice(0, 7) : null;
  const registrationDate = isIsoDate(form11.registration?.date?.value) ? form11.registration.date.value : null;
  // 従事を始めた月は、その月の1日からでなければ数えない(記載上の留意事項)ので、登録が月の途中なら登録の翌月から書ける
  const firstCountableMonth = registrationDate
    ? (registrationDate.endsWith('-01') ? registrationDate.slice(0, 7) : addMonthsIso(registrationDate, 1).iso.slice(0, 7))
    : null;
  const allRows = [...(psychiatric.rows || []).map((row) => ({ ...row, block: '精神障害者の診断治療の欄' })), ...(other.rows || []).map((row) => ({ ...row, block: 'その他の欄' }))];
  // 同じ種類の誤りは1文にまとめ、当たる行を「欄／病院名：期間」で下に並べる(行ごとに1文にすると、同じ医籍登録の日などが何度も出るため)
  const reversed = [];
  const afterApplication = [];
  const beforeRegistration = [];
  const unreadable = [];
  let checkedRows = 0;
  let startsInRegistrationMonth = false;
  allRows.forEach((row) => {
    const name = `${row.block}／${row.hospital || '病院名のない行'}`;
    if (row.empty) return; // 期間が空の行は記載漏れで知らせる
    if (row.incomplete || !row.start) { unreadable.push([row.block, row.hospital || '病院名のない行']); return; }
    const end = row.end || (row.ongoing ? applicationMonth : null);
    checkedRows += 1;
    const period = [name, `${row.start}〜${row.end || (row.ongoing ? '現在' : '')}`];
    // 「現在」まで続く行は申請日の月を終わりとして比べるので、比べた月を添える(添えないと、なぜ逆なのか読めない)
    if (end && row.start > end) reversed.push(row.end ? period : [name, `${row.start}〜現在（申請日の月：${end}）`]);
    if (applicationMonth && row.end && row.end > applicationMonth) afterApplication.push(period);
    if (firstCountableMonth && row.start < firstCountableMonth) {
      beforeRegistration.push(period);
      if (registrationDate && row.start === registrationDate.slice(0, 7)) startsInRegistrationMonth = true;
    }
  });
  const periodProblems = [
    ...(reversed.length ? [finding('開始の年月が、終了の年月より後になっている行があります。', reversed)] : []),
    ...(afterApplication.length ? [finding(`終了の年月が、申請日（${applicationDate}）の月より後になっている行があります。`, afterApplication)] : []),
    // 始めの月は1日から数えるので、登録が月の途中ならその月の行も登録より前から始まっていることになる
    ...(beforeRegistration.length ? [finding(`医籍登録（${registrationDate}）より前から始まっている行があります。`, beforeRegistration)] : []),
    // 登録と同じ月から書いた行は、数え方を知らないと誤りに見えないので、決まりを1文で添える
    ...(startsInRegistrationMonth ? [finding('開始の月は、その月の1日から数えます。医籍登録が月の途中の場合は、翌月から記載できます。')] : []),
  ];
  // 確かめた中身を言う(申請日・医籍登録を読めないときは、その前後は見ていない)
  const passText = applicationMonth && firstCountableMonth ? 'どの行の期間も、医籍登録から申請日までに収まっています。'
    : (applicationMonth ? '申請日より後に終わる行はありません。'
      : (firstCountableMonth ? 'どの行の期間も、医籍登録以後に開始しています。' : 'どの行も、開始と終了の年月が正しい順に記載されています。'));
  let periodCheck;
  if (periodProblems.length) periodCheck = makeFindingsCheck(ids[2][0], ids[2][1], 'fail', periodProblems);
  else if (unreadable.length) periodCheck = makeFindingsCheck(ids[2][0], ids[2][1], 'unknown', [finding('年月を読み取れない行があります。', unreadable)]);
  // 行はあっても期間がすべて空なら、確かめた行がないので「どの行も…」とは言わない
  else if (!checkedRows) periodCheck = makeCheck(ids[2][0], ids[2][1], 'unknown', '従事した期間が記載されていないか、読み取れません。');
  else periodCheck = makeCheck(ids[2][0], ids[2][1], 'pass', passText);

  // 精神障害者の欄に行が1つもないときは、行から数えられないので書かれた計を使う(その他の欄は空でもよい)
  const psychiatricBlock = (psychiatric.rows || []).length ? blockMonths(psychiatric.rows, applicationMonth) : null;
  const otherBlock = blockMonths(other.rows, applicationMonth);
  const joinBlocks = (a, b) => (a && b ? { sum: a.sum + b.sum, calendar: new Set([...a.calendar, ...b.calendar]) } : null);
  const grandBlock = joinBlocks(psychiatricBlock, otherBlock);
  // 「現在」まで続く行は、書いた月の前の月までで計を出すこともあるので、申請日の前の月までで数えた値も受け付ける
  const previousMonth = isIsoDate(applicationDate) ? addMonthsIso(`${applicationMonth}-01`, -1).iso.slice(0, 7) : null;
  const hasOngoing = [...(psychiatric.rows || []), ...(other.rows || [])].some((row) => row.ongoing);
  const alternate = (rows) => (hasOngoing && previousMonth ? blockMonths(rows, previousMonth) : null);
  const psychiatricAlt = (psychiatric.rows || []).length ? alternate(psychiatric.rows) : null;
  const otherAlt = alternate(other.rows);
  const valuesOf = (block) => (block ? [block.sum, block.calendar.size] : []);
  const totalProblems = [];
  let totalsKnown = true;
  // 期間が重なる行(掛け持ちなど)があると、行の足し算と暦の月数が違う。どちらで書いた計も受け付ける
  const compareTotal = (label, months, field, extra = []) => {
    if (!months || !field?.filled) { totalsKnown = false; return; }
    const calendar = months.calendar.size;
    if (field.months === months.sum || field.months === calendar || extra.includes(field.months)) return;
    // 値の行は、比べた2つ(様式に書いた計か合計と、各行の足し算)を言う
    const values = [[`様式1-1の${label === '合計' ? '合計' : '計'}`, formatMonths(field.months)], ['各行の期間を足した値', formatMonths(months.sum)]];
    if (calendar !== months.sum) values.push(['期間の重なりを除いた値', formatMonths(calendar)]);
    totalProblems.push(finding(`${label}が、各行の期間から計算した値と一致しません。`, values));
  };
  const otherUsed = (other.rows || []).length > 0 || Boolean(other.total?.filled);
  compareTotal('精神障害者の診断治療に従事した期間の計', psychiatricBlock, psychiatric.total, valuesOf(psychiatricAlt));
  if (otherUsed) compareTotal('その他の診断治療に従事した期間の計', otherBlock, other.total, valuesOf(otherAlt));
  // 合計は、書かれた2つの「計」の和で書いても通す(片方の欄だけ重なりを除いて書いたときも食い違いにしない)。
  // その他の欄に行があるのに計が空欄なら、和は作らない(精神障害者の計だけの和で合計の誤りを見逃さないため)
  const otherTotalOk = !otherUsed || (other.total?.filled && Number.isInteger(other.total.months));
  const writtenSum = psychiatric.total?.filled && Number.isInteger(psychiatric.total.months) && otherTotalOk
    ? psychiatric.total.months + (other.total?.filled ? other.total.months : 0)
    : null;
  compareTotal('合計', grandBlock, form11.grandTotal, [...(writtenSum === null ? [] : [writtenSum]), ...valuesOf(joinBlocks(psychiatricAlt, otherAlt))]);
  let totalCheck;
  // 月の数え方は記載上の留意事項による(始めた月から終えた月まで)。足し算の値の読み方として、最後に1文で添える
  if (totalProblems.length) totalCheck = makeFindingsCheck(ids[3][0], ids[3][1], 'fail', [...totalProblems, finding('各行の月数は、従事を開始した月から終了した月までで数えています。')]);
  // 「現在」まで続く行は申請日の月まで数えるので、申請日を読めないと期間を読めても数えられない。読めないのが期間でないことを言う
  // 年月を読めない行もあれば、それも言う(申請日を直しても数えられないため)
  else if (!applicationMonth && hasOngoing) {
    const unreadableRow = [...(psychiatric.rows || []), ...(other.rows || [])].some((row) => !row.empty && (row.incomplete || !row.start));
    totalCheck = makeCheck(ids[3][0], ids[3][1], 'unknown', `申請日を読み取れないため、「現在」まで続く行の月数を計算できません。${unreadableRow ? '年月を読み取れない行もあります。' : ''}`);
  }
  else if (!totalsKnown || !psychiatricBlock || !grandBlock) totalCheck = makeCheck(ids[3][0], ids[3][1], 'unknown', '従事した期間か、期間の「計」「合計」を読み取れません。');
  // 通すのは書かれた値が数えた値のどれかと合うときなので、見せるのは書かれた値にする(足し算と暦の月数が違うこともあるため)
  else totalCheck = makeCheck(ids[3][0], ids[3][1], 'pass', `「計」と「合計」は、各行の期間と一致しています（精神障害者の診断治療に従事した期間の計：${formatMonths(psychiatric.total.months)}、合計：${formatMonths(form11.grandTotal.months)}）。`);

  // 年数の要件は、同じ月を2度数えないよう、重なりを除いた暦の月数で数える(同じ期間の掛け持ちは合算できない。事務取扱要領1(3)イ)。
  // 行を読めないときは書かれた「計」「合計」を使う
  const psychiatricMonths = psychiatricBlock ? psychiatricBlock.calendar.size : (psychiatric.total?.filled ? psychiatric.total.months : null);
  const totalMonths = grandBlock ? grandBlock.calendar.size : (form11.grandTotal?.filled ? form11.grandTotal.months : null);
  let experienceCheck;
  if (psychiatricMonths === null || totalMonths === null) {
    experienceCheck = makeCheck(ids[4][0], ids[4][1], 'unknown', '従事した期間の年月を読み取れません。');
  } else {
    // 足りない方だけを1行ずつ並べ、要る年数とあと何か月かを添える
    const shortfalls = [
      totalMonths < REQUIRED_TOTAL_MONTHS ? ['合計', `${formatMonths(totalMonths)}（必要な5年に${formatShortfall(REQUIRED_TOTAL_MONTHS - totalMonths)}不足）`] : null,
      psychiatricMonths < REQUIRED_PSYCHIATRIC_MONTHS ? ['精神障害者の診断治療', `${formatMonths(psychiatricMonths)}（必要な3年に${formatShortfall(REQUIRED_PSYCHIATRIC_MONTHS - psychiatricMonths)}不足）`] : null,
    ].filter((item) => item !== null);
    experienceCheck = shortfalls.length
      ? makeFindingsCheck(ids[4][0], ids[4][1], 'fail', [finding('従事した期間が不足しています。', shortfalls)])
      : makeCheck(ids[4][0], ids[4][1], 'pass', `合計：${formatMonths(totalMonths)}、精神障害者の診断治療：${formatMonths(psychiatricMonths)}。`);
  }

  let trainingCheck;
  const training = form11.training || {};
  if (!isIsoDate(training.start) || !isIsoDate(training.end) || !isIsoDate(applicationDate)) {
    trainingCheck = makeCheck(ids[5][0], ids[5][1], 'unknown', '研修の受講日か申請日を読み取れません。');
  } else if (training.start > training.end) {
    trainingCheck = makeCheck(ids[5][0], ids[5][1], 'fail', `研修の受講開始日（${training.start}）が、終了日（${training.end}）より後になっています。`);
  } else if (training.end > applicationDate) {
    trainingCheck = makeCheck(ids[5][0], ids[5][1], 'fail', `研修の受講終了日（${training.end}）が、申請日より後になっています。`);
  } else {
    const limit = addYearsIso(training.end, TRAINING_VALID_YEARS);
    trainingCheck = applicationDate <= limit
      // 期限は修了証の発行年月日から数えるが、様式1-1に書くのは受講の日付なので、受講の終わりから数えた日を目安として見せる
      ? makeCheck(ids[5][0], ids[5][1], 'pass', `受講終了日：${training.end}。申請の期限の目安：${limit}。期限は、修了証の発行年月日の翌日から3年です。`)
      : makeCheck(ids[5][0], ids[5][1], 'fail', `受講終了日（${training.end}）から3年を過ぎています（${limit}まで）。期限は修了証の発行年月日の翌日から数えるため、修了証の日付を確認してください。`);
  }
  return [blankCheck, ageCheck, periodCheck, totalCheck, experienceCheck, trainingCheck];
}

// 行の月数(始めた月から終えた月まで。続いている行は申請日の月まで)。sum は行の足し算、calendar は重なりを除いた月の集まり。
// 読めない行があれば null
function blockMonths(rows, applicationMonth) {
  let sum = 0;
  const calendar = new Set();
  for (const row of rows || []) {
    const end = row.end || (row.ongoing ? applicationMonth : null);
    if (row.incomplete || !row.start || !end || row.start > end) return null;
    sum += monthIndex(end) - monthIndex(row.start) + 1;
    for (let index = monthIndex(row.start); index <= monthIndex(end); index += 1) calendar.add(index);
  }
  return { sum, calendar };
}

function monthIndex(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  return year * 12 + month - 1;
}

function formatMonths(total) {
  const years = Math.floor(total / 12);
  const months = total % 12;
  return `${years}年${months}ヶ月`;
}

// 足りない月数は、0の年や月を書かない(「0年9ヶ月」より「9ヶ月」のほうが一目で読めるため)
function formatShortfall(total) {
  const years = Math.floor(total / 12);
  const months = total % 12;
  return `${years ? `${years}年` : ''}${months || !years ? `${months}ヶ月` : ''}`;
}

// 同じ月日の n 年後(2月29日は平年なら2月28日)
function addYearsIso(isoDate, years) { return subtractYears(isoDate, -years); }

// ── 様式1-1と様式3-2 ──

function checkFormsIdentity({ form11, form32 }) {
  const id = 'forms_identity';
  const label = '申請者情報の一致（様式1-1と様式3-2）';
  const missing = [form11 ? null : 'form11', form32 ? null : 'form32'].filter(Boolean);
  if (missing.length) return skipped(id, label, missing);
  // [項目, 比べる値(様式1-1), 比べる値(様式3-2), 見せる値(様式1-1), 見せる値(様式3-2)]
  const pairs = [
    ['氏名', normalizeName(form11.name?.value), normalizeName(form32.name?.value), form11.name?.value, form32.name?.value],
    ['生年月日', form11.birthDate?.value || null, form32.birthDate?.value || null, form11.birthDate?.value, form32.birthDate?.value],
    // 都道府県は「東京」「愛知」のように「都・府・県」を省いて書いても同じとみなす
    ['都道府県', prefectureKey(form11.prefecture), prefectureKey(form32.prefecture?.value), form11.prefecture, form32.prefecture?.value],
  ];
  const mismatches = pairs.filter(([, a, b]) => a && b && a !== b)
    .map(([name, , , shown11, shown32]) => finding(`${name}が一致しません。`, [['様式1-1', shown11], ['様式3-2', shown32]]));
  // どちらの様式で読めないかを言う(直す・確かめる先の様式が分かるように)
  // 読めない様式の組み合わせが同じ項目は1文にまとめる(両方で読めない項目を2文に分けないため)
  const unreadableGroups = new Map();
  for (const [name, a, b] of pairs) {
    const forms = [a ? null : '様式1-1', b ? null : '様式3-2'].filter(Boolean).join('と');
    if (forms) unreadableGroups.set(forms, [...(unreadableGroups.get(forms) || []), name]);
  }
  const unreadable = [...unreadableGroups].map(([forms, names]) => finding(`${forms}の${names.join('・')}を読み取れません。`));
  if (mismatches.length) return makeFindingsCheck(id, label, 'fail', mismatches);
  if (unreadable.length) return makeFindingsCheck(id, label, 'unknown', unreadable);
  return makeCheck(id, label, 'pass', '氏名・生年月日・都道府県が一致しています。');
}

// ── 様式1-1とケースレポート ──

// 各症例の担当期間(⑦-1・⑧-1)が、様式1-1の精神障害者の診断治療に従事した期間のうち、表紙④と同じ病院の行に入っているか。
// 様式1-1は月単位で書き、始めの月は1日からでなければ数えない決まりなので、始めは1か月ゆとりを持って比べる
function checkWorkPeriods({ cases, form11 }) {
  const id = 'work_periods';
  const label = '担当期間（従事した期間に収まるか）';
  const missing = [cases.length ? null : 'reports', form11 ? null : 'form11'].filter(Boolean);
  if (missing.length) return skipped(id, label, missing);
  // 表や従事した期間の行を読めないときは、どの症例も比べられないので判定不能にする(不適合にしない)
  if (!form11.tableFound) return tableUnreadable(makeCheck(id, label, 'unknown', '様式1-1の表を読み取れません。'), 'form11');
  const applicationDate = form11.applicationDate?.value || null;
  const allRows = form11.psychiatric?.rows || [];
  if (!allRows.length) return makeCheck(id, label, 'unknown', '様式1-1の「精神障害者の診断治療に従事した期間」が記載されていないか、読み取れません。');
  // 年月を読めない行・「現在」まで続くのに申請日を読めない行は、その病院の症例を確かめられない
  const endOf = (row) => row.end || (row.ongoing && applicationDate ? applicationDate.slice(0, 7) : null);
  const readable = (row) => row.start && !row.incomplete && endOf(row);
  // 外の期間と見つからない病院は、症例の番号順に1つの並びにする(比べられない症例は最後に、理由ごとの行にまとめる)
  const items = [];
  let outsideFound = false;
  // 入っていた症例は、比べた様式1-1の病院と期間ごとにまとめる(適合のときに、どの病院のどの期間と照らしたかを見せるため)。見出し → 症例の行
  const matchedGroups = new Map();
  // 比べられない症例は、理由ごとに1行にする(直す先が理由で違うため)。理由が2つ以上あれば、どれも挙げる。理由 → 症例の名前
  const unknownByReason = new Map();
  const markUnknown = (reasons, name) => {
    for (const reason of reasons) unknownByReason.set(reason, [...(unknownByReason.get(reason) || []), name]);
  };
  // 読めない行の理由。「現在」まで続く行は、申請日を読めないと終わりが決まらない(期間そのものは読めている)
  // 期間が空の行は、読めない行とは分けて言う(記載漏れの点検と同じく、書けば直るため)。
  // どれにも当たらない読めない行は、比べられない症例を黙って通さないよう、読めない行として言う
  const unreadableReasons = (rows) => {
    const reasons = [
      rows.some((row) => row.ongoing && !applicationDate && row.start && !row.incomplete) ? '様式1-1の申請日を読み取れず、「現在」まで続く行の終了の年月が決まらない' : null,
      rows.some((row) => row.empty) ? '様式1-1に、期間が記載されていない行がある' : null,
      rows.some((row) => !row.empty && (row.incomplete || !row.start)) ? '様式1-1に、年月を読み取れない行がある' : null,
    ].filter((reason) => reason !== null);
    return reasons.length || !rows.length ? reasons : ['様式1-1に、年月を読み取れない行がある'];
  };
  for (const entry of [...cases].sort((a, b) => (a.caseNumber ?? 99) - (b.caseNumber ?? 99))) {
    const name = caseName(entry);
    if (!entry.institution || !entry.careStart) { markUnknown(['ケースレポートの表紙の病院か担当期間を読み取れない'], name); continue; }
    const hospitalRows = allRows.filter((row) => row.hospital && sameHospital(row.hospital, entry.institution) === 'same');
    // 片方がもう一方を含むだけの名前(「合成病院」と「第二合成病院」など)は、同じ病院とも別の病院とも決めない
    const similarRows = allRows.filter((row) => row.hospital && sameHospital(row.hospital, entry.institution) === 'similar');
    const unreadableHospitalRows = hospitalRows.filter((row) => !readable(row));
    if (unreadableHospitalRows.length) { markUnknown(unreadableReasons(unreadableHospitalRows), name); continue; }
    if (!hospitalRows.length) {
      // 病院名は「○○大学医学部附属病院」と「○○大学病院」のように書き方が揺れるので、当たる行がないと言い切らず判定不能にする
      // (似た名前の行だけがあるときも同じ)
      items.push(finding(`${name}の病院名が、様式1-1に見つかりません。表記が異なるだけの場合は、修正は不要です。`, [['ケースレポートの表紙', entry.institution]]));
      continue;
    }
    const intervals = mergeIntervals(hospitalRows.map((row) => ({
      start: `${addMonthsIso(`${row.start}-01`, -1).iso}`,
      end: lastDayOf(/** @type {string} */ (endOf(row))),
    })));
    // [始め, 比べる終わり, 欄の名前, 書かれた終わり]。終わりのない期間は申請日まで続くとして比べる
    const periods = [[entry.careStart, entry.careEnd || applicationDate || entry.careStart, '入院中の担当期間', entry.careEnd]];
    if (entry.outpatientStart) periods.push([entry.outpatientStart, entry.outpatientEnd || applicationDate || entry.outpatientStart, '通院の担当期間', entry.outpatientEnd]);
    const outside = periods.filter(([start, end]) => !intervals.some((interval) => interval.start <= start && end <= interval.end));
    // 病院名のない行や年月を読めない行があれば、それが同じ病院の続きの期間かもしれないので、外と言い切らず判定不能にする
    if (outside.length) {
      const reasons = [
        similarRows.length ? '様式1-1に病院名の似た別の行があり、同じ病院か判断できない' : null,
        allRows.some((row) => !row.hospital) ? '様式1-1に、病院名が記載されていない行がある' : null,
        ...unreadableReasons(allRows.filter((row) => !readable(row))),
      ].filter((reason) => reason !== null);
      if (reasons.length) { markUnknown(reasons, name); continue; }
    }
    // 比べた様式1-1の行も並べる(どちらの期間を直せばよいかを、2つを見比べて決められるように)
    const form11Periods = hospitalRows.map((row) => `${row.start}〜${row.end || '現在'}`).join('、');
    // 終わりのない期間は申請日まで続くとして比べた。申請日も読めないときは始めの日だけで比べたので、そのとおりに言う
    const shownPeriod = (start, writtenEnd) => `${start}〜${writtenEnd || (applicationDate ? '（申請日まで）' : '（終了日の記載なし）')}`;
    for (const [start, , field, writtenEnd] of outside) {
      outsideFound = true;
      items.push(finding(`${name}の${field}が、様式1-1の同じ病院で従事した期間に収まっていません。`, [['ケースレポートの表紙', shownPeriod(start, writtenEnd)], ['様式1-1', form11Periods]]));
    }
    if (!outside.length) {
      // 病院名は様式1-1の書き方で出す(照らした行を様式の上で探せるように)。
      // 書き方の違う行を同じ病院とみなしたときは「／」で区切る(病院名の中の「・」と見分けるため)
      const heading = `${[...new Set(hospitalRows.map((row) => row.hospital))].join('／')}（様式1-1：${form11Periods}）`;
      const [inpatient, outpatient] = periods;
      const line = shownPeriod(inpatient[0], inpatient[3]) + (outpatient ? `、通院 ${shownPeriod(outpatient[0], outpatient[3])}` : '');
      matchedGroups.set(heading, [...(matchedGroups.get(heading) || []), [name, line]]);
    }
  }
  // 症例を行の名前に、理由を値にして並べる(症例が多いと1文が長くなり、理由が2つ以上だと1文に入らないため)
  if (unknownByReason.size) items.push(finding('比較していない症例があります。', [...unknownByReason].map(([reason, names]) => [names.join('・'), reason])));
  if (outsideFound) return makeFindingsCheck(id, label, 'fail', items);
  if (items.length) return makeFindingsCheck(id, label, 'unknown', items);
  // 病院ごとに、様式1-1の期間の下へその病院の症例の担当期間を並べる(包む期間から包まれる期間へ、上から下にたどって確かめられるように)
  return makeFindingsCheck(id, label, 'pass', [...matchedGroups].map(([heading, lines]) => finding(heading, lines)));
}

// 病院名は、前に付いた法人名(「医療法人社団○○会 」のように空白で区切ったもの)・法人の種類の語・「（協力型）」の付記・
// 空白・括弧(丸括弧とかぎ括弧)・中黒「・」を除いて比べる。同じなら 'same'、4字以上の短い方が長い方に含まれるだけなら 'similar'(「第二」「分院」が付いた別の病院かもしれない)
function sameHospital(a, b) {
  const clean = (text) => String(text || '').normalize('NFKC')
    .replace(/\S*法人\S*\s+/g, '')
    .replace(/[(（]協力型[)）]/g, '')
    .replace(/(社会医療法人|医療法人|地方独立行政法人|独立行政法人|国立研究開発法人|公益財団法人|一般財団法人|社会福祉法人|学校法人|国立大学法人|社団|財団)/g, '')
    .replace(/[\s()（）「」・]/g, '');
  const x = clean(a);
  const y = clean(b);
  const shorter = x.length < y.length ? x : y;
  if (!x || !y) return null;
  if (x === y) return 'same';
  return shorter.length >= 4 && (x.includes(y) || y.includes(x)) ? 'similar' : null;
}

function lastDayOf(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

// 続いている(次の行の始めが前の行の終わりの翌月以前)行をつなぐ
function mergeIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => (a.start < b.start ? -1 : 1));
  const merged = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last && interval.start <= addMonthsIso(last.end, 1).iso) last.end = interval.end > last.end ? interval.end : last.end;
    else merged.push({ ...interval });
  }
  return merged;
}

// ── 共通 ──

// 申請の要件の項目(画面の「申請の要件」の段。app/public/app-set.js の SET_REQUIREMENT_IDS と同じ)のうち、様式1-1の表から決めるもの
const REQUIREMENT_CHECK_IDS = new Set(['form11_experience', 'form11_training']);

// 様式の表を読めないために判定不能にした点検の印
function tableUnreadable(check, form) {
  return { ...check, tableUnreadable: form };
}

// 表を読めない原因は表ごとに1つなので、その表で判定不能にした記入の点検を1行にまとめる
// (同じ理由の判定不能が何行も並ぶと、直す所が多いように見え、件数も大げさになるため)。
// 行は最初の点検の位置に置き、確かめていない項目は短い名前で並べる。
// 表の形が対応する様式と違う(layoutUnknown)ときは、表を直す案内では直せない(様式の改定のことがある)ので、別の見出しと文にする。
// その説明は、確かめていない項目と、場合ごとの次にすることを1行ずつに分ける(画面で改行する)
const UNREADABLE_TABLES = Object.freeze({
  form11: {
    id: 'form11_table',
    label: '様式1-1の表を読み取れません',
    next: '表の行や列を追加・分割している場合は、元の様式の表に戻してください。',
    layoutLabel: '様式1-1の行の見出しに、このアプリが対応していないものがあります',
    layoutNext: '様式が新しくなっている場合は、アプリをアップデートしてください。\n行の見出しを書き換えている場合は、元に戻してください。',
  },
  form32: {
    id: 'form32_table',
    label: '様式3-2の記入欄の表を読み取れません',
    next: '行の見出し（第1症例〜第5症例）を書き換えたり、表を分割したりしている場合は、元の様式の表に戻してください。',
    layoutLabel: '様式3-2の文や表に、このアプリが対応していないものがあります',
    layoutNext: '様式が新しくなっている場合は、アプリをアップデートしてください。\n文や表を書き換えている場合は、元に戻してください。',
  },
});
function foldUnreadableTables(checks, forms) {
  for (const [form, table] of Object.entries(UNREADABLE_TABLES)) {
    const folded = checks.filter((check) => check.tableUnreadable === form);
    if (!folded.length) continue;
    const names = folded.map((check) => SHORT_LABELS[check.id] || check.label);
    const layout = Boolean(forms[form]?.layoutUnknown);
    const unchecked = `${names.length}項目を判定できません：${names.join('、')}。`;
    const row = layout
      ? makeCheck(table.id, table.layoutLabel, 'unknown', `${unchecked}\n${table.layoutNext}`)
      : makeCheck(table.id, table.label, 'unknown', `表を読み取れないため、${unchecked}${table.next}`);
    const index = checks.indexOf(folded[0]);
    checks.splice(index, 1, row);
    for (const check of folded.slice(1)) checks.splice(checks.indexOf(check), 1);
  }
}

// 点検の短い名前。足りない書類で確かめていない項目の帯にはこの名前を並べ、判定の一覧の見出しもこの名前に
// 書類の名前(「様式1-1の」)か基準(「（1例以上）」)を足しただけにする(帯で見た名前を一覧の中で探せるように)。
// 1つの点検に1つの名前を付け、帯の「あと〇項目」と、書類を足したあとに一覧に並ぶ項目の数をそろえる
const SHORT_LABELS = Object.freeze({
  case_numbers: '症例番号', application_dates: '申請日の一致',
  'admission_措置入院': '措置入院症例', 'admission_医療保護入院': '医療保護入院症例', iryohogo_attendance: '指定医診察の立会い',
  recent_cases: '申請前1年以内の症例', older_cases: '1年前より前の症例',
  form32_shoulder: '記載漏れ', form32_choices: 'チェック漏れ', form32_requirements: '症例の内訳', form32_reports: 'レポートとの一致',
  form11_blanks: '記載漏れ', form11_age: '年齢', form11_periods: '従事した期間', form11_totals: '期間の合計', form11_experience: '従事年数', form11_training: '研修の時期',
  forms_identity: '申請者情報の一致', work_periods: '担当期間',
});

// 日付は文字であることを先に確かめる(isIsoDate は値を文字にしてから見るので、配列なども通ってしまう)。
// 「2026-13-45」のような暦にない日付も除く(月の足し引きや年齢の計算が、ありえない値を出さないように)
const isDateString = (value) => {
  if (typeof value !== 'string' || !isIsoDate(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
// 様式の欄({ value, ... })の日付の値は、暦にある「YYYY-MM-DD」の文字だけを受け付ける(数値などで計算が止まらないように)
const dateFieldOf = (field) => (field && typeof field === 'object' ? { ...field, value: isDateString(field.value) ? field.value : null } : field);

// 画面から送られた様式の要約の形をそろえる(配列であるべき所が配列でなくても止まらないように)
// 年月は「YYYY-MM」の文字だけを受け付ける(数値や巨大な年が来ても、計算で止まったり長く回ったりしないように)
const isYearMonth = (value) => typeof value === 'string' && /^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(value);
function normalizePeriodRow(row) {
  return {
    ...row,
    start: isYearMonth(row.start) ? row.start : null,
    end: isYearMonth(row.end) ? row.end : null,
    incomplete: Boolean(row.incomplete) || (row.start != null && !isYearMonth(row.start)) || (row.end != null && !isYearMonth(row.end)),
    hospital: typeof row.hospital === 'string' ? row.hospital.slice(0, 200) : null,
  };
}

// 表の形が今の様式と違う(layoutKnown が false。様式3-2は列・注、様式1-1は行の見出し)なら、表を読めないものとして扱う。
// 古い列の意味で照らしたり、知っている項目だけで確かめたことにしたりしないため
const tableFoundOf = (form) => Boolean(form.tableFound) && form.layoutKnown !== false;
// 表はあるが形が対応する様式と違う(案内の文を分けるため)
const layoutUnknownOf = (form) => Boolean(form.tableFound) && form.layoutKnown === false;

function normalizeForm11(form) {
  if (!form || typeof form !== 'object') return null;
  const block = (value) => ({
    ...(value && typeof value === 'object' ? value : {}),
    rows: Array.isArray(value?.rows) ? value.rows.filter((row) => row && typeof row === 'object').slice(0, 20).map(normalizePeriodRow) : [],
  });
  const training = form.training && typeof form.training === 'object'
    ? { ...form.training, start: isDateString(form.training.start) ? form.training.start : null, end: isDateString(form.training.end) ? form.training.end : null }
    : form.training;
  return {
    ...form, tableFound: tableFoundOf(form), layoutUnknown: layoutUnknownOf(form), applicationDate: dateFieldOf(form.applicationDate), birthDate: dateFieldOf(form.birthDate), training,
    registration: form.registration && typeof form.registration === 'object' ? { ...form.registration, date: dateFieldOf(form.registration.date) } : form.registration,
    psychiatric: block(form.psychiatric), other: block(form.other),
  };
}

function normalizeForm32(form) {
  if (!form || typeof form !== 'object') return null;
  return {
    ...form, tableFound: tableFoundOf(form), layoutUnknown: layoutUnknownOf(form), applicationDate: dateFieldOf(form.applicationDate), birthDate: dateFieldOf(form.birthDate),
    rows: Array.isArray(form.rows) ? form.rows.filter((row) => row && typeof row === 'object') : [],
  };
}

function skipped(id, label, missing) {
  const names = missing.map((key) => MISSING_LABELS[key]).filter(Boolean);
  return { id, label, short: SHORT_LABELS[id] || label, status: 'skipped', detail: `${names.join('・')}がないため、判定できません。`, caseNumbers: [], missing };
}

function makeCheck(id, label, status, detail, matchedCases = []) {
  return {
    id,
    label,
    status,
    detail,
    caseNumbers: matchedCases.map((entry) => entry.caseNumber).filter(Number.isInteger).sort(),
  };
}

// 様式の記入の点検の説明。1つの問題を1つの文にし、比べた値は書類ごとに別の行で見せる(画面は items を改行して出す)。
// detail は同じ内容を1続きの文にしたもの
// values は [名前, 値] の組か、名前のない1行の文字。名前のない行は値だけを出す
function finding(text, values = []) {
  return { text, values: values.map((entry) => (Array.isArray(entry) ? { label: entry[0], value: String(entry[1]) } : { label: '', value: String(entry) })) };
}

// 空欄の欄は、3つまでは1文に並べ、それより多ければ欄を1行ずつ並べる(長い1文は、どこで区切るか読みにくいため)
function blankFinding(names) {
  return names.length <= 3 ? finding(`${names.join('・')}が記載されていないか、読み取れません。`) : finding('次の欄が記載されていないか、読み取れません。', names);
}

// 症例の呼び方。番号を読めないレポートはファイル名で呼ぶ
function caseName(entry) {
  return Number.isInteger(entry.caseNumber) ? `第${entry.caseNumber}症例` : `「${entry.name}」`;
}

function caseNames(entries) {
  return entries.map(caseName).join('・');
}

function makeFindingsCheck(id, label, status, items) {
  const detail = items.map((item) => (item.values.length ? `${item.text}${item.values.map((entry) => (entry.label ? `${entry.label}：${entry.value}` : entry.value)).join('、')}。` : item.text)).join('');
  return { ...makeCheck(id, label, status, detail), items };
}

function attendanceValue(checked) {
  const labels = (Array.isArray(checked) ? checked : []).map(normalize);
  const positive = labels.some((label) => label === '立ち会った');
  const negative = labels.some((label) => label === '立ち会っていない');
  return positive === negative ? null : positive;
}

function normalizeCase(entry = {}) {
  return {
    name: String(entry.name || 'report.docx').slice(0, 255),
    caseNumber: integerOrNull(entry.caseNumber),
    applicationDate: isoDateOrNull(entry.applicationDate),
    admissionType: admissionTypeOrNull(entry.admissionType),
    careStart: isoDateOrNull(entry.careStart),
    careEnd: isoDateOrNull(entry.careEnd),
    attendedDesignatedExam: typeof entry.attendedDesignatedExam === 'boolean' ? entry.attendedDesignatedExam : null,
    institution: typeof entry.institution === 'string' && entry.institution ? entry.institution.slice(0, 200) : null,
    outpatientStart: isoDateOrNull(entry.outpatientStart),
    outpatientEnd: isoDateOrNull(entry.outpatientEnd),
    outpatient: typeof entry.outpatient === 'boolean' ? entry.outpatient : null,
    childCase: typeof entry.childCase === 'boolean' ? entry.childCase : null,
    voluntaryAfter: typeof entry.voluntaryAfter === 'boolean' ? entry.voluntaryAfter : null,
  };
}

// 同じ月日の1年前(2月29日は2月28日)。計算は lib/docx/datemath.js
function subtractOneYear(isoDate) { return subtractYears(isoDate, 1); }

function integerOrNull(value) {
  const number = Number(value);
  return value !== null && value !== undefined && Number.isInteger(number) && number >= 1 && number <= 5 ? number : null;
}

function isoDateOrNull(value) {
  return isDateString(value) ? value : null;
}

function admissionTypeOrNull(value) {
  return ['措置入院', '医療保護入院'].includes(value) ? value : null;
}

function normalize(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, '').trim();
}

function prefectureKey(value) {
  const text = normalize(value);
  if (!text) return null;
  return text === '北海道' ? text : text.replace(/[都府県]$/, '') || null;
}

function normalizeName(value) {
  return normalize(value).replace(/[・･.,、]/g, '') || null;
}

module.exports = { evaluateApplicationSet, subtractOneYear, summarizeApplicationDocument, summarizeApplicationReport };
