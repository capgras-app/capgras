'use strict';

// report(lib/docx/parse.js の parseReport の戻り値)から読み取る共通の事実と計算。
// 同じ意味の計算を記載チェック(lib/localchecks/localchecks.js)・AI 添削の組み立て(lib/ai/aiplan.js・lib/ai/prompt.js)・
// 画面への応答(app/server.js)がそれぞれに持っていたので、ここに1つにした。
// ここに置くのは report の読み方だけで、AI の適用の判断(どの判定項目を外すか)と画面の名前は置かない。
// parse.js から読まれてもよいように、parse.js は読み込まない。

const { REQUIRED_COVER_FIELDS } = require('./sections');

const norm = (text) => String(text || '').normalize('NFKC');

// 表紙・本文の日付は parse.js が YYYY-MM-DD にそろえる。それ以外(未記入・書きかけ)は日付として使わない
function isIsoDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')); }

// 満年数(誕生日の到来を考慮)。月日は数値で比べる。
// 文字列("M-D")の辞書順で比べると "10-20" < "2-5" が真になり、11・12月と3〜10月をまたぐ組み合わせや
// 同月で日が1桁対2桁の組み合わせで誕生日の判定が反転する(年齢・7年要件が±1ずれる)。
function yearsBetween(start, end) {
  const a = new Date(`${start}T00:00:00Z`);
  const b = new Date(`${end}T00:00:00Z`);
  let years = b.getUTCFullYear() - a.getUTCFullYear();
  const beforeAnniversary = b.getUTCMonth() < a.getUTCMonth()
    || (b.getUTCMonth() === a.getUTCMonth() && b.getUTCDate() < a.getUTCDate());
  if (beforeAnniversary) years -= 1;
  return years;
}

// 年齢の境界。年齢計算ニ関スル法律と民法143条で、年齢は誕生日の前日の
// 終わり(24時)に加わる。そのため:
// - ある日に何歳かは誕生日で数える(yearsBetween。誕生日の0時からその年齢。2月29日生まれは平年なら3月1日から)
// - 「N歳に達する日」は誕生日の前日(2月29日生まれで平年なら2月28日)。その日の昼はまだ達していない
function ageReachDate(birth, years) {
  const [y, m, d] = birth.split('-').map(Number);
  // N年後の応当日(2月29日生まれで平年なら Date が3月1日にする)の前日
  const date = new Date(Date.UTC(y + years, m - 1, d));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

// 18歳未満の症例(児童・思春期症例)の終わりの日: 「18歳に達する日以後の最初の3月31日」(評価基準・記述上の配慮の定義)。
// 例: 2006-04-01 生まれは 2024-03-31、2006-04-02 生まれは 2025-03-31、2004-02-29 生まれは 2022-03-31
function childCaseEndDate(birth) {
  const reach = ageReachDate(birth, 18);
  const year = Number(reach.slice(0, 4));
  return `${reach.slice(5) <= '03-31' ? year : year + 1}-03-31`;
}

// ある日に18歳に達していたか。誕生日の前日(達する日)は、その日のうちに達するので決めない(null)
function reached18On(birth, date) {
  const reach = ageReachDate(birth, 18);
  if (date === reach) return null;
  return date > reach;
}

// ⑧-1・⑧-2 の記入の状態(日付は送らない)。'記入あり'(医師が何か書いた)・'空欄'(空・行ごと消した)・'読めない'
function outpatientFieldState(field) {
  if (!field) return '読めない';
  if (field.confidence === 'ok') return '記入あり';
  return field.confidence === '低信頼' ? '空欄' : '読めない';
}

// 入院形態の名前。長い名前(緊急措置入院)を先に見る
const ADMISSION_TYPES = Object.freeze(['緊急措置入院', '医療保護入院', '措置入院', '応急入院', '任意入院']);
const ADMISSION_STEMS = Object.freeze(ADMISSION_TYPES.map((type) => type.replace(/入院$/, '')));
// 文にある語のうち、緊急措置(入院)の中の「措置」を数えない
function distinctNames(text, names) {
  const hits = names.filter((name) => text.includes(name));
  return hits.includes(names[0]) && hits.includes(names[2]) && !text.replaceAll(names[0], '').includes(names[2]) ? hits.filter((name) => name !== names[2]) : hits;
}
// 正式な名前がなく、略した名前(「医療保護」)がちょうど1つだけあるときの入院形態。略した書き方は記載チェックが別に
// 指摘する(CL-ADMISSION-TYPE-NAME)が、読めないままにすると⑥の入院形態を使うほかの確認がその症例で黙って働かなくなるため、
// 1つに決まるときだけ正式な名前として読む。2つ以上あれば決めない
function admissionTypeFromStem(text) {
  const stems = distinctNames(text, ADMISSION_STEMS);
  return stems.length === 1 ? `${stems[0]}入院` : null;
}
function admissionTypeOf(text) {
  const value = norm(text);
  return ADMISSION_TYPES.find((type) => value.includes(type)) || admissionTypeFromStem(value);
}
// 入院形態の欄に、入院形態がちょうど1つだけあるか(「任意入院／医療保護入院」「医療保護／任意」「医療保護入院→任意」のような
// 欄は確定しない)。正式な名前と、正式な名前を除いた残りにある略した語を合わせて数える(記載チェックの CL-ADMISSION-TYPE-NAME と
// 同じ数え方。正式な名前だけで数えると、略した語を並べた欄を1つの形態と読み、⑥にある形態の関係法規欄を不要と指摘するため)
function admissionTypeUnique(text) {
  const value = norm(text);
  const names = distinctNames(value, ADMISSION_TYPES);
  const stems = distinctNames(ADMISSION_TYPES.reduce((rest, name) => rest.replaceAll(name, ''), value), ADMISSION_STEMS);
  return names.length + stems.length === 1;
}

// 文字数の数え方(記述上の配慮 令和7年1月31日改正 2(1)エ): 半角も1文字、空白は数えない
function countCharacters(text) { return [...String(text).replace(/\s/gu, '')].length; }

// 本文の文字数を数える区分と、そこに含める見出しの字数(<入院時の状況>=8字・<入院後経過>=7字・【考察】=4字)、範囲
const BODY_COUNT_SECTIONS = Object.freeze(['on_admission', 'post_admission', 'discussion']);
const BODY_COUNT_HEADING_CHARS = Object.freeze({ on_admission: 8, post_admission: 7, discussion: 4 });
const BODY_COUNT_RANGE = Object.freeze({ min: 1200, max: 2500 });

// 公式の数え方による本文の文字数(見出しは、その節があるときだけ数える)
function bodyCharacterCount(report) {
  const sections = report.body?.sections || {};
  const text = BODY_COUNT_SECTIONS.reduce((sum, id) => sum + countCharacters(sections[id]?.text || ''), 0);
  const headings = BODY_COUNT_SECTIONS.reduce((sum, id) => sum + (sections[id]?.present ? BODY_COUNT_HEADING_CHARS[id] : 0), 0);
  return text + headings;
}

// 表紙から条件を決めるための材料。⑥の期間は全行を読めたときだけ使い、形態は別に保持する。
function coverFacts(report) {
  const cover = report.cover || {};
  const rows = cover.admissions?.parsed || [];
  const admissionsKnown = cover.admissions?.confidence === 'ok' && cover.admissions?.complete !== false && rows.length > 0
    && rows.every((row) => admissionTypeOf(row.type) && isIsoDate(row.start));
  const restraintsKnown = cover.restraints?.confidence === 'ok';
  const outDates = cover.outpatient_care_period?.dates || [];
  const inSup = cover.inpatient_supervisor?.dates || [];
  const outSup = cover.outpatient_supervisor?.dates || [];
  const birth = cover.patient?.dates?.[0];
  const careStart = cover.inpatient_care_period?.parsed?.start;
  const statedAge = report.body?.patient_age?.value;
  // 生年月日は、担当開始日の年齢が本文冒頭の年齢と合うときだけ使う(読み違いで基準を外さない)
  /** @type {string|null} */
  let birthDate = null;
  if (isIsoDate(birth) && isIsoDate(careStart) && (statedAge == null || statedAge === yearsBetween(birth, careStart))) birthDate = birth;
  const parsedRows = admissionsKnown ? rows.map((row) => ({ type: admissionTypeOf(row.type), start: row.start, end: isIsoDate(row.end) ? row.end : null })) : null;
  // 18歳未満の症例: 担当の時期の一番早い日(⑦-1・⑥・⑧-1 の始まり)で決める。表紙の期間より前の外来から診ていても、
  // 表紙の期間で決めてよい
  // ⑥を読み切れないときも読めた行の始まりは候補に入れる。ただし読めない行がもっと早いかもしれないので、その日で
  // 「当たる」「18歳に達していない」とは決めても、「当たらない」「達していた」とは決めない
  const starts = [careStart, ...rows.map((row) => row.start), cover.outpatient_care_period?.parsed?.start].filter(isIsoDate).sort();
  const firstStart = birthDate && starts.length ? starts[0] : null;
  /** @type {boolean|null} */
  let childCase = null;
  /** @type {boolean|null} */
  let reached18AtStart = null;
  if (firstStart) {
    const child = firstStart <= childCaseEndDate(birthDate);
    const reached = reached18On(birthDate, firstStart);
    childCase = child || admissionsKnown ? child : null;
    reached18AtStart = reached === false || admissionsKnown ? reached : null;
  }
  return {
    rows: parsedRows,
    // 期間の完全性とは別に、未完成の行に明記された形態も条件の手がかりにする。
    admissionTypes: (cover.admissions?.types || rows.map((row) => row.type)).map(admissionTypeOf).filter(Boolean),
    restraints: restraintsKnown ? { selected: cover.restraints.selected || [], none: Boolean(cover.restraints.no_restraint) } : null,
    caseNumber: Number.isInteger(cover.case_number?.value) ? cover.case_number.value : null,
    icd: cover.icd_code?.value ? norm(cover.icd_code.value).toUpperCase() : null,
    outpatientFilled: cover.outpatient_care_period?.confidence === 'ok' && outDates.length === 2,
    supervisorPeriods: {
      inpatient: inSup.length % 2 === 0 ? inSup.length / 2 : null,
      outpatient: outSup.length % 2 === 0 ? outSup.length / 2 : null,
    },
    birthDate,
    age: firstStart ? yearsBetween(birthDate, firstStart) : null,
    // 表紙の期間の始まりに18歳未満の症例(児童・思春期症例)に当たるか、18歳に達していたか(true/false。決められなければ null)
    childCase,
    reached18AtStart,
    outpatientState: {
      care: outpatientFieldState(cover.outpatient_care_period),
      supervisor: outpatientFieldState(cover.outpatient_supervisor),
    },
    // ⑥で読めた形態に加え、③と関係法規欄に残っている節の入院形態も手がかりにする。
    primaryType: admissionTypeOf(cover.primary_admission_type?.value),
    // 2つの形態を1つにまとめた節(＜緊急措置入院又は応急入院＞)は、どちらの形態かを決められないので手がかりにしない
    legalTypes: (report.legal || []).filter((section) => section?.present && (section.definition?.admission_types || []).length === 1)
      .flatMap((section) => section.definition.admission_types),
    // 2つの形態をまとめた節が残っているときの形態(⑥を読めないときは、どちらの形態もありうるとして外さない)
    legalSharedTypes: (report.legal || []).filter((section) => section?.present && (section.definition?.admission_types || []).length > 1)
      .flatMap((section) => section.definition.admission_types),
    // ⑨(同じ入院形態のままの転院)。チェックがあれば true、欄があって医師が何も書いていなければ false(様式の文だけで、lib/docx/parse.js では
    // ok 以外)、欄がない・医師が何か書いたのにチェックがない(読み取りの誤りかもしれない)ときは null
    transferChecked: (cover.transfer?.checked || []).length > 0 ? true : (cover.transfer?.confidence !== 'ok' && cover.transfer?.raw ? false : null),
  };
}

// 関係法規欄の節の文。表の行ごとに設問のセルと答えのセルの文を、文書の順に並べる(様式の文も含む。
// 医師が書いた部分だけが要るときは行の free_text を使う)。AI の指摘の引用を、その節の中で照らすのに使う
// (以前は節の文がなく、引用はいつも送った全文で照らしていた)
function legalSectionText(section) {
  return (section?.rows || [])
    .map((row) => [row?.prompt, row?.response].map((text) => String(text || '').trim()).filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n');
}

// 読み取れなかった欄を数える表紙の欄は、未記入を見る欄と同じ(lib/docx/sections.js の表紙の欄の表の required。
// ①申請者氏名は自筆署名の欄で、docx では空欄が正常なので入れない)
const UNPARSEABLE_COVER_FIELDS = Object.freeze(REQUIRED_COVER_FIELDS.map(([id]) => id));

// 読み取れなかった欄の一覧(文書の上からの順)。画面(app/server.js)と AI 添削(lib/ai/prompt.js)は、ここから
// それぞれの id と名前を作る。kind: admissions_incomplete(⑥の一部の行を読めない)・cover・legal・body・character_count
// - 関係法規欄の節は、残されているのに読み取れなかったものだけ(使わない節は消すのが正常。必須の節がないことは
//   記載チェックの CL-LEGAL-SECTION-MISSING が指摘する)
function unparseableFields(report) {
  const entries = [];
  if (report.cover?.admissions?.complete === false) entries.push({ kind: 'admissions_incomplete', id: 'cover.admissions', field: 'admissions' });
  for (const [field, value] of Object.entries(report.cover || {})) {
    if (UNPARSEABLE_COVER_FIELDS.includes(field) && value?.confidence === '解析不能') entries.push({ kind: 'cover', id: `cover.${field}`, field });
  }
  for (const section of report.legal || []) {
    if (section?.present && section.confidence === '解析不能') entries.push({ kind: 'legal', id: section.id, heading: section.heading });
  }
  for (const [id, section] of Object.entries(report.body?.sections || {})) {
    if (section?.confidence === '解析不能') entries.push({ kind: 'body', id: `body.${id}`, heading: section.heading });
  }
  if (report.body?.declared_count?.confidence === '解析不能') entries.push({ kind: 'character_count', id: 'body.character_count' });
  return entries;
}

module.exports = {
  ADMISSION_TYPES,
  BODY_COUNT_HEADING_CHARS,
  BODY_COUNT_RANGE,
  BODY_COUNT_SECTIONS,
  UNPARSEABLE_COVER_FIELDS,
  admissionTypeOf,
  admissionTypeUnique,
  ageReachDate,
  bodyCharacterCount,
  childCaseEndDate,
  countCharacters,
  coverFacts,
  isIsoDate,
  legalSectionText,
  reached18On,
  unparseableFields,
  yearsBetween,
};
