'use strict';

// 日付・期限の記載チェック(一部が未記入の日付・前後関係・実在しない日付・届出の期限・入院期間との関係)

const { isoDate, parseDates, westernYear, WRITTEN_DATE_PATTERN } = require('../docx/reporttext');
const { admissionTypeOf: normalizeAdmissionType, admissionTypeUnique, isIsoDate, yearsBetween } = require('../docx/reportfacts');
const { addDaysIso, daysBetween } = require('../docx/datemath');
const { add, withBasis } = require('./issues');
const { coverMarks } = require('../docx/covermarkers');
const { COVER_DATE_FIELDS } = require('../docx/sections');
const { deadlineWithHolidayExtension } = require('./holidays');
const { excerpt } = require('./quotes');
const { admissionSpan, supervisionCovers, admissionsFullyRead, admissionBlankRows, dateCovered } = require('./coverfields');
const { legalQuestions, legalEventDates, questionRef } = require('./legalrows');
const { writtenDatesWithContext, bodySubmissions } = require('./bodytext');

// 表紙の日付の欄と関係法規欄の日付に、書き終えていない日付がないか(J-R03-071・J-N-S1-01 の記載漏れ)。次のどれかなら出す:
// ① 年・月・日の一部だけを書いた日付、② 年・月・日のどこかに●・×・？・XX・□ などの印を置いた日付(「●年●月●日」「2026年1●月2日」。
// あとで埋める印なので、使わない⑧-1 の空欄とは分ける)、③ 片方の日付だけ書いて、～でつないだ相手の日付が空白の期間(「2025年1月30日～ 年 月 日」)。
// 年・月・日がすべて空白の日付(未記入の欄・使わない⑧-1・⑥の使わない行・答えない設問)、「月日不明」「頃」と書いた日付、
// 年の前が語の一部の日付(「同年」「生年月日」)、伏せ字の年「X年」は見ない。書き終えていない日付は日付として読めず、期間・期限の照合からも
// 黙って外れる(以前は ⑧-1 の終わりを「2026年 ●月 ●日」「●年●月●日」としたものを指摘できていなかった。
// 関係法規欄も同じく見る)。
// 表紙を●で伏せた合格例の受入検証(skipCoverBlankCheck)では表紙だけ見ない(関係法規欄は見る)。
// 見る表紙の欄と名前は lib/docx/sections.js の表紙の欄の表(COVER_DATE_FIELDS)

// 埋める前の印(NFKC 後)。〇 は漢数字のゼロにもなるので、〇 だけの月・日(「〇月」)を印とみなす
const DATE_MARK = '●○◯〇・_*×✕✖?□■△▲Xx\\-ー―‐〜~';
const KANJI_NUMBER = '〇一二三四五六七八九十';

// 年の欄の印には、期間の区切り(～)やダッシュを含めない(「～2025年」を年の欄の印と誤らないため)
const YEAR_MARK = '●○◯〇・_*×✕✖?□■△▲Xx';
const YEAR_PART = `((?:明治|大正|昭和|平成|令和)?(?:[0-9]{1,4}|[${KANJI_NUMBER}]{1,4}|元)|[Xx](?:[+][0-9]{1,2})?|[${YEAR_MARK}0-9]*)`;
const MD_PART = `([0-9]{1,2}|[${KANJI_NUMBER}]{1,3}|[${DATE_MARK}0-9]*)`;
const PARTIAL_DATE_PATTERN = new RegExp(`${YEAR_PART}[ \\t　]*年[ \\t　]*${MD_PART}[ \\t　]*月[ \\t　]*${MD_PART}[ \\t　]*日`, 'g');

// 年の欄が空のとき、年の前がこれ(行の始め・括弧・区切り)なら日付の書き出しとみなす。語の一部の「年」(同年・生年月日)は外す
const DATE_LEAD = /^$|[\n（(）)：:～~〜、,]$/;
const DATE_UNKNOWN_AFTER = /^[ \t　]*(?:不明|不詳|頃|ごろ|ころ)/;
// 括弧のあとに「年」を書いた併記の年(NFKC 後の「2015(平成27)年」「平成27(2015)年」「2015(H27)年」)。
// 「年」の前が括弧の閉じなので年の欄が空に見えるが、年は書いてある(年の書き方の読み取り lib/docx/years.js の YEAR_KANJI と同じ書き方)
const PAIRED_YEAR_BEFORE = /(?:[12][0-9]{3}[ \t]*\([ \t]*(?:昭和|平成|令和|[RHS])[ \t]*(?:[0-9]{1,2}|元)|(?:昭和|平成|令和|(?<![A-Za-z])[RHS])[ \t]*(?:[0-9]{1,2}|元)[ \t]*\([ \t]*[12][0-9]{3})[ \t]*\)[ \t]*$/;

// ③で期間の相手とみなす間の文字(～と「（西暦）」と空白だけ)
const PERIOD_JOIN = /^[ \t　]*[～~〜][ \t　]*(?:[（(]西暦[）)])?[ \t　]*$/;

// 1文字ずつ NFKC にし、元の位置を覚える(引用を原文の位置で取り出すため。全体を NFKC にすると位置がずれることがある)
function normalizeWithOffsets(raw) {
  let text = '';
  const offsets = [];
  let index = 0;
  for (const char of String(raw || '')) {
    const normalized = char.normalize('NFKC');
    for (let k = 0; k < normalized.length; k += 1) offsets.push(index);
    text += normalized;
    index += char.length;
  }
  offsets.push(index);
  return { text, offsets };
}

function datePartState(part, kind) {
  if (!part) return '空白';
  if (/^[0-9]+$/.test(part)) return '書いた';
  if (kind === '年' && (/^(?:明治|大正|昭和|平成|令和)/.test(part) || /^[Xx](?:\+[0-9]+)?$/.test(part))) return '書いた';
  if (new RegExp(`^[${KANJI_NUMBER}]+$`).test(part) && !/^〇+$/.test(part)) return '書いた';
  return '印';
}

// raw の中の書き終えていない日付の1つ目。なければ null
function findIncompleteDate(raw) {
  const { text, offsets } = normalizeWithOffsets(raw);
  const dates = [];
  for (const match of text.matchAll(PARTIAL_DATE_PATTERN)) {
    const [yearPart, monthPart, dayPart] = match.slice(1, 4);
    if (!yearPart && !DATE_LEAD.test(text.slice(0, match.index).replace(/[ \t　]+$/, '').slice(-1))) continue;
    if (DATE_UNKNOWN_AFTER.test(text.slice(match.index + match[0].length))) continue;
    const pairedYear = !yearPart && PAIRED_YEAR_BEFORE.test(text.slice(0, match.index));
    const states = [pairedYear ? '書いた' : datePartState(yearPart, '年'), datePartState(monthPart, '月'), datePartState(dayPart, '日')];
    const state = states.every((item) => item === '書いた') ? '書いた' : (states.every((item) => item === '空白') ? '空白' : '書きかけ');
    dates.push({ match, state, start: match.index, end: match.index + match[0].length });
  }
  // ③: 空白の日付と、～でつないだ相手の書いた日付(間に改行や別の語がない組だけ)
  const joined = (a, b) => {
    const [first, second] = a.start < b.start ? [a, b] : [b, a];
    return PERIOD_JOIN.test(text.slice(first.end, second.start).replace(/^[ \t　]*[（(]西暦[）)]/, ''))
      || PERIOD_JOIN.test(text.slice(first.end, second.start));
  };
  const halfBlank = dates.find((date) => date.state === '空白' && dates.some((other) => other.state === '書いた' && joined(date, other)));
  const target = dates.find((date) => date.state === '書きかけ') || halfBlank;
  if (!target) return null;
  const { match } = target;
  const quote = String(raw).slice(offsets[match.index], offsets[match.index + match[0].length]).trim();
  return { shown: match[0].replace(/\s+/g, ' ').trim(), quote };
}

function checkIncompleteCoverDates(report, issues, options = {}) {
  // 引用があるときは、指摘の文に同じ日付を繰り返さない(引用の欄と Word のコメントを付ける位置で日付が分かるため)
  const flag = (sectionId, label, found) => add(issues, 'CL-DATE-INCOMPLETE', sectionId, `${label}に、年・月・日がそろっていない日付${found.quote ? '' : `「${found.shown}」`}があります。`, '西暦の年・月・日をすべて記載してください。', found.quote ? [found.quote] : undefined);
  // 表紙は1つの欄で1件。表紙を●で伏せた合格例の受入検証では見ない
  if (!options.skipCoverBlankCheck) {
    for (const [key, label] of COVER_DATE_FIELDS) {
      const found = findIncompleteDate(report.cover?.[key]?.raw);
      if (found) flag(`cover.${key}`, label, found);
    }
  }
  // 関係法規欄は残した節の設問ごとに1件(続きの行を含めた回答の欄。自由記載は回答の欄の一部なので、回答の欄がないときだけ見る)
  for (const section of report.legal || []) {
    if (!section?.present) continue;
    for (const question of legalQuestions(section)) {
      const found = question.rows.map((row) => findIncompleteDate(row.response || row.free_text)).find(Boolean);
      if (!found) continue;
      flag(section.id, question.prompt.trim() ? questionRef(question.prompt) : '関係法規欄', found);
    }
  }
}

function checkDateConsistency(report, issues) {
  const marks = coverMarks(report.definition);
  const cover = report.cover;
  const admissions = cover.admissions.parsed || [];
  for (const admission of admissions) {
    if (admission.start && admission.end && admission.start > admission.end) add(issues, 'CL-DATE-ORDER', 'cover.admissions', `${marks.admissions}の入院日が、退院日より後になっています。`, '入院日と退院日の年・月・日を確認し、誤りを修正してください。入院日と退院日が入れ替わっていることがあります。');
  }
  // ⑥ 表紙注記: 退院等により空白期間があり入院期間が継続していないものは記載しない
  const ordered = admissions.filter((item) => item.start && item.end).sort((left, right) => (left.start < right.start ? -1 : 1));
  for (let index = 1; index < ordered.length; index += 1) {
    const gap = daysBetween(ordered[index - 1].end, ordered[index].start);
    // 推奨基準: 入院形態を変更した切替日は、両方の入院形態の期間に含める(前の行の退院日=次の行の入院日。J-R04-027-1)。
    // 翌日から始めていると切替日がどちらにも入らない。⑥のすべての行と入院形態を確定できたときだけ見る。
    // 転院の場合は当てはまらないので、指摘の文は「形態の変更なら」とする
    if (gap === 1 && admissionsFullyRead(cover) && normalizeAdmissionType(ordered[index - 1].type) !== normalizeAdmissionType(ordered[index].type)) {
      add(issues, 'SR-ADMISSION-SWITCH-DAY', 'cover.admissions', `${marks.admissions}の${normalizeAdmissionType(ordered[index - 1].type)}は「${ordered[index - 1].end}」まで、${normalizeAdmissionType(ordered[index].type)}は「${ordered[index].start}」からとなっています。入院形態の変更の場合は、切替日が両方の期間に含まれていません。`, '切替日を、前の期間の退院日と次の期間の入院日の両方に記載してください。転院の場合は、修正は不要です。');
      withBasis(issues, '入院形態を変更した場合は、切替日が両方の入院形態の期間に含まれている。', { document: '推奨基準', section: '日付の一致・届出' });
    }
    if (gap > 1) add(issues, 'CL-ADMISSION-GAP', 'cover.admissions', `${marks.admissions}の「${ordered[index - 1].end}」の退院と「${ordered[index].start}」の入院の間に空白があり、入院が継続していません。`, `継続していない入院の期間を、${marks.admissions}から削除してください。${marks.admissions}には、対象とする継続した入院だけを記載します。`);
  }
  // 表紙⑥は、適宜、行の加除を行う(J-R03-082-2)。記入した行があるのに、年・月・日と入院形態がすべて空の様式の行が残っていれば推奨で出す
  // (AI へは送らない)。行が足りない(書き漏らし)は J-R03-082-1(AI)と⑥の行の数の照合で見る
  const blankRows = admissionBlankRows(cover.admissions?.raw);
  if (blankRows > 0 && admissions.length) add(issues, 'CL-ADMISSION-ROW-UNUSED', 'cover.admissions', `${marks.admissions}に、何も記載されていない行が${blankRows}行残っています。`, '不要な行は削除してください。入院の記載漏れの場合は、入退院年月日と入院形態を記載してください。');
  const care = cover.inpatient_care_period.parsed;
  if (care && care.start > care.end) add(issues, 'CL-DATE-ORDER', 'cover.inpatient_care_period', `${marks.inpatient_care_period}の開始日が、終了日より後になっています。`, '開始日と終了日の年・月・日を確認し、誤りを修正してください。開始日と終了日が入れ替わっていることがあります。');
  if (care && admissions.length && (!dateCovered(care.start, admissions) || !dateCovered(care.end, admissions))) add(issues, 'CL-CARE-NOT-IN-ADMISSION', 'cover.inpatient_care_period', `${marks.inpatient_care_period}の担当期間が、${marks.admissions}の入院期間に収まっていません。`, `${marks.inpatient_care_period}が${marks.admissions}の入院期間に収まるよう、${marks.admissions}または${marks.inpatient_care_period}の日付を修正してください。`);
  const supervision = cover.inpatient_supervisor.parsed;
  if (care && supervision && !supervisionCovers(cover.inpatient_supervisor, care)) add(issues, 'CL-SUPERVISION-NOT-COVERING', 'cover.inpatient_supervisor', `${marks.inpatient_care_period}の担当期間の中に、${marks.inpatient_supervisor}の指導期間に含まれない日があります。`, `担当期間がすべて指導期間に含まれるよう、${marks.inpatient_care_period}か${marks.inpatient_supervisor}の日付を修正してください。`);
  if (supervision && supervision.start > supervision.end) add(issues, 'CL-DATE-ORDER', 'cover.inpatient_supervisor', `${marks.inpatient_supervisor}の指導の開始日が、終了日より後になっています。`, '開始日と終了日の年・月・日を確認し、誤りを修正してください。開始日と終了日が入れ替わっていることがあります。');
  const outpatient = cover.outpatient_care_period.parsed;
  const outpatientSupervision = cover.outpatient_supervisor.parsed;
  if (outpatient && outpatient.start > outpatient.end) add(issues, 'CL-DATE-ORDER', 'cover.outpatient_care_period', `${marks.outpatient_care_period}の開始日が、終了日より後になっています。`, '開始日と終了日の年・月・日を確認し、誤りを修正してください。開始日と終了日が入れ替わっていることがあります。');
  if (outpatient && outpatientSupervision && !supervisionCovers(cover.outpatient_supervisor, outpatient)) add(issues, 'CL-SUPERVISION-NOT-COVERING', 'cover.outpatient_supervisor', `${marks.outpatient_care_period}の通院の担当期間の中に、${marks.outpatient_supervisor}の指導期間に含まれない日があります。`, `通院の担当期間がすべて指導期間に含まれるよう、${marks.outpatient_care_period}か${marks.outpatient_supervisor}の日付を修正してください。`);

  // 推奨基準: 外来の症例は、⑥の最後の退院日が⑦-1(入院の担当)と⑧-1(通院の担当)の両方に入る(J-R04-028-1)
  // 最後の行(入院日が一番遅い行)の退院日を使う。⑥をすべて読めないか、最後の行の退院日がなければ確かめない
  // (途中の形態変更日を最後の退院日と取り違えないため)
  const lastRow = admissionsFullyRead(cover) ? [...admissions].sort((left, right) => (left.start < right.start ? -1 : 1)).at(-1) : null;
  const lastDischarge = lastRow?.end || null;
  // 外れている期間だけを名指す(どちらを直すかを、読む人が両方の欄を開いて比べずに済むように)
  if (outpatient && care && lastDischarge) {
    const inCare = care.start <= lastDischarge && lastDischarge <= care.end;
    const inOutpatient = outpatient.start <= lastDischarge && lastDischarge <= outpatient.end;
    const head = `${marks.admissions}の退院日「${lastDischarge}」が`;
    // 「終わり(始め)を退院日に」と言えるのは、⑦-1 が退院日より前で終わり、⑧-1 が退院日より後に始まるときだけ。
    // 期間が退院日の反対側にあるとき(年の書き違いなど)にそう言うと、始めと終わりが逆になる直し方を示すので、日付を直すとだけ言う
    const careEndsEarly = lastDischarge > care.end;
    const outpatientStartsLate = lastDischarge < outpatient.start;
    const careFix = careEndsEarly ? `${marks.inpatient_care_period}の終了日を、退院日に合わせて修正してください。` : `担当期間に退院日が含まれるよう、${marks.inpatient_care_period}の日付を修正してください。`;
    const outpatientFix = outpatientStartsLate ? `${marks.outpatient_care_period}の開始日を、退院日に合わせて修正してください。` : `通院の担当期間に退院日が含まれるよう、${marks.outpatient_care_period}の日付を修正してください。`;
    const bothFix = careEndsEarly && outpatientStartsLate ? `${marks.inpatient_care_period}の終了日と${marks.outpatient_care_period}の開始日を、どちらも退院日に合わせてください。` : `退院日が${marks.inpatient_care_period}と${marks.outpatient_care_period}の両方の期間に含まれるよう、日付を修正してください。`;
    if (!inCare && !inOutpatient) add(issues, 'SR-OUTPATIENT-DISCHARGE-DAY', 'cover.outpatient_care_period', `${head}${marks.inpatient_care_period}の担当期間にも${marks.outpatient_care_period}の通院の担当期間にも含まれていません。`, bothFix);
    else if (!inCare) add(issues, 'SR-OUTPATIENT-DISCHARGE-DAY', 'cover.outpatient_care_period', `${head}${marks.inpatient_care_period}の担当期間に含まれていません。`, careFix);
    else if (!inOutpatient) add(issues, 'SR-OUTPATIENT-DISCHARGE-DAY', 'cover.outpatient_care_period', `${head}${marks.outpatient_care_period}の通院の担当期間に含まれていません。`, outpatientFix);
  }

  // ⑦-1・⑦-2・⑧-1・⑧-2 に申請日より後の日付がないか(申請日現在も担当を継続している症例は申請日以前の日付を書く。
  // J-R03-076-1)
  const application = cover.application_date?.value;
  if (isIsoDate(application)) {
    for (const [key, label] of [['inpatient_care_period', marks.inpatient_care_period], ['inpatient_supervisor', marks.inpatient_supervisor], ['outpatient_care_period', marks.outpatient_care_period], ['outpatient_supervisor', marks.outpatient_supervisor]]) {
      const later = (cover[key]?.dates || []).filter((date) => date > application);
      if (later.length) add(issues, 'CL-CARE-END-AFTER-APPLICATION', `cover.${key}`, `${label}に、申請日（${application}）より後の日付「${later[0]}」があります。`, '日付が誤っている場合は修正してください。申請日現在も担当中の症例の場合は、終了日に申請日以前の日付を記載してください。');
    }
  }

  const birthDate = cover.patient.dates?.[0];
  const careStart = care?.start;
  const statedAge = report.body.patient_age.value;
  if (birthDate && careStart && statedAge !== null) {
    const expectedAge = yearsBetween(birthDate, careStart);
    if (statedAge !== expectedAge) add(issues, 'CL-PATIENT-AGE-MISMATCH', 'body.patient_age', `本文の担当開始時の年齢（${statedAge}歳）が、生年月日と担当開始日から計算した年齢（${expectedAge}歳）と一致しません。`, '誕生日を迎えていたかも含めて確認し、生年月日・担当開始日・年齢のうち誤っているものを修正してください。');
  }

  const bodyText = Object.values(report.body.sections).map((section) => section.physician_text || section.text).join('\n');
  // 緊急措置入院は、本文に「緊急措置診察」「措置診察」と書いてあれば足りる(緊急措置入院は評価の対象の形態ではなく、
  // 入院前経過に診察の流れとして書くことがある)
  const typeWords = { 緊急措置入院: ['緊急措置入院', '緊急措置診察', '措置診察'] };
  for (const admission of admissions) {
    const type = normalizeAdmissionType(admission.type);
    if (type && !(typeWords[type] || [type]).some((word) => bodyText.includes(word))) add(issues, 'CL-ADMISSION-TYPE-BODY-MISMATCH', 'body.present_illness', `表紙${marks.admissions}の入院形態「${type}」が、本文に見つかりません。`, `この入院形態で入院したことを、本文に記載してください。表紙${marks.admissions}が誤っている場合は、${marks.admissions}を修正してください。`);
  }
  const restraintTerms = { '電話の制限': '電話', '面会の制限': '面会', '隔離': '隔離', '身体的拘束': '拘束', '任意入院者の開放処遇の制限': '開放処遇' };
  for (const restraint of cover.restraints.selected || []) {
    const term = Object.entries(restraintTerms).find(([label]) => restraint.includes(label))?.[1];
    if (term && !bodyText.includes(term)) add(issues, 'CL-RESTRAINT-BODY-MISMATCH', 'body.post_admission', `表紙${marks.restraints}で選択されている「${restraint}」が、本文に見つかりません。`, `この行動制限を行ったことを、本文に記載してください。表紙${marks.restraints}の選択が誤っている場合は、${marks.restraints}を修正してください。`);
  }
}

// 緊急措置入院・応急入院の期間は72時間以内(法第29条の2第3項・第33条の6第1項)。⑥には日付しかなく時刻がないので、
// 入院日と退院日が4日以上離れているとき(時刻によらず72時間を超える)だけ出す。3日の差は時刻しだいで分からないので、
// 本文の時刻と合わせて AI が見る。特定医師の診察に基づく応急入院の12時間は、特定医師かを⑥から決められないので見ない。
// 見るのは、入院形態の欄にその形態の名前だけを書いた行。ほかの形態や注記を添えた行(「措置入院（緊急措置入院から移行）」
// 「緊急措置入院（72時間以内）→措置入院」)は、どの形態の期間か決められず、欄の読み取りが括弧の途中で切れることもあるので見ない
// (後の形態の期間まで数えて誤って出すため)。見ない行・読めない行は AI が見る
const SHORT_ADMISSIONS = ['緊急措置入院', '応急入院'];
const SHORT_ADMISSION_MIN_DAYS_OVER = 4;

function checkShortAdmissionPeriod(report, issues) {
  const marks = coverMarks(report.definition);
  // ⑥に読み切れない記入があるとき(形態の括弧の外に「→措置入院」と続けた行など)は、行と期間の対応が確かでないので見ない
  if (report.cover?.admissions?.complete === false) return;
  for (const admission of report.cover?.admissions?.parsed || []) {
    const type = String(admission.type || '').normalize('NFKC').replace(/\s/g, '');
    if (!SHORT_ADMISSIONS.includes(type) || !isIsoDate(admission.start) || !isIsoDate(admission.end)) continue;
    const days = daysBetween(admission.start, admission.end);
    if (days < SHORT_ADMISSION_MIN_DAYS_OVER) continue;
    add(issues, 'CL-SHORT-ADMISSION-OVER', 'cover.admissions', `${marks.admissions}の${type}が、入院日（${admission.start}）から退院日（${admission.end}）まで${days}日あり、72時間を超えています。`, `日付が誤っている場合は修正してください。${type}から別の入院形態に変更した場合は、切替日をこの行の退院日とし、変更後の入院形態を次の行に記載してください。`);
    withBasis(issues, type === '緊急措置入院' ? '緊急措置入院の期間は、72時間以内であったか（法第29条の2第3項）' : '応急入院の期間は、72時間以内（特定医師の診察に基づく場合は12時間以内）であったか（法第33条の6第1項・第2項）', { document: '様式3-1', section: `関係法規 ${type}` });
  }
}

// 実在しない日付(2月30日等)の検出。parseDates は無効日付を黙って捨てるため、
// 年齢計算などの後続チェックが実行されず見逃しになる。
// 医師記入範囲は run 分割で「1966」「2」等の断片になることがあるため、
// セル・セクション単位の連結テキスト(表紙 raw・関係法規・本文)を走査する。
// テンプレート由来の日付(施行日等)は実在する日付なので誤検出しない。
// パターンと年の換算は parseDates と共有する(両者がずれると「解析はできるが妥当性は見ない」日付が生じる)。
function checkInvalidDates(report, issues) {
  const sources = [];
  for (const [key, field] of Object.entries(report.cover || {})) {
    if (field?.raw) sources.push({ text: field.raw, section: `cover.${key}` });
  }
  for (const section of report.legal || []) {
    for (const row of section.rows || []) {
      const text = String(row.free_text || row.response || '');
      if (text) sources.push({ text, section: section.id });
    }
  }
  for (const [id, section] of Object.entries(report.body?.sections || {})) {
    if (section?.text) sources.push({ text: section.text, section: `body.${id}` });
  }
  const seen = new Set();
  for (const source of sources) {
    const text = String(source.text).normalize('NFKC');
    for (const match of text.matchAll(WRITTEN_DATE_PATTERN)) {
      const year = westernYear(match[1], match[2]);
      if (year === null) continue; // 「3年」等の年数・相対表記は対象外
      const valid = isoDate(year, Number(match[3]), Number(match[4])) !== null;
      if (valid || seen.has(match[0])) continue;
      seen.add(match[0]);
      add(issues, 'CL-DATE-INVALID', source.section, `実在しない日付「${match[0]}」があります。`, '正しい日付に修正してください。この日付が誤ったままでは、年齢や期間の記載チェックができません。', [excerpt(text, match.index, match[0].length, 14)]);
    }
  }
}

// 括弧で並べた西暦と和暦が同じ年を指しているか(「2022年（令和5年）」は令和4年の誤り)。AI へ送る文では
// 併記をまとめて西暦の側から1つの相対年にするので、食い違いは AI に見えない。ここで換算して比べる。
// 括弧で組にした形と、括弧を使わず続けて書いた形だけを見る(離れて並ぶ西暦と和暦は、別の出来事の年でありうるため)。
// 元年の境目(平成31年と令和元年はどちらも2019年)は換算で合う。月日での改元の前後までは見ない。
// 和暦の頭文字(M・T・S・H・R)は、数字のすぐ後ろに「年」か点で区切った月日(H28.4.1)があるときだけ和暦と読む
// (「T1（2015年）」「Stage T3」「grade S3」のような略号の英字と数字を和暦と誤らないため)。
const ERA_BASE_YEAR = { 明治: 1867, 大正: 1911, 昭和: 1925, 平成: 1988, 令和: 2018, M: 1867, T: 1911, S: 1925, H: 1988, R: 2018 };
const PAIR_GAP = '[ \\t]*';
const PAIR_OPEN = '[(\\[〔【]';
const PAIR_CLOSE = '[)\\]〕】]';
const PAIR_ERA_NUMBER = '(?:[0-9]{1,2}|元)';
const PAIR_MONTH_DAY = `(?:${PAIR_GAP}[0-9]{1,2}${PAIR_GAP}月(?:${PAIR_GAP}[0-9]{1,2}${PAIR_GAP}日)?)?`;
const PAIR_YEAR_WORD = `${PAIR_GAP}年度?${PAIR_MONTH_DAY}`;
const PAIR_DOT_DATE = '\\.[0-9]{1,2}\\.[0-9]{1,2}(?![0-9])';
const PAIR_ERA_SIDE = `(?:(?:明治|大正|昭和|平成|令和)${PAIR_GAP}${PAIR_ERA_NUMBER}(?:${PAIR_YEAR_WORD}|${PAIR_DOT_DATE})?`
  + `|(?<![A-Za-z])[MTSHR](?:${PAIR_GAP}\\.)?${PAIR_GAP}${PAIR_ERA_NUMBER}(?:${PAIR_YEAR_WORD}|${PAIR_DOT_DATE}))`;
const PAIR_WESTERN_SIDE = `(?<![0-9.])[12][0-9]{3}(?![0-9])(?:${PAIR_YEAR_WORD}|\\.[0-9]{1,2}(?:\\.[0-9]{1,2})?(?![0-9]))?`;
// 括弧を使わず続けて書いた組(「2022年令和5年」「令和5年 2022年」)は、狭く読む(並んだ2つの年が別の出来事の年や学年でありうるため):
// - 両方とも年だけ(月日・年度を付けない)。間は空白1つまで(タブで区切った表のセルの文は組にしない)
// - 後ろの年に、月(漢数字の月も)・年度・年次・年数・「生まれ」などが続くときは読まない
//   (「2015年 昭和60年生まれの父」「2015年 昭和60年に生まれた」「2015年 昭和60年出生」「2015年S3年次」「2015年 平成28年五月」)。
//   「頃」が続く年も、おおよその別の年でありうるので読まない
// - 和暦の頭文字(H27年)は、西暦のすぐ後ろ・すぐ前に空白なしで続くときだけ読む(「2015年 S3年」の学年などと見分けにくいため)
// - 年を入れた括弧に接していれば読まない(「平成28年2015年（平成27年）」の括弧の組の片側を取り違えないため)。
//   年の入らない括弧(「（当時独居）」「（生活歴）」)は関係ない
const PAIR_SOLO_YEAR = '年(?!度)';
const PAIR_BRACKETED_YEAR = `${PAIR_OPEN}${PAIR_GAP}(?:${PAIR_WESTERN_SIDE}|${PAIR_ERA_SIDE})${PAIR_GAP}${PAIR_CLOSE}`;
const PAIR_SOLO_AFTER = `(?![ \\t]*(?:[0-9〇一二三四五六七八九十]|月|度|次|生|目|前|後|間|ぶり|以|頃|ごろ|(?:(?:に|の|で|から)[ \\t]*)?(?:生|出生|誕生)|${PAIR_BRACKETED_YEAR}))`;
const PAIR_SOLO_WESTERN = `(?<![0-9.])[12][0-9]{3}${PAIR_GAP}${PAIR_SOLO_YEAR}`;
const PAIR_SOLO_ERA = `(?:明治|大正|昭和|平成|令和)${PAIR_GAP}${PAIR_ERA_NUMBER}${PAIR_GAP}${PAIR_SOLO_YEAR}`;
const PAIR_SOLO_INITIAL = `(?<![A-Za-z])[MTSHR](?:\\.)?${PAIR_ERA_NUMBER}${PAIR_SOLO_YEAR}`;
const PAIR_SOLO_NOT_AFTER_CLOSE = `(?<!${PAIR_BRACKETED_YEAR}(?:${PAIR_GAP}年)?${PAIR_GAP})`;
const PAIRED_YEARS = new RegExp(
  `(?<w1>${PAIR_WESTERN_SIDE})${PAIR_GAP}${PAIR_OPEN}${PAIR_GAP}(?<e1>${PAIR_ERA_SIDE})${PAIR_GAP}${PAIR_CLOSE}(?:${PAIR_GAP}年)?`
  + `|(?<e2>${PAIR_ERA_SIDE})${PAIR_GAP}${PAIR_OPEN}${PAIR_GAP}(?<w2>${PAIR_WESTERN_SIDE})${PAIR_GAP}${PAIR_CLOSE}(?:${PAIR_GAP}年)?`
  + `|${PAIR_SOLO_NOT_AFTER_CLOSE}(?<w3>${PAIR_SOLO_WESTERN})(?: ?(?<e3>${PAIR_SOLO_ERA})|(?<e5>${PAIR_SOLO_INITIAL}))${PAIR_SOLO_AFTER}`
  + `|${PAIR_SOLO_NOT_AFTER_CLOSE}(?:(?<e4>${PAIR_SOLO_ERA}) ?|(?<e6>${PAIR_SOLO_INITIAL}))(?<w4>${PAIR_SOLO_WESTERN})${PAIR_SOLO_AFTER}`,
  'g');
const ERA_SIDE_PARTS = /^(明治|大正|昭和|平成|令和|[MTSHR])[ \t.]*([0-9]{1,2}|元)/;

function pairedYearMismatch(match) {
  const groups = match.groups || {};
  const eraSide = String(groups.e1 ?? groups.e2 ?? groups.e3 ?? groups.e4 ?? groups.e5 ?? groups.e6);
  // 「2015（平成27）」「2015.4.1（H28.4.1）」のように「年」をどこにも書かない組は、年と決められないので見ない
  if (!match[0].includes('年')) return false;
  const parts = eraSide.match(ERA_SIDE_PARTS);
  if (!parts) return false;
  const base = ERA_BASE_YEAR[parts[1]];
  const western = Number(String(groups.w1 ?? groups.w2 ?? groups.w3 ?? groups.w4).slice(0, 4));
  return base + (parts[2] === '元' ? 1 : Number(parts[2])) !== western;
}

function checkPairedYears(report, issues) {
  const sources = [];
  for (const [key, field] of Object.entries(report.cover || {})) {
    if (field?.raw) sources.push({ text: field.raw, section: `cover.${key}` });
  }
  for (const section of report.legal || []) {
    for (const row of section.rows || []) {
      // 答えのセルの原文で見る(医師が書いた部分 free_text は様式との差分を空白でつないだもので、併記の字が欠けることがある)。
      // 様式の固定文の併記(「2024年（令和６年）」)は合っているので当たらない
      const text = String(row.response || '');
      if (text) sources.push({ text, section: section.id });
    }
  }
  for (const [id, section] of Object.entries(report.body?.sections || {})) {
    if (section?.text) sources.push({ text: section.text, section: `body.${id}` });
  }
  const seen = new Set();
  for (const source of sources) {
    const original = String(source.text);
    // 1字ずつ NFKC にして元の位置を覚え、指摘の文と引用は元の書き方から取る
    const { text, offsets } = normalizeWithOffsets(original);
    for (const match of text.matchAll(PAIRED_YEARS)) {
      if (!pairedYearMismatch(match)) continue;
      const key = match[0].replace(/[ \t]/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      const start = offsets[match.index];
      const end = offsets[match.index + match[0].length];
      const written = original.slice(start, end);
      // 引用はその段落の中だけから取る(段落をまたぐと Word のコメントの付け先が見つからないため)
      const lineStart = original.lastIndexOf('\n', start - 1) + 1;
      const lineEndAt = original.indexOf('\n', end);
      const line = original.slice(lineStart, lineEndAt < 0 ? original.length : lineEndAt);
      add(issues, 'CL-YEAR-PAIR-MISMATCH', source.section, `「${written}」の西暦と和暦の年が一致しません。`, '西暦と和暦を確認し、誤っている方の年を修正してください。', [excerpt(line, start - lineStart, end - start, 14)]);
    }
  }
}

// 医療保護入院の入院届・退院届の10日期限(法第33条・第33条の2)。
// 提出日の日付が関係法規の記入欄または本文から読み取れた場合のみ判定する(読み取れなければ何もしない)。
// 提出日欄は「2025 1 15」のように年・月・日のセルへ数字だけを記入する形式のため、
// 年月日の文字が無い数字列も日付として解釈する(届出行の続き行のみ対象。誤検出を避ける)。
function looseSubmissionDate(text) {
  const normalized = String(text || '').normalize('NFKC');
  const strict = parseDates(normalized)[0];
  if (strict) return strict;
  const match = normalized.match(/(\d{4})\s+(\d{1,2})\s+(\d{1,2})(?!\d)/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100) return null;
  return isoDate(year, month, day);
}

function checkNotificationDeadline(report, issues) {
  const marks = coverMarks(report.definition);
  const admissions = (report.cover.admissions.parsed || []).filter((item) => normalizeAdmissionType(item.type) === '医療保護入院');
  if (!admissions.length) return;
  // 届がどの回のものか決まるのは、医療保護入院が1回だけのとき。⑥に読めない行や、形態が1つに決まらない行があると、ほかの回があるかもしれない
  const single = admissions.length === 1 && report.cover.admissions.complete !== false
    && report.cover.admissions.parsed.every((item) => admissionTypeUnique(item.type));
  const sources = [];
  const section = report.legal.find((item) => item.id === 'legal_iryohogo' && item.present);
  if (section) {
    const rows = section.rows;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!/入院届|退院届/.test(String(row.prompt))) continue;
      const kind = String(row.prompt).includes('退院届') ? 'discharge' : 'admission';
      // 当該行と、次の設問(プロンプト付き行)までの続き行(提出日のセル等)から日付を探す
      let text = String(row.free_text || '');
      for (let next = index + 1; next < rows.length && !String(rows[next].prompt).trim(); next += 1) {
        text += `\n${rows[next].free_text || ''}`;
      }
      sources.push({ kind, text });
    }
  }
  const bodyText = Object.values(report.body.sections).map((item) => item?.physician_text || item?.text || '').join('\n');
  for (const sentence of bodyText.split(/[。\n]/)) {
    if (/入院届|退院届/.test(sentence) && sentence.includes('提出')) sources.push(...bodySubmissions(sentence));
  }
  for (const source of sources) {
    const submitted = source.body ? source.submitted : looseSubmissionDate(source.text);
    if (!submitted) continue;
    const references = [...new Set((source.kind === 'discharge' ? admissions.map((item) => item.end) : admissions.map((item) => item.start)).filter(Boolean))];
    if (!references.length) continue;
    // 医療保護入院が1回なら、その回と比べる。複数回あると届がどの回のものか決められないので、
    // どの回の10日以内にも入らないときだけ出す(届と回の対応は AI が見る)
    const within = references.some((reference) => submitted >= reference && submitted <= deadlineWithHolidayExtension(reference));
    if (within) continue;
    const label = source.kind === 'discharge' ? '退院届' : '入院届';
    const event = source.kind === 'discharge' ? '退院' : '入院';
    // 期限判定は記載された日付に基づく。実際の適法性は到達日で決まり、アプリからは確認できないため
    // must にはせず should(推奨・要確認)に留める。
    const head = `医療保護入院の${label}の提出日「${submitted}」が、${event}日`;
    const correct = `提出日と${marks.admissions}の${event}日を確認し、誤っている方を修正してください。`;
    // 提出日が入院日(退院日)より前なのは、期限の超過ではなく日付の誤りか、前の入院など別の届の日付。
    // 別の届の日付でよいのは本文だけ(関係法規欄の提出日は、この症例の届の日付を書く欄のため)
    const beforeAll = references.every((reference) => submitted < reference);
    const fix = source.body && beforeAll ? `${correct}前回の入院など別の届の日付の場合は、修正は不要です。` : correct;
    if (single && beforeAll) add(issues, 'CL-NOTIFICATION-DEADLINE', 'legal_iryohogo', `${head}（${references[0]}）より前です。`, fix);
    else if (single) add(issues, 'CL-NOTIFICATION-DEADLINE', 'legal_iryohogo', `${head}（${references[0]}）から10日を過ぎている可能性があります。`, fix);
    else add(issues, 'CL-NOTIFICATION-DEADLINE', 'legal_iryohogo', `${head}から10日以内ではない可能性があります。`, fix);
    withBasis(issues, '医療保護入院では、入院届・退院届の提出日が、入院・退院から10日以内である。入院・退院の翌日から数え、自治体への到達日で判断する。10日目が土日祝日・年末年始（12月29日〜1月3日）の場合は、直後の平日を期限とする。', { document: '推奨基準', section: '日付の一致・届出' });
  }
}

// 表紙⑥の入院日・退院日が、本文・関係法規欄に同じ年月日で出てこず、同じ月日で年だけ違う日付が「入院」「退院」の
// 語の近くにあるとき(表紙の年の誤りの候補。J-R03-035-1・J-R04-026-1)。前の入院など別の出来事の日付が
// たまたま同じ月日のこともあるので、必須にせず推奨で「確かめて」と出す
function checkAdmissionDatesInText(report, issues) {
  const marks = coverMarks(report.definition);
  const admissions = report.cover?.admissions?.parsed || [];
  if (!admissions.length) return;
  const texts = [
    ...Object.values(report.body?.sections || {}).map((section) => section?.physician_text || section?.text || ''),
    ...(report.legal || []).flatMap((section) => (section.rows || []).map((row) => row.free_text || '')),
  ];
  const written = writtenDatesWithContext(texts.join('\n'));
  const exact = new Set(written.map((item) => item.iso));
  for (const admission of admissions) {
    for (const [date, label, word] of [[admission.start, '入院日', '入院'], [admission.end, '退院日', '退院']]) {
      if (!isIsoDate(date) || exact.has(date)) continue;
      const sameDay = written.filter((item) => item.iso.slice(5) === date.slice(5) && item.iso !== date && item.after.includes(word));
      if (!sameDay.length) continue;
      add(issues, 'CL-ADMISSION-DATE-BODY-MISMATCH', 'cover.admissions', `${marks.admissions}の${label}「${date}」が本文・関係法規欄に見つからず、月日が同じで年が異なる${label}「${sameDay[0].iso}」が記載されています。`, `${marks.admissions}または本文・関係法規欄の、年の誤りを修正してください。前回の入院など別の出来事の日付の場合は、修正は不要です。`);
    }
  }
}

// ── 日付の記載チェック ──
// どれも記載された日付どおりにしか読めないので推奨(CL-NOTIFICATION-DEADLINE と同じ考え)。
// 年の補い・入院期間との比べは、⑥をすべて読めたときだけ行う(admissionsFullyRead。継続中の入院は確かめない)。
// 隔離・身体的拘束の開始と解除の日時は restraint.js の checkRestraintReleaseOrder

// 関係法規欄の出来事の日付(同意・相談員の選任・委員会・入院期間の更新・開放処遇の制限後の診察・症状消退の判断)が
// ⑥の入院期間の外にある(年の書き間違いの候補)。入院期間の後でよい退院届・症状消退届の提出日は様式の定義で外している
function checkLegalDatesInAdmission(report, issues) {
  const marks = coverMarks(report.definition);
  const span = admissionSpan(report.cover);
  if (!span) return;
  const seen = new Set();
  for (const { section, rule, dates } of legalEventDates(report)) {
    for (const date of dates) {
      if (date >= span.start && date <= span.end) continue;
      const key = `${section.id}|${rule.in_admission.label}|${date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      add(issues, 'CL-LEGAL-DATE-OUTSIDE-ADMISSION', section.id, `${rule.in_admission.label}「${date}」が、表紙${marks.admissions}の入院期間（${span.start}〜${span.end}）に含まれていません。`, `表紙${marks.admissions}・本文の日付と照合し、年・月・日の誤りを修正してください。`);
    }
  }
}

// 退院後生活環境相談員の選任日が、入院日の翌日から数えて7日目(入院日+7日)より後。
// 施行規則で「入院後7日以内」(医療保護入院は2014年4月1日から、措置入院は2024年4月1日から)。初日不算入は民法の一般則による
// 読み方。次のときは確かめない:
// - 2024年3月31日以前に措置入院し4月1日に入院中(選任の期限を定めた規定が見当たらない)
// - 措置入院の欄で、選任日が措置入院のどの回の入院日よりも前(緊急措置入院からの切替などの扱いを決めていない)
// - 回が複数あるときは、選任日より前に始まったどれかの回の7日以内なら出さない
// 医療保護入院の欄で、選任日が医療保護入院のどの回の入院日よりも前なら出す。措置入院などから切り替えたときも、
// 医療保護入院として改めて選任する(措置入院のときの選任日を書いたままの場合に当たる)
function checkCounselorSelection(report, issues) {
  const marks = coverMarks(report.definition);
  const admissions = report.cover?.admissions;
  if (admissions?.complete === false) return;
  const parsed = (admissions?.parsed || []).filter((item) => isIsoDate(item.start));
  for (const { section, rule, dates } of legalEventDates(report)) {
    if (!rule.selection) continue;
    let rows = parsed.filter((item) => normalizeAdmissionType(item.type) === rule.selection);
    if (rule.selection === '措置入院') {
      if (rows.some((item) => item.start < '2024-04-01' && (!item.end || item.end >= '2024-04-01'))) continue;
      rows = rows.filter((item) => item.start >= '2024-04-01');
    } else {
      rows = rows.filter((item) => item.start >= '2014-04-01');
    }
    if (!rows.length) continue;
    for (const date of dates) {
      const earlier = rows.filter((item) => item.start <= date);
      if (!earlier.length) {
        // 医療保護入院の回(2014年3月31日以前に始まった回を含む)のどれよりも前のときだけ出す
        const first = parsed.filter((item) => normalizeAdmissionType(item.type) === rule.selection).map((item) => item.start).sort()[0];
        if (rule.selection === '医療保護入院' && date < first) {
          add(issues, 'CL-COUNSELOR-SELECTION-DEADLINE', section.id, `退院後生活環境相談員の選任日「${date}」が、医療保護入院の入院日（${rows.map((item) => item.start).join('、')}）より前です。`, '日付が誤っている場合は修正してください。正しい場合は、医療保護入院の開始後に改めて選任した日を記載してください。措置入院などからの変更の場合も、7日以内に改めて選任します。');
        }
        continue;
      }
      if (earlier.some((item) => date <= addDaysIso(item.start, 7))) continue;
      const starts = earlier.map((item) => item.start).join('、');
      add(issues, 'CL-COUNSELOR-SELECTION-DEADLINE', section.id, `退院後生活環境相談員の選任日「${date}」が、${rule.selection}の入院日（${starts}）から7日を過ぎています。`, `選任日と${marks.admissions}の入院日を確認し、誤っている方を修正してください。選任の期限は、入院後7日以内（入院日の翌日から数えて7日目まで）です。`);
    }
  }
}

module.exports = {
  findIncompleteDate,
  checkIncompleteCoverDates,
  checkDateConsistency,
  checkShortAdmissionPeriod,
  checkInvalidDates,
  checkPairedYears,
  checkNotificationDeadline,
  checkAdmissionDatesInText,
  checkLegalDatesInAdmission,
  checkCounselorSelection,
};
