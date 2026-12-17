'use strict';

// AI添削で確かめる点の、表紙から決める条件の判定。
// 判定項目ごとの条件(入院形態・行動制限・入院日の時期・症例番号など)を「該当 / 該当しない / 分からない」に決め、
// この症例に当てはまらないと確かめられた判定項目を返す。外し方の考え方は lib/ai/aiplan.js の冒頭を参照。
// 表紙の値は条件を決めるのに使うだけで、AI へは送らない。

const { ADMISSION_TYPES, coverFacts, yearsBetween } = require('../docx/reportfacts');
const { coverEntriesOutsideFields } = require('./age-gate');
const { addMonthsIso } = require('../docx/datemath');

const norm = (text) => String(text || '').normalize('NFKC');
// 本文の始まりの目印(先に見つかったものから本文とみなす)。lib/ai/prompt.js も同じものを使う
const BODY_START_MARKERS = Object.freeze(['【本文】', '【初診時主訴】', '【現病歴】']);
// 成年年齢は2022年4月1日に20歳から18歳になった(民法の改正。施行日に18・19歳の者は同日に成年)
const MAJORITY_CHANGE = '2022-04-01';
// その日に年齢で未成年だったか(誕生日の0時からその年齢。lib/docx/reportfacts.js の年齢の境界)。
// 婚姻による成年擬制(2022年3月31日まで)は表紙から分からないので見ない(未成年の側に倒れ、点は外れない)
const minorOn = (birthDate, date) => yearsBetween(birthDate, date) < (date >= MAJORITY_CHANGE ? 18 : 20);

// 医師が書いた部分(本文と関係法規欄の自由記載)。入院形態・行動制限の語がないことを確かめるのに使う。
// 様式の文(設問・見出し)には入院形態の語がすべて並ぶので関係法規欄は自由記載だけにし、本文は解析した節に加えて
// 文書全体の【本文】以降も見る(見出しを変えて節の解析から漏れた本文も拾う)。【本文】の目印が見つからなければ
// complete: false にし、語がないことを理由に外さない
function physicianText(report) {
  const legal = (report.legal || []).flatMap((section) => (section?.rows || []).map((row) => row?.free_text || ''));
  const documentText = String(report.document?.text || '');
  let bodyStart = -1;
  for (const marker of BODY_START_MARKERS) {
    bodyStart = documentText.indexOf(marker);
    if (bodyStart >= 0) break;
  }
  // 文書全体の【本文】以降から、解析した節で様式の文と分かった行(節の text にあって physician_text にない行。注書きなど)を除く。
  // 様式の注書きには入院形態・行動制限の語がすべて並ぶので、残すと何も外せなくなる
  const lineKey = (line) => norm(line).replace(/\s+/g, '');
  const physicianLines = new Set(Object.values(report.body?.sections || {}).flatMap((section) => String(section?.physician_text || '').split(/\r?\n/).map(lineKey)));
  const templateLines = new Set(Object.values(report.body?.sections || {})
    .flatMap((section) => (section?.physician_text != null ? String(section?.text || '').split(/\r?\n/).map(lineKey) : []))
    .filter((key) => key && !physicianLines.has(key)));
  const documentBody = bodyStart >= 0
    ? documentText.slice(bodyStart).split(/\r?\n/).filter((line) => !templateLines.has(lineKey(line))).join('\n')
    : '';
  const sectionText = Object.values(report.body?.sections || {}).map((section) => (section?.physician_text != null ? section.physician_text : (section?.text || '')));
  // 取り切れたとみなすのは、文書の先頭の【本文】の目印があり(途中の【現病歴】などだけでは、その前の本文を取れていないかもしれない)、
  // 関係法規欄に解析できなかった節がないときだけ
  const bodyComplete = documentText.includes('【本文】');
  const legalComplete = !(report.legal || []).some((section) => section?.present && section?.confidence === '解析不能');
  return { text: norm([...sectionText, ...legal, documentBody].join('\n')), complete: bodyComplete && legalComplete };
}

// 条件を決めるための表紙の事実。表紙の欄の外に数や日付の記入があれば(医師が表紙の表に足した行に書いた入院かもしれない。lib/ai/age-gate.js の coverEntriesOutsideFields)、
// ⑥の全行を読めないときと同じに扱う(⑥の行を使わず、18歳未満の症例かは当たるときだけ決め、18歳に達していたかは達していないときだけ決める。
// lib/docx/reportfacts.js の⑥を読み切れないときの決め方と同じ)。AI へ送る⑥の期間はこれを使わない
function conditionCoverFacts(report) {
  const cover = coverFacts(report);
  if (!coverEntriesOutsideFields(report)) return cover;
  return { ...cover, rows: null, childCase: cover.childCase ? true : null, reached18AtStart: cover.reached18AtStart === false ? false : null };
}

// 入院形態の手がかりをまとめる。readable は、ほかの形態がないと言えるだけ読めたか(⑥の全行か、残した関係法規欄の節)。
// ③(主な入院形態。措置入院か医療保護入院の1つだけ)と、⑥の一部だけ読めた行の形態は、その形態がある手がかりにだけ使い、
// ほかの形態がないことは決めない(③と別の形態も、読めなかった⑥の行の形態もありうるため)
function admissionSources(facts) {
  const types = new Set([...(facts.rows || []).map((row) => row.type), ...(facts.admissionTypes || []), facts.primaryType, ...(facts.legalTypes || [])].filter(Boolean));
  return { types, readable: Boolean(facts.rows) || (facts.legalTypes || []).length > 0 };
}

// 本文(医師が書いた部分)に、その入院形態に入った・変えたと読める書き方(「とした」「に変更」「に移行し」「で入院」など)があるか。
// 語があるだけでは見ない(医療保護入院の要件の決まり文句「任意入院となるよう努めた」や、経過の説明に出る別の形態の語で、
// 何も外せなくなるため。入院形態の条件もこの決め方にする)
function enteredType(type, text) {
  // 「緊急措置入院とした」を「措置入院とした」と読まない(緊急措置入院だけの症例で措置入院の点が外れなくなっていた)
  return new RegExp(`${type === '措置入院' ? '(?<!緊急)' : ''}${type}(?:とした|とし[、。て]|となった|となり|とする|に変更|へ変更|に切り替|へ切り替|に切替|へ切替|に移行し|へ移行し|に移行と|で入院|で再入院)`).test(text);
}

// ⑥の誤記・書き漏らしを疑う手がかり: 本文に⑥にない入院形態に入った・変えた書き方や再入院の語があるか、
// ③・関係法規欄の節に⑥にない入院形態があるか
function textSuggestsOtherRows(rows, physician, facts = {}) {
  if (!physician.complete) return true;
  const types = new Set(rows.map((row) => row.type));
  if ([facts.primaryType, ...(facts.legalTypes || [])].some((type) => type && !types.has(type))) return true;
  if (ADMISSION_TYPES.some((type) => !types.has(type) && enteredType(type, physician.text))) return true;
  // ⑥にある形態の、⑥より古い回: 1つの文に、⑥のその形態の最初の入院より前の年月と、その形態に入った書き方がある
  if (olderEntrySentence(rows, physician.text)) return true;
  if (/入院形態を変更|入院形態の変更/.test(physician.text)) return true;
  // 再入院の語は、⑥に同じ形態が2行以上あり、その文の形態(書いていなければ⑥のどれか)が2行以上の形態のときだけ⑥の行のことと読み、
  // 書き漏らしを疑わない。1行しかない形態の再入院は疑う
  const counts = {};
  for (const row of rows) counts[row.type] = (counts[row.type] || 0) + 1;
  const repeated = (type) => (counts[type] || 0) > 1;
  return String(physician.text).split(/[。\n]/).filter((sentence) => /再入院|再度入院|再び入院/.test(sentence)).some((sentence) => {
    const named = ADMISSION_TYPES.filter((type) => new RegExp(`${type === '措置入院' ? '(?<!緊急)' : ''}${type}`).test(sentence));
    return named.length ? named.some((type) => !repeated(type)) : !Object.keys(counts).some(repeated);
  });
}

// 文の中の年月(西暦の「2023年12月」「2023/12」、和暦の「令和5年12月」「平成30年」)を YYYY-MM で返す。月がなければ12月とする
// (その年のうちのいつかなので、⑥の入院より前と言えるのは年が前のときだけになる)
const ERA_START = { 平成: 1988, 令和: 2018 };
function yearMonths(text) {
  const out = [];
  const sentence = String(text).normalize('NFKC')
    .replace(/((?:19|20)[0-9]{2})\s*年\s*\(\s*(?:平成|令和)\s*(?:元|[0-9]{1,2})\s*年\s*\)/g, '$1年')
    .replace(/(?:平成|令和)\s*(?:元|[0-9]{1,2})\s*年\s*\(\s*((?:19|20)[0-9]{2})\s*年\s*\)/g, '$1年');
  const pad = (n) => String(n).padStart(2, '0');
  for (const m of sentence.matchAll(/((?:19|20)[0-9]{2})\s*(?:年\s*(?:([0-9]{1,2})\s*月)?|[/.-]\s*([0-9]{1,2})(?![0-9]))/g)) out.push(`${m[1]}-${pad(m[2] || m[3] || 12)}`);
  for (const m of sentence.matchAll(/(平成|令和)\s*(元|[0-9]{1,2})\s*年\s*(?:([0-9]{1,2})\s*月)?/g)) out.push(`${ERA_START[m[1]] + (m[2] === '元' ? 1 : Number(m[2]))}-${pad(m[3] || 12)}`);
  return out;
}

// ⑥にある形態に、⑥のその形態の最初の入院より前に入ったと読める文があるか(同じ形態の古い回の書き漏らし)
function olderEntrySentence(rows, text) {
  const first = {};
  for (const row of rows) if (row.type && row.start && (!first[row.type] || row.start < first[row.type])) first[row.type] = row.start;
  return String(text).split(/[。\n]/).some((sentence) => Object.entries(first).some(([type, start]) => enteredType(type, sentence)
    && yearMonths(sentence).some((ym) => ym < start.slice(0, 7))));
}

// 関係法規欄の行(節・設問の文・チェックした選択肢)。行動制限の設問のチェック・「していない」側の選択肢を見るのに使う
function legalRows(report) {
  return (report.legal || []).filter((section) => section?.present).flatMap((section) => (section.rows || [])
    .map((row) => ({ section: section.id, prompt: norm(row?.prompt || ''), checked: (row?.checked || []).map(norm) })));
}

// ⑦-1・⑧-1 に「継続中」と書いてあるか(申請日現在も担当を継続している症例。J-R03-076-2 の「(申請日現在継続中)」)
function careOngoing(report) {
  const cover = report.cover || {};
  return /継続中/.test(norm(`${cover.inpatient_care_period?.raw || ''}\n${cover.outpatient_care_period?.raw || ''}`));
}

// 本文で、入院期間を3か月より短く定めたと読める書き方(「入院期間を2か月と定めた」「入院期間は1ヶ月」「入院期間を60日」
// 「入院期間を8月31日までとした」)。NFKC のあとの文で見る。「入院期間は3ヶ月と定めた」は当たらない
// 語順(「2か月の入院期間」)・改行・漢数字の違いでも拾うよう、「入院期間」を含む文(。まで。改行はつなぐ)の中に、
// 3か月のほかの期間・日数・年月日があれば短いか決められないとする。「3ヶ月を超えない範囲で」「3ヶ月と定めた」だけの文は当たらない
const THREE_MONTHS = /(?:3|三)\s*(?:か|ヶ|ケ|カ|ヵ|箇|ヶ)\s*月/g;
const PERIOD_EXPRESSION = /[0-9一二三四五六七八九十]+\s*(?:か|ヶ|ケ|カ|ヵ|箇|ヶ)?\s*(?:月|日|週)/;
function shortPeriodStated(text) {
  return String(text).replace(/\r?\n/g, '').split('。')
    .some((sentence) => sentence.includes('入院期間') && PERIOD_EXPRESSION.test(sentence.replace(THREE_MONTHS, '')));
}

// 本文に limit(YYYY-MM-DD)の月以後の年月(西暦・和暦)か、「X+1年」のように伏せた年の次の年以後があるか。
// ⑥の退院日より後に退院したと本文にあるかもしれないので、入院期間の更新の点を外さない(外来の受診の日付などでも外さない側に倒れる)
function laterDateInText(text, limit) {
  if (yearMonths(text).some((ym) => ym >= limit.slice(0, 7))) return true;
  return /X\s*\+\s*[1-9]/.test(String(text).normalize('NFKC'));
}

// 行動制限の種類ごとに、関係法規欄の＜行動制限＞の設問の文で探す語
const RESTRAINT_PROMPT_WORDS = { 隔離: '隔離', 身体的拘束: '拘束', 任意入院者の開放処遇の制限: '開放処遇', 電話の制限: '電話', 面会の制限: '面会' };
function restraintCheckedInLegal(rows, values, noneOnCover = false) {
  return (rows || []).some((row) => {
    if (row.section !== 'legal_restraint' || !row.checked.length) return false;
    const named = Object.values(RESTRAINT_PROMPT_WORDS).filter((word) => row.prompt.includes(word));
    // 種類を名指ししない設問(「行動制限を行った場合」など)のチェックは、⑩が「無」のときだけ(⑩と食い違う)どの種類でも外さない。
    // ⑩でほかの種類を選んでいれば、そのチェックはその種類のことと読む
    if (!named.length) return noneOnCover && /行動制限/.test(row.prompt);
    return values.some((value) => row.prompt.includes(RESTRAINT_PROMPT_WORDS[value] || value));
  });
}

// 条件の種類(spec.型)ごとの決め方。
// 2つ目の引数は evaluateCondition が作る: facts(coverFacts と関係法規欄の行・担当の継続)、physician(physicianText の戻り値)、
// restraintMarks(行動制限の目印)、rows(⑥の回。読めなければ null)、absent(words)(本文を取り切れていてどの語もない)、
// relevantRows()(その判定項目の入院形態の回。入院形態の条件がなければ⑥のすべての回)。表にない種類は「分からない」
const CONDITION_EVALUATORS = Object.freeze({
  '入院形態'(spec, { facts, physician, rows }) {
    // 表紙(⑥と③)・関係法規欄に残した節(使わない節は消すので、残っている節の入院形態)・本文の「入った・変えた」書き方の
    // 3つで決め、AI には回さない。どれかにあれば当てはまり、どれにもなければ当てはまらない。
    // ⑥の全行も関係法規欄の節も読めないときは分からない(③・⑥の一部の行だけでは外さない)
    const sources = admissionSources(facts);
    if (spec.値.some((type) => sources.types.has(type) || enteredType(type, physician.text))) return '該当';
    // ⑥の全行を読めず、2つの形態をまとめた節(＜緊急措置入院又は応急入院＞)が残っていれば、その2つはどちらもありうる
    if (!rows && spec.値.some((type) => (facts.legalSharedTypes || []).includes(type))) return '分からない';
    // 本文を取り切れていなければ、取れなかった本文にその形態に入った書き方があるかもしれないので外さない
    return sources.readable && physician.complete ? '該当しない' : '分からない';
  },
  '入院形態がない'(spec, { facts, physician, rows }) {
    // その形態がどこにもない症例だけに当てる点(J-R04-073-2「任意入院・医療保護入院のみの症例」)。
    // 手がかりのどれかにあれば当てはまらない。⑥を読めて本文を取り切れ、書き漏らしを疑う手がかりもないときだけ当てはまる
    const sources = admissionSources(facts);
    if (spec.値.some((type) => sources.types.has(type) || enteredType(type, physician.text))) return '該当しない';
    return rows && physician.complete && !textSuggestsOtherRows(rows, physician, facts) ? '該当' : '分からない';
  },
  '行動制限'(spec, { facts, restraintMarks, absent }) {
    const r = facts.restraints;
    if (r && r.selected.some((label) => spec.値.some((value) => norm(label).includes(value.replace('の制限', ''))))) return '該当';
    // ⑩を読めて「無」か、ほかの種類を選んでいるとき、本文にも目印の語がなければ当てはまらない
    if (!r || (!r.none && !r.selected.length)) return '分からない';
    // 関係法規欄の＜行動制限＞のその種類の設問にチェックがあれば、⑩の誤記を疑い外さない
    if (restraintCheckedInLegal(facts.legalRows, spec.値, r.none)) return '分からない';
    return absent(spec.値.flatMap((value) => restraintMarks[value] || [value])) ? '該当しない' : '分からない';
  },
  '入院日'(spec, { facts, physician, rows, relevantRows }) {
    if (!rows) return '分からない';
    const relevant = relevantRows();
    if (!relevant.length) return '分からない';
    let unknown = false;
    for (const row of relevant) {
      if (spec.以前 && row.start <= spec.以前) return '該当';
      if (spec.以後) {
        if (row.start >= spec.以後) return '該当';
        if (spec.入院中も) {
          if (!row.end) unknown = true; // 退院日がない(継続中・読めない)回は、その日に入院していたか分からない
          else if (row.end >= spec.以後) return '該当';
        }
      }
    }
    // ⑥に書き漏らした回があるかもしれないとき(本文に⑥にない入院形態・再入院・変更の語がある)は、時期でも外さない
    // (⑥には古い回だけ、本文に新しい回、のとき新しい時期の判定項目を外していた)
    return unknown || textSuggestsOtherRows(rows, physician, facts) ? '分からない' : '該当しない';
  },
  '症例番号'(spec, { facts }) {
    if (facts.caseNumber == null) return '分からない';
    return spec.値.includes(facts.caseNumber) ? '該当' : '該当しない';
  },
  '外来'(_spec, { facts }) {
    // ⑧-1 に期間があれば通院治療をした。空でも「していない」とは決めない(書き漏らしを見つける判定項目を外さない)
    return facts.outpatientFilled ? '該当' : '分からない';
  },
  '外来の症例'(spec, { facts, absent }) {
    // 外来移行症例の点。⑧-1 に期間があれば当てはまる。⑧-1・⑧-2 がどちらも空欄で、本文を取り切れていて
    // 本文に「外来」「通院」の語もなければ当てはまらない(⑧の書き漏らしを見る点は spec.外さない で残す)
    if (facts.outpatientFilled) return '該当';
    const state = facts.outpatientState || {};
    return state.care === '空欄' && state.supervisor === '空欄' && absent(spec.目印 || ['外来', '通院']) ? '該当しない' : '分からない';
  },
  '本文の語'(spec, { absent }) {
    // 本文でしか分からない出来事(退院等の請求など)。本文を取り切れていて、その語がどれもなければ当てはまらない
    return absent(spec.目印) ? '該当しない' : '分からない';
  },
  '転院'(spec, { facts, absent }) {
    // 同じ入院形態のままの転院(⑨)。⑨にチェックがあれば当てはまる。⑨を読めてチェックがなく、本文に転院の語もなければ当てはまらない
    if (facts.transferChecked) return '該当';
    return facts.transferChecked === false && absent(spec.目印 || ['転院', '転医']) ? '該当しない' : '分からない';
  },
  '関係法規欄でしていない'(spec, { facts, physician, rows, absent }) {
    // 関係法規欄の設問で「していない」側の選択肢だけを選び、本文を取り切れていて本文にもその語がなく、その形態が⑥に1回だけ
    // (回の対応が決まる)のときだけ当てはまらない(委員会・告知の延期)。チェックが空・読めない・「した」側もある・
    // 本文と食い違う(本文に語がある)ときは外さない
    if (!rows || rows.filter((row) => row.type === spec.形態).length !== 1) return '分からない';
    // 本文に⑥にない回があるかもしれないときは、チェックと回の対応が決まらないので外さない
    if (textSuggestsOtherRows(rows, physician, facts)) return '分からない';
    const row = (facts.legalRows || []).find((x) => x.section === spec.節 && x.prompt.includes(spec.設問));
    if (!row || !row.checked.length) return '分からない';
    const did = row.checked.some((label) => new RegExp(spec.した).test(label));
    const didNot = row.checked.some((label) => new RegExp(spec.していない).test(label));
    return didNot && !did && absent(spec.目印) ? '該当しない' : '分からない';
  },
  '関係法規欄でチェックなし'(spec, { facts, physician, rows, absent }) {
    // 「した」側の選択肢しかない設問(任意入院者の退院制限・特定医師の判定・入院期間の更新)。設問のすべてにチェックがなく、
    // 本文を取り切れていて本文にも目印の語がなく、その形態が⑥に1回だけで書き漏らしを疑う手がかりもないときだけ当てはまらない。
    // 上限の月があれば、その回が入院日からその月数のうちに退院したときだけ(3か月を超える医療保護入院は更新が要るので残す)
    if (!rows) return '分からない';
    const typed = rows.filter((row) => row.type === spec.形態);
    if (typed.length !== 1 || textSuggestsOtherRows(rows, physician, facts)) return '分からない';
    if (spec.上限の月) {
      // n か月後の同じ日(その月にない日は月末)
      const limit = addMonthsIso(typed[0].start, spec.上限の月).iso;
      if (!(typed[0].end && typed[0].end < limit)) return '分からない';
      // 初回の入院期間を上限より短く定めた・期間を決められない書き方が本文にあれば、上限のうちの退院でも更新がありうるので外さない
      // (厚労省の例: 初回2か月)。本文に上限の日以後の年月があれば、⑥の退院日と食い違うかもしれないので外さない
      if (shortPeriodStated(physician.text) || laterDateInText(physician.text, limit)) return '分からない';
    }
    // 設問の行と、そのあとの設問文のない続きの行(答えのチェックが次の表の行に分かれることがある)のどこにもチェックがないこと
    const sectionRows = (facts.legalRows || []).filter((x) => x.section === spec.節);
    const answered = spec.設問.map((text) => {
      const at = sectionRows.findIndex((x) => x.prompt.includes(text));
      if (at < 0) return null;
      let checked = sectionRows[at].checked.length > 0;
      for (let next = at + 1; next < sectionRows.length && !sectionRows[next].prompt.trim(); next += 1) checked ||= sectionRows[next].checked.length > 0;
      return checked;
    });
    if (answered.some((checked) => checked !== false)) return '分からない';
    return absent(spec.目印) ? '該当しない' : '分からない';
  },
  '担当の継続'(_spec, { facts }) {
    // 申請日現在も担当を継続している症例(J-R03-076 系)。⑦-1・⑧-1 に「継続中」とあれば当てはまる。日付だけのときは、継続中でも
    // 申請日以前の任意の日を書いてよい(J-R03-076-2)ので決めない。当てはまらないとは決めない
    return facts.careOngoing ? '該当' : '分からない';
  },
  '外来でない'(_spec) {
    return '分からない';
  },
  '形態の変更'(_spec, { facts, physician, rows }) {
    if (!rows) return '分からない';
    if (new Set(rows.map((row) => row.type)).size > 1) return '該当';
    return textSuggestsOtherRows(rows, physician, facts) ? '分からない' : '該当しない';
  },
  '形態の移行'(spec, { facts, physician, rows }) {
    if (!rows) return '分からない';
    for (let index = 1; index < rows.length; index += 1) {
      if (spec.前.includes(rows[index - 1].type) && spec.後.includes(rows[index].type)) return '該当';
    }
    return textSuggestsOtherRows(rows, physician, facts) ? '分からない' : '該当しない';
  },
  '同じ形態が複数回'(_spec, { facts, physician, rows }) {
    if (!rows) return '分からない';
    const counts = {};
    for (const row of rows) counts[row.type] = (counts[row.type] || 0) + 1;
    if (Object.values(counts).some((count) => count > 1)) return '該当';
    return textSuggestsOtherRows(rows, physician, facts) ? '分からない' : '該当しない';
  },
  '指導医が複数'(_spec, { facts }) {
    const { inpatient, outpatient } = facts.supervisorPeriods;
    if ((inpatient || 0) > 1 || (outpatient || 0) > 1) return '該当';
    // 該当しないと決めるのは、⑦-2 がちょうど1期間で、⑧-2 が空のときだけ
    return inpatient === 1 && outpatient === 0 ? '該当しない' : '分からない';
  },
  'ICD'(spec, { facts }) {
    if (!facts.icd) return '分からない';
    return spec.範囲外.includes(facts.icd.slice(0, 3)) ? '該当しない' : '該当';
  },
  '18歳未満'(_spec, { facts }) {
    // 表紙の期間の始まりが「18歳に達する日以後の最初の3月31日」までか(生年月日があれば18歳のときも決まる)。
    // 表紙の期間より前の外来から診療していることもありうるが、表紙の期間で決めてよい
    if (facts.childCase == null) return '分からない';
    return facts.childCase ? '該当' : '該当しない';
  },
  '18歳に達した'(_spec, { facts }) {
    // 18歳に達した患者を対象とする児童・思春期症例(057-1)。表紙の期間の始まりに、児童・思春期症例に当たり、
    // 18歳に達していた。表紙の期間より前の外来からの症例も表紙の期間で決める
    if (facts.childCase === false || facts.reached18AtStart === false) return '該当しない';
    return facts.childCase && facts.reached18AtStart ? '該当' : '分からない';
  },
  '未成年'(_spec, { facts, physician, rows, relevantRows }) {
    // その入院形態の回の入院日の年齢と、その日の成年年齢(2022年4月1日より前は20歳、以後は18歳)で決める
    if (!facts.birthDate || !rows) return '分からない';
    const relevant = relevantRows();
    if (!relevant.length) return '分からない';
    if (relevant.some((row) => minorOn(facts.birthDate, row.start))) return '該当';
    // ⑥にない回(同じ形態の古い回など)が本文にあるかもしれないときは外さない
    return textSuggestsOtherRows(rows, physician, facts) ? '分からない' : '該当しない';
  },
});

// 1つの条件を「該当 / 該当しない / 分からない」に決める。itemTypes はその判定項目の入院形態の条件の値(時期の条件はその回で見る)。
// physician は physicianText の戻り値({ text, complete })
function evaluateCondition(spec, facts, physician, restraintMarks, itemTypes = []) {
  if (!spec || spec.判定 !== '表紙') return '分からない';
  const absent = (words) => physician.complete && !words.some((word) => physician.text.includes(word));
  const rows = facts.rows;
  const relevantRows = () => (itemTypes.length ? (rows || []).filter((row) => itemTypes.includes(row.type)) : (rows || []));
  const evaluate = Object.hasOwn(CONDITION_EVALUATORS, spec.型) ? CONDITION_EVALUATORS[spec.型] : null;
  return evaluate ? evaluate(spec, { facts, physician, restraintMarks, rows, absent, relevantRows }) : '分からない';
}

// 判定項目ごとに、表紙の条件を決める。外すもの(条件は「かつ」なので、どれか1つでも該当しないと決まれば外す)と、
// 送る判定項目のうち表紙で未確定条件(AI に「当てはまるとき」として示す)を返す
function evaluateItems(data, report) {
  const facts = { ...conditionCoverFacts(report), legalRows: legalRows(report), careOngoing: careOngoing(report) };
  const physician = physicianText(report);
  const marks = data.行動制限の目印 || {};
  const excluded = new Map();
  const unknownCover = new Map();
  for (const item of data.判定項目) {
    const conditions = item.条件 || [];
    const itemTypes = conditions.filter((c) => c.型 === '入院形態').flatMap((c) => c.値);
    // spec.外さない: その判定項目では「該当しない」でも外さない(⑧の書き漏らしを見る点など)
    const results = conditions.map((c) => {
      const result = evaluateCondition(c, facts, physician, marks, itemTypes);
      return { c, result: result === '該当しない' && (c.外さない || []).includes(item.id) ? '分からない' : result };
    });
    const miss = results.find(({ result }) => result === '該当しない');
    if (miss) { excluded.set(item.id, miss.c.語); continue; }
    // 時期(入院日)の条件は、⑥の回ごとの時期を別に示し、点の文にも時期が書いてあるので添えない
    // 本文でも示す条件(時間・回などアプリが決めない部分を持つ条件)は、本文の条件として示すので重ねない
    unknownCover.set(item.id, results.filter(({ c, result }) => c.判定 === '表紙' && c.型 !== '入院日' && !c.本文でも示す && result === '分からない').map(({ c }) => c.語));
  }
  // 前提・施設が採用した判断(読み方)の条件で外すか。どれか1つが「該当しない」ならその条件の語を返し、ほかは null。
  // 判定項目の入院形態に結ばない(使える種類は照合で入院形態・行動制限に限っている)
  const excludedBy = (conditions) => (conditions || []).find((c) => evaluateCondition(c, facts, physician, marks) === '該当しない')?.語 || null;
  return { excluded, unknownCover, facts, excludedBy };
}

function excludedItems(data, report) {
  return evaluateItems(data, report).excluded;
}

module.exports = {
  BODY_START_MARKERS,
  CONDITION_EVALUATORS,
  conditionCoverFacts,
  evaluateCondition,
  evaluateItems,
  excludedItems,
  minorOn,
  norm,
  physicianText,
};
