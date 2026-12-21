'use strict';

// 関係法規欄の記載チェック(必要な欄・チェック欄・続きの欄・選択肢・文の書き方・告知の欄と入院時期)

const { admissionTypeOf: normalizeAdmissionType, countCharacters, isIsoDate } = require('../docx/reportfacts');
const { add, addAs, withBasis } = require('./issues');
const { coverMarks } = require('../docx/covermarkers');
const { summarize } = require('./quotes');
const { bodySectionEntries } = require('./bodytext');
const { admissionsFullyRead } = require('./coverfields');
const {
  legalRow,
  namedLegalRow,
  datesIn,
  textWithoutDates,
  answerLabels,
  legalRowsInScope,
  meaningfulText,
  legalRuleApplies,
  questionRef,
} = require('./legalrows');

// 同意者・告知の相手の続柄の指摘の根拠(推奨基準の文。評価基準の画面の推奨基準と同じ)
const RELATION_BASIS = '同意者や、告知・説明の相手が家族の場合は、「家族」ではなく具体的な続柄（妻、母など）を記載する。法令・様式の用語「家族等」は対象外とする。';
const RELATION_SOURCE = { document: '推奨基準', section: '表紙・関係法規欄' };

// ── 様式の欄の約束と文の書き方を記載チェックで見る ──
// (通院期間・指導医・転院の欄は cover.js、本文の文の書き方は body.js)

function checkLegalFollowUps(report, issues) {
  for (const section of report.legal || []) {
    if (!section.present) continue;
    for (const rule of section.definition?.follow_ups || []) {
      const trigger = legalRow(section, rule.table, rule.row);
      const labels = answerLabels(trigger);
      if (!trigger || !labels.length) continue;
      if (rule.when && !rule.when.some((word) => labels.some((label) => label.includes(String(word).normalize('NFKC'))))) continue;
      const rows = rule.rows.map((index) => legalRow(section, rule.table, index));
      // 続きの行が1つでも欠けている(行の削除・番号のずれ)ときは確かめない
      if (rows.some((row) => !row)) continue;
      const text = rows.map((row) => row.free_text || '').join('\n');
      const checked = rows.some((row) => row !== trigger && answerLabels(row).length > 0);
      const dates = datesIn(text);
      const words = textWithoutDates(text, report.definition);
      // 文は1字でも記入とみなす(続柄の「母」など)
      const missing = {
        date: dates < 1, date2: dates < 2, text: words.length < 1, text_date: words.length < 1 || dates < 1, any: !checked && words.length < 1 && dates < 1,
      }[rule.need];
      if (!missing) continue;
      const message = `${questionRef(trigger.prompt)}で「${summarize(trigger.checked.join('・'))}」が選択されていますが、${rule.what}が見つかりません。`;
      const suggestion = `この選択肢に続く欄に、${rule.what}を記載してください。`;
      // 「何か記入があるか」だけを見るもの(any)は、要る中身が様式の注ではっきりしないので推奨
      if (rule.need === 'any') addAs(issues, 'CL-LEGAL-FOLLOWUP-BLANK', 'should', section.id, message, suggestion);
      else addAs(issues, 'CL-LEGAL-FOLLOWUP-BLANK', 'must', section.id, message, suggestion);
    }
  }
}

// 同じ設問の中で、両方は選べない選択肢を2つ以上選んでいないか(様式の定義の exclusive)
function checkLegalExclusiveChoices(report, issues) {
  for (const section of report.legal || []) {
    if (!section.present) continue;
    for (const rule of section.definition?.exclusive || []) {
      const row = legalRow(section, rule.table, rule.row);
      if (!row || row.checked.length < 2) continue;
      const labels = row.checked.map((label) => String(label).normalize('NFKC'));
      const hit = rule.options.filter((option) => labels.some((label) => label.includes(String(option).normalize('NFKC'))));
      if (hit.length < 2) continue;
      add(issues, 'CL-LEGAL-CHOICE-MULTI', section.id, `${questionRef(row.prompt)}で、${rule.what}の選択肢の2つ以上にチェックがあります（${hit.join('・')}）。`, '当てはまる1つだけにチェックしてください。');
    }
  }
}

// 関係法規欄の書き方(推奨基準・目安)
function checkLegalWriting(report, issues) {
  for (const section of report.legal || []) {
    if (!section.present) continue;
    // 推奨基準: 同意者は「家族」ではなく具体的な続柄を書く(J-R04-042-1。4-1 の続きの欄の頭が「家族」だけ)
    if (section.id === 'legal_iryohogo') {
      const relation = String(namedLegalRow(section, 'consent_relation')?.free_text || '').normalize('NFKC').trim();
      // 設問の行を読めないときは、どの設問かを言えないので出さない
      const question = namedLegalRow(section, 'consent_question');
      if (question && /^家族(?:等)?(?:\s|$)/.test(relation)) {
        add(issues, 'SR-RELATION-FAMILY', section.id, `${questionRef(question.prompt)}の同意者の続柄が「家族」となっています。`, '「妻」「母」など、具体的な続柄を記載してください。');
        withBasis(issues, RELATION_BASIS, RELATION_SOURCE);
      }
    }
    // 推奨基準: 告知・説明の相手が家族のときも続柄を書く(J-R04-042-1。評価基準用テストレポート05)
    // 1つの欄の中の文の途中の改行はつなぐ(別の欄とは混ぜない)
    const family = legalRowsInScope(section).flatMap((row) => familyNoticeQuotes(String(row.free_text || '').split(/\n/).map((line) => line.trim()).filter(Boolean)));
    if (family.length) addFamilyNotice(issues, section.id, '自由記載', family);
    // 目安: 括弧書きの自由記載は各々100字程度(J-R03-088-1)。200字を超えるものを情報で出す(以前は150字)
    const rows = legalRowsInScope(section);
    const long = rows.filter((row) => countCharacters(meaningfulText(row.free_text, report.definition)) > 200);
    if (long.length) {
      add(issues, 'CL-LEGAL-FREE-TEXT-LONG', section.id, `200字を超える自由記載が${long.length}か所あります。`, 'それぞれ100字程度に、簡潔にまとめてください。');
      withBasis(issues, '括弧書きの個所で自由記載を求めている項目については各々100字程度で簡潔にまとめること。', { document: '様式3-1', section: '関係法規欄の注書き' });
    }
  }
}

// 告知・説明の相手を「家族」とだけ書いた文(「本人と家族に告知した」「家族に病状を説明した」)。「家族等」(法令の用語)、
// 「家族歴」などの語は除く。「家族に」「家族へ」「家族に対して」のあと、句読点と別の相手の語(「…に」「…へ」。「について」「に関し」は除く)を
// 挟まない30字以内に「告知」「説明」「知らせ」「伝え」があるものだけ(「家族に病歴を聴取し、本人に説明した」「家族に付き添われた本人に
// (対して・へ)説明した」は説明の相手が本人、「家族にあたる母に」は続柄が書いてあるので拾わない)。ほかの書き方は
// AI が見る(振り分けの J-R04-042-1 の見ない部分に同じ条件を書いている)。「説明を求めた」「説明を受けた」は家族が説明の相手でないので除く
const FAMILY_NOTICE = /家族(?!等)(?:に|へ)(?!あたる|当たる|あたり|当たり)(?:対し(?:て)?)?(?:も|は)?(?:(?!に(?!つい|関し)|へ)[^。．.\n、,，]){0,30}?(?:告知|説明|知らせ|伝え)(?!を求め|を受け)/g;
// 1つの欄・節の中の行は、改行の位置によらずつないで見る(句点で文が切れるので、別の文とは混ざらない。「家族に病状を詳しく」で改行して
// 「説明した。」も拾う)。Word のコメントの付け先にする引用は、見つけた所のうち元の1行に収まる最も長い部分にする
// (つないだ行をまたぐ文字列は文書にない)
function familyNoticeQuotes(lines) {
  const joined = lines.join('');
  const parts = [];
  for (let at = 0, index = 0; index < lines.length; index += 1) {
    parts.push({ start: at, end: at + lines[index].length });
    at += lines[index].length;
  }
  return [...joined.matchAll(FAMILY_NOTICE)].map((match) => {
    const from = match.index;
    const to = from + match[0].length;
    const pieces = parts.map((part) => [Math.max(from, part.start), Math.min(to, part.end)]).filter(([a, b]) => b > a);
    const [a, b] = pieces.sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0];
    return joined.slice(a, b);
  });
}
function addFamilyNotice(issues, sectionId, place, quotes) {
  add(issues, 'SR-RELATION-FAMILY', sectionId, `${place}に、告知・説明の相手を「家族」とだけ記載した箇所が${quotes.length}か所あります。`,
    '「妻」「母」など、具体的な続柄を記載してください。', quotes.slice(0, 3));
  withBasis(issues, RELATION_BASIS, RELATION_SOURCE);
}
// 本文の告知・説明の相手(医師が書いた行だけ)。Word のコメントを付けられるよう、節ごとに body.<節の ID> で出す
function checkFamilyNoticeInBody(report, issues) {
  for (const { id, lines } of bodySectionEntries(report)) {
    const quotes = familyNoticeQuotes(lines);
    if (quotes.length) addFamilyNotice(issues, `body.${id}`, '本文', quotes);
  }
}

// 医療保護6(告知)の選択肢は入院日で分かれる(2023年3月31日以前の入院は「入院時に行った」、2023年4月1日以後は
// 「入院時に患者本人及び同意を行った家族等に対して告知を行った」。J-N-S1-21-3・21-4)。
// 医療保護入院の回がすべて同じ側にあるときだけ、反対側の選択肢を選んでいないかを見る
function checkLegalNoticePeriod(report, issues) {
  const marks = coverMarks(report.definition);
  const section = (report.legal || []).find((item) => item.id === 'legal_iryohogo' && item.present);
  if (!section) return;
  // ⑥のすべての行を読めたときだけ「全回が同じ側」と決める(読み落とした回があると、正しい選択肢を誤りとしうる)
  if (!admissionsFullyRead(report.cover)) return;
  const starts = (report.cover?.admissions?.parsed || []).filter((item) => normalizeAdmissionType(item.type) === '医療保護入院').map((item) => item.start).filter(isIsoDate);
  if (!starts.length) return;
  const after = starts.every((date) => date >= '2023-04-01');
  const before = starts.every((date) => date < '2023-04-01');
  if (!after && !before) return;
  const row = namedLegalRow(section, 'notice');
  for (const choice of row?.checked || []) {
    const text = String(choice).normalize('NFKC');
    const old = /3月31日以前/.test(text);
    const current = /4月1日以後/.test(text);
    if ((after && old) || (before && current)) {
      add(issues, 'CL-LEGAL-NOTICE-PERIOD', section.id, `${questionRef(row?.prompt)}で「${summarize(choice)}」が選択されていますが、医療保護入院の入院日（${starts.join('、')}）は${after ? '2023年4月1日以後' : '2023年3月31日以前'}です。`, `表紙${marks.admissions}の入院日が誤っている場合は、${marks.admissions}を修正してください。正しい場合は、当てはまる選択肢に変更してください。入院時に告知した場合は${after ? '「入院時に患者本人及び同意を行った家族等に対して告知を行った」' : '「入院時に行った」'}、延期した場合は「延期して(4週間以内)告知を行った」です。`);
    }
  }
}

function checkLegal(report, issues) {
  const marks = coverMarks(report.definition);
  const admissions = report.cover.admissions.parsed || [];
  const knownTypes = new Set(admissions.map((item) => normalizeAdmissionType(item.type)).filter(Boolean));
  // 不要なセクションと確定するのは、⑥のすべての行を読めたときだけ
  const hasReliableTypes = admissionsFullyRead(report.cover);
  for (const section of report.legal) {
    const definition = section.definition;
    const required = definition.restraint_section ? report.cover.restraints.has_restraint : definition.admission_types?.some((type) => knownTypes.has(type));
    if (required && !section.present) add(issues, 'CL-LEGAL-SECTION-MISSING', section.id, `${section.heading}の欄がありません。`, `表紙${marks.admissions}・${marks.restraints}に対応するこの欄を元の様式からコピーし、必要事項を記載してください。`);
    // 入院形態のセクションは⑥をすべて読めたとき、行動制限のセクションは⑩が確かに「無」のときだけ不要と確定する
    const surelyUnneeded = definition.restraint_section
      ? Boolean(report.cover.restraints.no_restraint) && !report.cover.restraints.has_restraint && report.cover.restraints.confidence !== '解析不能'
      : hasReliableTypes;
    if (surelyUnneeded && section.present && !required) add(issues, 'CL-LEGAL-SECTION-UNNEEDED', section.id, `表紙の入院形態・行動制限にない${section.heading}の欄が残っています。`, 'この欄全体を削除してください。');
    if (!required || !section.present) continue;
    // 同じ入院形態が⑥に2回以上あると、様式は回ごとに分けて書くが、解析は最初の様式だけを読むので、時期の条件のある行は
    // どの回の様式かを決められない。そのときは時期の条件のある行を確かめない(AI へ)
    const sameTypeRows = admissions.filter((item) => (definition.admission_types || []).includes(normalizeAdmissionType(item.type))).length;
    for (const rule of definition.required_rows || []) {
      if (sameTypeRows > 1 && (rule.from || rule.until)) continue;
      if (!legalRuleApplies(rule, admissions, definition)) continue;
      // unless_row: その行の選択肢にチェックがあれば必須にしない。医療保護1 は、2(選択肢は「12時間以内であった」
      // だけ)にチェックがあれば特定医師の判定なので除く(J-N-S1-14-2)。医療保護4-2・4-3(2014年3月31日以前の入院)は
      // 症例として考えないので様式の定義に約束を置かない。自由記載だけでは免除しない(「該当なし」などの記載で必須の行が外れないように)
      if (Number.isInteger(rule.unless_row)) {
        const other = section.rows.find((candidate) => candidate.template_table_index === rule.table && candidate.row_index === rule.unless_row);
        if (other && other.checked.length > 0) continue;
      }
      for (const rowIndex of rule.rows) {
        const row = section.rows.find((candidate) => candidate.template_table_index === rule.table && candidate.row_index === rowIndex);
        // 未チェックのチェックボックス記号(☐等)だけが記入欄に残っている場合は「記入あり」とみなさない
        if (row && row.checked.length === 0 && !meaningfulText(row.free_text, report.definition)) add(issues, 'CL-LEGAL-CHECKBOX-BLANK', section.id, `${questionRef(row.prompt)}のチェックが見つかりません。`, '当てはまる選択肢にチェックしてください。');
      }
    }
  }
}

module.exports = { checkLegalFollowUps, checkLegalExclusiveChoices, checkLegalWriting, checkFamilyNoticeInBody, checkLegalNoticePeriod, checkLegal };
