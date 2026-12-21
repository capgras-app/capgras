'use strict';

// AI添削プロンプトの組み立て — D1/D6/D9/D13。
// 構成: 1回目=法規・整合性、2回目=本文・医学的内容(回の定義は生成物にある)。
// 評価基準は、台帳から作った生成物(rubrics/AI添削の判定項目.json)を lib/ai/aiplan.js が表紙の条件で絞り、
// 回ごとの「まとまり」と「点」にしたものを送る(以前は rubrics/ の Markdown を見出し単位で送っていた)。
// AI はまとまりごとに判定(問題あり/問題なし/該当しない/判断できない)を返し、指摘は点の番号で返す。重要度はアプリが決める。
// レポート本文・プロンプトは stdin で渡す前提(argv には載せない=D9)。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { numberingInsertions } = require('../docx/docx');
const { buildMask } = require('../mask/mask');
const { parseLocalRules } = require('../rubrics/localrules');
const { buildPreview } = require('./aipreview');
const { BODY_START_MARKERS, buildPassPlans, loadPlanData, renderPassPlan, renderPeriods } = require('./aiplan');
const { coverFacts, isIsoDate, unparseableFields } = require('../docx/reportfacts');
const { ruleLabel } = require('../findings/rulelabels');
const { conditionCoverFacts } = require('./aiplan-conditions');
const { addMonthsIso, addDaysIso } = require('../docx/datemath');
const { NOTE_MARKER, templateNoteRanges } = require('../mask/templatenotes');
const { LIFE_HISTORY_OMITTED, lifeHistoryReplacement } = require('../mask/lifehistory');
const { readLocalRulesText, resolveStoragePaths } = require('../rubrics/storagepaths');
const { APP_NAME } = require('../shared/app-name');

// 04_施設ルール_追記 は利用者が足す追加ルール(lib/rubrics/localrules.js が生成)。配布物を差し替えても追加ルールが消えないよう、
// 生成物とは別のファイルに持ち、両方の回の最後のまとまりとして送る。
// 続柄の記号(lib/mask/maskkinship.js の区分)。送る文にあるときだけ、読み方を指示文に足す
const KINSHIP_TOKEN = /〔(?:配偶者|父母|子|きょうだい|祖父母|孫|親族|姻族)\d+〕/u;
// 入院時期を判定できない症例の制度区分の表示
const UNKNOWN_PERIOD_LABEL = '入院時期を判定できない';

async function buildAiPrompt(input, options = {}) {
  const mask = input?.mask && input?.report ? input : await buildMask(input, options);
  const report = mask.report;

  // 表紙から取り出した文字列(診断名)もプロンプトへ入るため、本文と同じマスクを通す
  // (「東京病院で診断された…」のように診断名欄へ固有情報が書かれていても漏らさない)。
  const caseMeta = describeCase(report);
  const maskedDiagnosis = caseMeta.diagnosis == null ? null : mask.mask(caseMeta.diagnosis);
  // 区分に差し込む形(区切り・かぎかっこ・印の置き換え)も先に作り、送る形のまま最終検査に通す
  const meta = { ...caseMeta, diagnosis: maskedDiagnosis, diagnosisText: quoteDiagnosis(maskedDiagnosis) };
  const storage = resolveStoragePaths({
    ...(options.rubricDir ? { rubricsDir: options.rubricDir } : {}),
    ...(options.localRulesDir ? { localRulesDir: options.localRulesDir } : {}),
  });
  // 評価基準の文は台帳から作った生成物なので、レポート由来の値は入らない(条件を決めるのに表紙を使うだけ)
  const planData = options.planData || loadPlanData(options.planPath);
  const plans = buildPassPlans(report, {
    data: planData,
    localRules: loadLocalRules(storage.localRulesDir),
    ruleLabel,
    // 推奨基準を使わないと選んだときも、追加ルールは送る
    useRecommended: options.useRecommended !== false,
  });
  // テンプレート共通の固定文(記載上の注意・注釈・関係法規の説明)はAI評価に不要なので省く。
  // 本文の様式の注書きは、空の様式との対応で決めた範囲(医師の書き足しのない段落)を目印に置き換える
  const notes = templateNoteRanges(report);
  // 生育・生活歴を送らない設定(R5)では、その節の中身を置き換える。範囲を決められなければ止める(lib/mask/lifehistory.js)。
  // 節の範囲と重なる注書きの置き換え・段落番号の挿入・伏せ字は当てない(重なった置き換えを両方当てると、ずれて節の終わりの字が残るため)
  const omitted = options.sendLifeHistory === false ? [lifeHistoryReplacement(report)] : [];
  const inOmitted = (range) => omitted.some((item) => range.start < item.end && range.end > item.start);
  const sentNoteRanges = notes.ranges.filter((range) => !inOmitted(range));
  const noteReplacements = sentNoteRanges.map((range) => ({ ...range, replacement: NOTE_MARKER }));
  const documentText = String(report.document?.text || '');
  const numbering = numberingForPrompt(report, mask, [...sentNoteRanges, ...omitted]);
  const maskedDocument = mask.maskDocument(documentText, [...noteReplacements, ...omitted, ...numbering]);
  const noteNote = describeRemainingNotes(notes.remaining);
  const reportText = tidyLegalSection(stripTemplateBoilerplate(maskedDocument));
  // 番号を足さない文。AI が番号を飛ばして段落をまたいで引用したときも、引用が実在すると確かめるのに使う(送らない)
  const unnumberedReportText = numbering.length ? tidyLegalSection(stripTemplateBoilerplate(mask.maskDocument(documentText, [...noteReplacements, ...omitted]))) : reportText;
  const reportTexts = splitReportForPasses(reportText);
  const unparseable = collectUnparseableIds(report);
  // 送る前の確認に渡す伏せた箇所。様式の注書きの範囲は送らないので含めない(maskDocument と同じ)
  const sentOperations = mask.documentMaskOperations?.(documentText)
    .filter((operation) => !sentNoteRanges.some((range) => operation.start < range.end && operation.end > range.start) && !inOmitted(operation));
  if (omitted.length) addLifeHistoryNote(plans, planData);

  // AI が箇所(section_id)に書く名前の一覧と、年齢の範囲(年齢そのものは送らない)。箇所を日本語の見出しで書いて
  // 引用を照らせない・年齢が分からず18歳未満か判断できない、が多く出たため
  const sectionGuide = describeSections(report);
  const ageNote = ageRangeNote(report);
  const templates = loadPromptTemplates(options.promptsDir);
  // 対象レポートの年の書き方(lib/mask/mask.js の yearMode)。基準の年を表紙から決められず年を伏せたときは、そう伝える
  // 回ごとの文と同じく、名前を持たないことを render で確かめる
  // 日付を XYZ 式(基準日がなければ〔日付〕)にした読み方を、年の書き方の後ろに足す(lib/mask/mask.js の dateMode)
  const dateKey = { xyz: 'dateXyz', hidden: 'dateHidden' }[mask.dateMode];
  const yearNote = (mask.yearMode === 'hidden' ? render(templates.yearHidden, {}, PROMPT_FILES.yearHidden) : render(templates.yearRelative, {}, PROMPT_FILES.yearRelative))
    // 日付の読み方は箇条書きを含むので、前後の文と段落を分ける
    + (dateKey ? `\n\n${render(templates[dateKey], {}, PROMPT_FILES[dateKey])}\n\n` : '')
    // 続柄を関係の区分の記号にした読み方は、送る文に記号があるときだけ足す(記号のない文書の指示文を変えない)
    + (KINSHIP_TOKEN.test(reportText) ? `${dateKey ? '' : '\n\n'}${render(templates.kinship, {}, PROMPT_FILES.kinship)}\n\n` : '');
  const passes = plans.map((plan) => {
    const definition = { id: plan.id, label: plan.label };
    const rubricText = renderPassPlan(plan);
    const passReportText = reportTexts[plan.id] ?? reportTexts.legal;
    const prompt = assemble({
      templates,
      rubric: rubricText,
      reportText: passReportText,
      meta,
      pass: definition,
      splitApplied: reportTexts.split,
      // XYZ 式では日数が月の長さの分だけずれるので、法令の境目に関わる暦の月数と施行日の前後は、アプリが元の日付で数えて添える
      periods: mask.dateMode === 'xyz' ? withMonthCounts(plan.periods, report) : plan.periods,
      sectionGuide,
      ageNote,
      yearNote,
      noteNote,
      lifeHistoryNote: omitted.length ? render(templates.lifeHistoryOmitted, { 置き換えの文: LIFE_HISTORY_OMITTED }, PROMPT_FILES.lifeHistoryOmitted) : null,
    });
    return {
      id: plan.id,
      label: plan.label,
      prompt,
      rubricText,
      plan,
      reportText: passReportText,
      unnumberedReportText,
      // 結果に結ぶ指示文の版。指示文は伏せ字化済みなので、ハッシュから中身は分からない
      promptSha: crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 16),
      sizes: promptSizes(prompt, rubricText, passReportText),
    };
  });
  // 最終検査: 対象レポート由来でプロンプトへ入る文字列(診断名・本文)に、表紙から抽出した
  // 既知の実値(表記ゆれを含む)が残っていれば送信しない。マスクを通し忘れた経路が今後増えても
  // ここで止める(fail-closed)。評価基準・指示文は対象外(性別語や「HK-」等の規則IDに誤反応するため)。
  const outgoing = [meta.diagnosis, meta.diagnosisText, ...passes.map((pass) => pass.reportText)];
  if (outgoing.some((text) => mask.containsKnownValue?.(text, { excludeKinds: ['gender'] }))) {
    throw Object.assign(new Error('MASKING_LEAK_DETECTED'), {
      status: 500,
      code: 'MASKING_LEAK_DETECTED',
      publicMessage: 'AIに送信する内容に、マスキングできていない個人情報が残っているため、送信を中止しました。',
    });
  }
  // 送らない節にしか出てこない実名らしき候補は、確かめなくてよい(送らないため)。元の文の送る範囲に同じ表現があれば残す。
  // 候補の文が元の文に見つからない(伏せ字をまたぐなど)ときは、送るかもしれないので残す
  /** @type {ReturnType<typeof buildPreview> | undefined} */
  let preview;
  const unresolved = omitted.length ? (mask.unresolved || []).filter((candidate) => keepsCandidate(documentText, omitted, candidate.text)) : mask.unresolved;
  return {
    passes,
    mask,
    safe: omitted.length ? unresolved.length === 0 : mask.safe,
    unresolved,
    // 生育・生活歴を送ったか(送らない設定のときは false)
    sendLifeHistory: omitted.length === 0,
    unparseable,
    meta,
    // 結果に結ぶ評価基準の版(台帳の指紋)
    ledgerFingerprint: planData?.台帳の指紋 || null,
    reportText,
    // 送信内容の確認に出す文(送る文は reportText のまま。lib/ai/aipreview.js)。
    // 組み立てが重いので、確認の窓を開くとき(読まれたとき)にだけ作る。添削の実行では読まないため
    get preview() {
      preview ??= buildPreview({
        report,
        reportText,
        // 自動の段落番号も、送る文と同じく元の文の位置に足す(関係法規欄の記入の一覧に出す行にも番号を付ける)
        operations: sentOperations ? [...sentOperations, ...numbering] : null,
        // 送る文の伏せ字と注書きの置き換え(maskDocument と同じ操作)と、その結果の文で実際に除く固定文の範囲
        replacements: [...noteReplacements, ...omitted],
        excludedInMasked: boilerplateRanges(maskedDocument),
      });
      return preview;
    },
    sizes: {
      total: passes.reduce((sum, pass) => sum + pass.sizes.total, 0),
      rubric: passes.reduce((sum, pass) => sum + pass.sizes.rubric, 0),
      report: passes.reduce((sum, pass) => sum + pass.sizes.report, 0),
      passCount: passes.length,
      passes: passes.map((pass) => ({ id: pass.id, label: pass.label, ...pass.sizes })),
    },
  };
}

// AI へ送る文に足す Word の自動の段落番号(画面の番号を AI にも見せるため。lib/docx/docx.js の numberingInsertions)。
// 次の所には足さない:
// - 様式の注書きとして置き換える段落の中(注書きごと送らない)
// - 伏せ字の範囲の内側(伏せ字の置き換えは足す所をまたぐと捨てられ、伏せた値がそのまま残るため)
// - 伏せ字の範囲が分からないとき(差し替えたマスク)
// - 関係法規欄・本文の始まりの目印で始まる段落(番号が目印の前の欄に切り分けられ、見出しから離れるため)
// - 送らない固定文(BOILERPLATE_RANGES)の始まりの段落(固定文を除いたあとに番号だけが残るため)
// 番号の文字も、ほかの送る文と同じ伏せ字を通す
function numberingForPrompt(report, mask, noteRanges) {
  if (!mask.documentMaskOperations) return [];
  const documentText = String(report.document?.text || '');
  const operations = mask.documentMaskOperations(documentText);
  const markers = [LEGAL_SECTION_START, ...BODY_START_MARKERS, ...BOILERPLATE_RANGES.map((range) => range.from)];
  const longest = Math.max(...markers.map((marker) => marker.length));
  const startsWithMarker = (at) => {
    const head = documentText.slice(at, at + longest + 200).replace(/^[\s　]+/u, '');
    return markers.some((marker) => head.startsWith(marker));
  };
  return numberingInsertions(report.document)
    .filter((insertion) => !startsWithMarker(insertion.start))
    .filter((insertion) => !noteRanges.some((range) => insertion.start >= range.start && insertion.start < range.end))
    .filter((insertion) => !operations.some((operation) => operation.start < insertion.start && operation.end > insertion.start))
    .map((insertion) => ({ ...insertion, replacement: mask.mask(insertion.replacement) }));
}

// ⑥の回ごとに、日付を XYZ 式にしたことで AI が確かに決められなくなる事実を元の日付で決めて足す。
// - 入院日から退院日までの暦の月数(入院期間3か月・更新の6か月の点のため)。入院日を1日目として数え、nか月後の同じ日の前日まで
//   (同じ日がない月は月末まで)をnか月とする
// - 2014年・2023年の4月1日に入院中か(その日をまたぐ入院の経過措置の点のため。2024年は前から示している)
function withMonthCounts(periods, report) {
  const rows = coverFacts(report).rows;
  if (!periods || !rows || rows.length !== periods.length) return periods;
  const lastDayOf = (start, months) => {
    const { iso, clamped } = addMonthsIso(start, months);
    return clamped ? iso : addDaysIso(iso, -1);
  };
  const monthCount = (row) => {
    if (!row.end) return '退院日の記入なし(入院中)';
    if (row.end <= lastDayOf(row.start, 3)) return '3か月以内';
    if (row.end <= lastDayOf(row.start, 6)) return '3か月を超え6か月以内';
    return '6か月を超える';
  };
  const inHospitalOn = (row, day) => {
    if (row.start >= day) return 'いいえ';
    if (!row.end) return '分からない';
    return row.end >= day ? 'はい' : 'いいえ';
  };
  return periods.map((period, index) => ({
    ...period,
    marks: [...period.marks,
      { label: '2014年4月1日に入院中', value: inHospitalOn(rows[index], '2014-04-01') },
      { label: '2023年4月1日に入院中', value: inHospitalOn(rows[index], '2023-04-01') },
      { label: '入院日から退院日までの暦の月数', value: monthCount(rows[index]) }],
  }));
}

function promptSizes(prompt, rubric, reportText) {
  return {
    total: prompt.length,
    rubric: rubric.length,
    report: reportText.length,
  };
}

// マスク済み・固定文除去済みの全文を、パス別の対象範囲に分割する。
// - legal: 表紙+関係法規+本文全体。現病歴・考察にある法的記載や節の解析漏れも確認する。
// - clinical: 同じ全文(表紙も送る)。表紙・関係法規欄は表記・用語・個人の特定の点で見る(prompts/回_本文.md)
// 【本文】マーカーが見つからない場合は分割せず、両パスに全文を渡す(fail-open。誤って欠落させるより安全)。
// 本文の始まりの目印(BODY_START_MARKERS)は lib/ai/aiplan.js と同じものを使う

function splitReportForPasses(reportText) {
  const text = String(reportText || '');
  let index = -1;
  for (const marker of BODY_START_MARKERS) {
    index = text.indexOf(marker);
    if (index >= 0) break;
  }
  if (index < 0) return { legal: text, clinical: text, split: false };
  // 本文の回にも関係法規欄の自由記載を送る(表記・文の書き方の点に、関係法規欄の伏せ字・文の長さなどが含まれるため)。
  // 表紙も送る(表記・用語・誤字・個人を特定しうる情報の点は本文の回だけにあり、表紙の自由に書く欄も
  // 見るため)。表紙は法規の回へ送る文と同じマスク済みの文で、送る中身の種類は増えない。
  // 医師が書いた欄だけを抜き出して1つずつ伏せると、見出しで決める伏せ方(患者イニシャルなど)が効かないので、表紙ごと送る
  return { legal: text, clinical: text, split: true };
}

// テンプレート共通の固定文(全レポートで同一・医師の記載ではない)を除去する。
// 版管理されたテンプレート由来なのでアンカーで範囲指定し、見つからなければ何もしない(安全)。
// - 表紙下部: ＜記載上で特に注意を要する事項＞〜＜記載上の注釈＞(※1-7) の指示・注釈一式
//   (末尾の【関係法規に定める手続への対応】見出しは構造保持のため残す)
// - 関係法規の冒頭説明3段落(「精神保健及び…法律(昭和25年法律第123号…」〜「…読み替えるものとする。」)
const BOILERPLATE_RANGES = [
  { from: '＜記載上で特に注意を要する事項＞', toBefore: '【関係法規に定める手続への対応】' },
  { from: '精神保健及び精神障害者福祉に関する法律（昭和25年法律第123号', toAfter: '読み替えるものとする。' },
];

// stripTemplateBoilerplate が除く範囲を、渡した文の位置で返す(送信内容の確認で、送らない文を出さないため。
// lib/ai/aipreview.js)。送る文と同じく伏せ字を当てたあとの文に使う(伏せ字で目印が崩れて除かれなかった文は、送るので出す)。
// stripTemplateBoilerplate は前の範囲を除いた文で次の目印を探すので、ここでは除いた範囲の中の目印を数えない
function boilerplateRanges(text) {
  const source = String(text || '');
  const ranges = [];
  const find = (marker, from) => {
    for (let at = source.indexOf(marker, from); at >= 0; at = source.indexOf(marker, at + 1)) {
      if (!ranges.some((range) => at < range.end && at + marker.length > range.start)) return at;
    }
    return -1;
  };
  for (const range of BOILERPLATE_RANGES) {
    const start = find(range.from, 0);
    if (start < 0) continue;
    const anchor = range.toBefore || /** @type {string} */ (range.toAfter);
    const marker = find(anchor, start);
    if (marker < 0) continue;
    ranges.push({ start, end: range.toBefore ? marker : marker + anchor.length });
  }
  return ranges;
}

function stripTemplateBoilerplate(text) {
  let out = String(text || '');
  for (const range of BOILERPLATE_RANGES) {
    const start = out.indexOf(range.from);
    if (start < 0) continue;
    let end;
    if (range.toBefore) {
      const marker = out.indexOf(range.toBefore, start);
      if (marker < 0) continue;
      end = marker;
    } else {
      const toAfter = /** @type {string} */ (range.toAfter);
      const marker = out.indexOf(toAfter, start);
      if (marker < 0) continue;
      end = marker + toAfter.length;
    }
    out = `${out.slice(0, start)}${out.slice(end)}`;
  }
  // 除去で生じた空行の連続を圧縮
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

// 関係法規欄の空行をそろえる。様式の表の空の段落・空のセルがそのまま空行になり、設問ごとに空行の数がばらばらで、
// 送信内容の確認でも AI にとっても設問のまとまりが読み取りにくいため。欄の中の空白だけの行を除き、入院形態の見出し(＜措置入院＞など)と
// 設問(「１．」「４－１．」「12－１.」など)の前にだけ1行空ける。文字は変えず、空行だけを変える(引用の照合は空白を無視する)。
// 範囲は【関係法規に定める手続への対応】から本文の始まりの目印の前まで。どちらかが見つからなければ何もしない
const LEGAL_SECTION_START = '【関係法規に定める手続への対応】';
const LEGAL_BREAK_BEFORE = /^[\s　]*(?:＜[^＞\n]+＞|[0-9０-９]{1,2}(?:[－\-−][0-9０-９]{1,2})?[\s　]*[．.])/u;

function tidyLegalSection(text) {
  const out = String(text || '');
  const start = out.indexOf(LEGAL_SECTION_START);
  if (start < 0) return out;
  // 本文の始まりは、どの目印かを問わず文書でいちばん前に出る目印。関係法規欄より前にあれば並びが様式と違うので何もしない
  const positions = BODY_START_MARKERS.map((marker) => out.indexOf(marker)).filter((at) => at >= 0);
  if (!positions.length) return out;
  const end = Math.min(...positions);
  if (end < start) return out;
  const lines = out.slice(start, end).split('\n').filter((line) => line.trim() !== '');
  const tidied = lines.map((line, index) => (index > 0 && LEGAL_BREAK_BEFORE.test(line) ? `\n${line}` : line)).join('\n');
  return `${out.slice(0, start)}${tidied}\n\n${out.slice(end)}`;
}

// 追加ルール(rubrics/04_施設ルール_追記.md)を読む。旧形式のファイルも parseLocalRules が文だけを引き継ぐ。
// 読み取り失敗を「追記なし」とみなすと、画面とAIの確認範囲が食い違うため送信を止める。
function loadLocalRules(dir) {
  return parseLocalRules(readLocalRulesText(dir));
}

// 読み取れなかった欄の id(⑥の一部の行を読めないときも cover.admissions。重なりは除く)
function collectUnparseableIds(report) {
  return [...new Set(unparseableFields(report).map((entry) => entry.id))];
}

function describeCase(report) {
  const cover = report.cover || {};
  const caseNumber = cover.case_number?.value ?? null;
  const icd = cover.icd_code?.value || null;
  // ⑥の形態は、条件を決める側(coverFacts の admissionTypes)と同じく日付を書きかけの行の形態も入れる
  const facts = coverFacts(report);
  return {
    caseNumber,
    icd,
    diagnosis: cover.final_diagnosis?.value || null,
    primaryAdmission: cover.primary_admission_type?.value || null,
    admissionTypes: [...new Set(facts.admissionTypes)],
    admissionsPartial: cover.admissions?.complete === false,
    restraints: cover.restraints?.selected || [],
    restraintNote: describeRestraints(cover.restraints),
    outpatientNote: `⑧-1 ${facts.outpatientState.care}・⑧-2 ${facts.outpatientState.supervisor}`,
    ruleContext: deriveRuleContext(report),
  };
}

// ⑩の選び方。「無」は表紙の申告として書き、実施していないと決めつけない(本文との食い違いを見る点は残す)
function describeRestraints(field) {
  const selected = field?.selected || [];
  if (selected.length) return selected.join('、');
  if (field?.confidence === 'ok' && field.has_restraint) return '有(種類の選択なし)';
  if (field?.confidence === 'ok' && field.no_restraint) return '無(表紙で、行動制限は行っていないと選んでいる)';
  return '選択情報なし(⑩を読めない・空欄。実施なしとは限らない)';
}

// 最初の入院の時期と、2024年4月1日以後も入院していたか(D17)。入院日と担当期間という入力の意味を混ぜない:
// - 最初の入院の時期は、⑥を全行読めたとき(coverFacts の rows)の最初の入院日だけで決める。⑥が一部だけ読める・⑥が読めず
//   ⑦-1 だけ読めるときは「判定できない」(⑦-1 は担当の始まりで入院日ではない。以前は ⑦-1 の担当開始日で代えていた)。
//  ⑥と⑦-1 が食い違っても⑥で決める
// - 入院の終わりは⑥の退院日。退院日が1つもない(すべて継続中)ときは、⑦-1 の担当の終わりまでは入院していた
//   (⑦-1 は⑥の入院期間のうち)。継続中の回があるのに 2024年4月1日以後の日付がどこにもなければ、「なし」と確定せず「判定不能」
// 表紙の欄の外に数や日付の記入があれば、⑥を全行読めないときと同じに扱う(点を外す条件と同じ事実。医師が表紙の表に足した行の入院のほうが早いかもしれない)
function deriveRuleContext(report) {
  const { rows } = conditionCoverFacts(report);
  const starts = (rows || []).map((row) => row.start).filter(isIsoDate).sort();
  const ends = (rows || []).map((row) => row.end).filter(isIsoDate).sort();
  const ongoing = (rows || []).some((row) => !isIsoDate(row.end));
  const careEnd = report.cover?.inpatient_care_period?.parsed?.end;
  if (starts.length && !ends.length && isIsoDate(careEnd)) ends.push(careEnd);
  const admissionStart = starts[0] || null;
  const inpatientEnd = ends.at(-1) || null;
  if (!admissionStart) return {
    key: 'unknown',
    label: UNKNOWN_PERIOD_LABEL,
    admission_on_or_after_2023_04_01: false,
    admission_on_or_after_2024_04_01: false,
    inpatient_on_or_after_2024_04_01: null,
    inpatient_on_or_after_2024_04_01_label: '判定不能',
  };

  const after2023 = admissionStart >= '2023-04-01';
  const after2024 = admissionStart >= '2024-04-01';
  const endAfter2024 = inpatientEnd ? inpatientEnd >= '2024-04-01' : null;
  const inpatientAfter2024 = after2024 ? true : (endAfter2024 === false && ongoing ? null : endAfter2024);
  return {
    key: after2024 ? 'post_2024_04' : (after2023 ? 'from_2023_04_to_2024_03' : 'pre_2023_04'),
    // 区分の時期の言葉は、点の文と同じく「以後・以前」で書く
    label: after2024
      ? '2024年4月1日以後'
      : (after2023 ? '2023年4月1日以後(2024年3月31日以前)' : '2023年3月31日以前'),
    admission_on_or_after_2023_04_01: after2023,
    admission_on_or_after_2024_04_01: after2024,
    inpatient_on_or_after_2024_04_01: inpatientAfter2024,
    inpatient_on_or_after_2024_04_01_label: inpatientAfter2024 === null ? '判定不能' : (inpatientAfter2024 ? 'あり' : 'なし'),
  };
}

// 箇所の名前(section_id)の一覧。表紙・関係法規欄の節・本文の節と全体
function describeSections(report) {
  const legal = (report.legal || []).filter((section) => section?.present && section.id).map((section) => `${section.id}(${String(section.heading || '').trim()})`);
  const body = Object.entries(report.body?.sections || {}).filter(([, section]) => section?.heading).map(([id, section]) => `body.${id}(${String(section.heading).trim()})`);
  return ['cover(表紙)', ...legal, ...body, 'document(全体)'].join('、');
}

// 18歳未満の症例(児童・思春期症例)に当たるか。アプリが生年月日と表紙の期間(⑥・⑦-1・⑧-1)の始まりで決め、
// 年齢・生年月日そのものは送らない。当たるときは、18歳に達した患者の症例(057-1)かも添える。
// 点を外す条件と同じ事実で決める(表紙の欄の外に数や日付の記入があれば、⑥の全行を読めないときと同じ)
function ageRangeNote(report) {
  const { childCase, reached18AtStart } = conditionCoverFacts(report);
  if (childCase == null) return '表紙から決められない';
  if (!childCase) return '当たらない(表紙の期間の始まりに、18歳に達する日以後の最初の3月31日を過ぎている)';
  const reached = reached18AtStart == null ? '決められない' : (reached18AtStart ? 'はい' : 'いいえ');
  return `当たる(表紙の期間の始まりが、18歳に達する日以後の最初の3月31日まで。その始まりに18歳に達していたか: ${reached})`;
}

// 空の様式のまま残っていた注書きの行(送る文から除いたもの)。区分の説明に、除いた行の数を見出しごとに示す(注書きの消し忘れは記載チェックだけが指摘する)
// 生育・生活歴を送らない設定のとき、生活歴の中身を見る点(生成物の印 生活歴の注。台帳の ledger/tools/定義/まとまり.js が決める)に付ける注
const LIFE_HISTORY_NOTE = '【生育・生活歴】の節は利用者の設定で送っていない(元のレポートでは、この節に生育・生活歴が書かれている)。家族歴・既往歴など送った節は今までどおり確かめる';
function addLifeHistoryNote(plans, planData) {
  const marked = new Set((planData?.判定項目 || []).filter((item) => item.生活歴の注 === true).map((item) => item.id));
  for (const plan of plans) {
    for (const group of plan.groups) {
      for (const point of group.points) if (point.items.some((id) => marked.has(id))) point.notes.push(LIFE_HISTORY_NOTE);
    }
  }
}

// 実名らしき候補を残すか。送らない範囲の外(元の文)にも同じ表現があるか、元の文に見つからなければ残す
function keepsCandidate(documentText, omitted, candidateText) {
  const target = String(candidateText).normalize('NFKC');
  const normalize = (text) => text.normalize('NFKC');
  const outside = omitted.reduceRight((text, item) => `${text.slice(0, item.start)}\n${text.slice(item.end)}`, documentText);
  if (normalize(outside).includes(target)) return true;
  const inside = omitted.map((item) => documentText.slice(item.start, item.end)).join('\n');
  return !normalize(inside).includes(target);
}

function describeRemainingNotes(remaining) {
  // 除くのは「注：」の書き出しの行から続く注書きだけ(lib/mask/templatenotes.js)。書き出しの行を消して続きだけを残した注書きや、
  // 空の様式との対応が確かでない段落は除かないので、対象レポートにそのまま見える
  // 注書きの消し忘れは記載チェック(CL-TEMPLATE-NOTE-REMAINS)だけが指摘する。AI も指摘すると文が違ってまとまらず、同じ指摘が2つ並ぶ
  const rest = '書き出しの行のない注書きの続きや、空の様式との対応が確かでない行は、除かずに対象レポートに残してある。注書きの消し忘れは記載チェックが見るので、指摘しない';
  if (!remaining.length) return `なし(「注：」の書き出しの行から空の様式のまま残っている注書きは見つからなかった。${rest})`;
  const parts = remaining.map((item) => `${item.heading} ${item.lines}行(「注：」の書き出しの行から)`);
  return `${parts.join('、')}。対象レポートでは「${NOTE_MARKER}」に置き換えた。${rest}`;
}

// 固定の指示文(prompts/*.md。開発者だけが直す。lib/ai/prompt.js から出した)。
// 差し込む値は {{名前}}。名前の過不足は固定の文のファイルだけで確かめ、足りない・余るときは組み立てずに止める。
// 差し込んだあとの値(レポート・施設の追記など)の中の {{ }} は調べず、差し込みは1回だけ行う(値の中をもう一度置き換えない)
const PROMPTS_DIR = path.join(__dirname, '..', '..', 'prompts');
const PROMPT_FILES = Object.freeze({
  common: '共通.md',
  legalScope: '回_法規.md',
  clinicalScope: '回_本文.md',
  yearRelative: '年_相対.md', // 年を X年 の相対年にしたとき(症例の区分の {{年の書き方}})
  yearHidden: '年_伏せ字.md', // 基準の年がなく、年を〔年1〕… に伏せたとき
  dateXyz: '日付_年月日の差.md', // 日付を基準日からの年・月・日の差(XYZ 式)にしたとき(年の書き方の後ろに足す)
  dateHidden: '日付_伏せ字.md', // 基準日がなく、日付を〔日付〕に伏せたとき
  kinship: '続柄_区分.md', // 続柄を関係の区分の記号にしたとき(年・日付の書き方の後ろに足す)
  lifeHistoryOmitted: '生活歴_送らない.md', // 生育・生活歴を送らない設定のとき(対象レポートの後ろに足す)
  caseSection: '症例の区分.md',
  rubricSection: '確かめる点.md',
  reportSection: '対象レポート.md',
  outputSection: '出力形式.md',
});
const PLACEHOLDER = /\{\{([^{}\r\n]+)\}\}/g;

function templateError(detail) {
  return Object.assign(new Error('PROMPT_TEMPLATE_INVALID'), {
    status: 500,
    code: 'PROMPT_TEMPLATE_INVALID',
    publicMessage: `AI添削の指示文のファイル（prompts/）を読み込めませんでした。${APP_NAME}をインストールし直してください。`,
    detail,
  });
}

// 固定の文を読む。ファイルの最後の改行1つは文に含めない(git の改行の変換に左右されないよう LF にそろえる)。
// 空・空白だけのファイルは壊れたものとして止める(名前を持たない回ごとの文は、空でも名前の検査を通ってしまうため)
function loadPromptTemplates(dir = PROMPTS_DIR) {
  const templates = {};
  for (const [key, name] of Object.entries(PROMPT_FILES)) {
    let text;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch (error) { throw templateError(`${name}: ${error.code || error.message}`); }
    templates[key] = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (!templates[key].trim()) throw templateError(`${name}: 空のファイル`);
  }
  return templates;
}

// 固定の文に値を差し込む。名前の過不足があれば止める
function render(template, values, name = '') {
  const used = new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]));
  const missing = [...used].filter((key) => !Object.hasOwn(values, key));
  const extra = Object.keys(values).filter((key) => !used.has(key));
  if (missing.length || extra.length) throw templateError(`${name}: 値のない名前 ${missing.join('・') || 'なし'} / 使わない値 ${extra.join('・') || 'なし'}`);
  return template.replace(PLACEHOLDER, (_whole, key) => String(values[key]));
}

// 区分に差し込む診断名(医師が書いた欄)は、指示の側に入るので長さを区切ってかぎかっこで囲む
const DIAGNOSIS_MAX = 60;
// 区切る位置が伏せ字(〔…〕)の途中なら、その伏せ字の前で切る(伏せ字を壊さない)。
// 医師が書いた欄から対象レポートの印を作れないよう、印の置き換えも通す
function quoteDiagnosis(diagnosis) {
  if (diagnosis == null) return '不明';
  const text = neutralizeMarkers(String(diagnosis).replace(/[\r\n]+/g, ' ').replace(/[「」]/g, (ch) => (ch === '「' ? '『' : '』')).trim());
  const chars = [...text];
  if (chars.length <= DIAGNOSIS_MAX) return `「${text}」`;
  let head = chars.slice(0, DIAGNOSIS_MAX);
  const open = head.lastIndexOf('〔');
  if (open >= 0 && head.lastIndexOf('〕') < open) head = head.slice(0, open);
  return `「${head.join('').trimEnd()}…(以下略)」`;
}

// 対象レポートの始まりと終わりの印(prompts/対象レポート.md)。レポートの中に同じ形の印があっても境と取り違えないよう、
// 送る文の中の「=」の5つ以上の並びを全角に置き換える。引用の照合は回の reportText(置き換え前)で行う
function neutralizeMarkers(text) {
  return String(text).replace(/={5,}/g, (run) => '＝'.repeat(run.length));
}

function assemble({ templates, rubric, reportText, meta, pass, splitApplied, periods = null, sectionGuide, ageNote, yearNote = templates.yearRelative, noteNote = describeRemainingNotes([]), lifeHistoryNote = null }) {
  const reportLabel = !splitApplied ? '全文' : (pass.id === 'legal' ? '表紙+関係法規+本文全体' : '表紙+関係法規+本文');
  const sections = [
    render(templates.common, {
      回の名前: pass.label,
      この回で見るもの: render(pass.id === 'legal' ? templates.legalScope : templates.clinicalScope, {}, pass.id),
    }, PROMPT_FILES.common),
    render(templates.caseSection, {
      症例番号: meta.caseNumber ?? '不明',
      ICD: meta.icd ?? '不明',
      診断: meta.diagnosisText ?? quoteDiagnosis(meta.diagnosis),
      主な入院形態: meta.primaryAdmission ?? '不明',
      入院形態: `${meta.admissionTypes.join('、') || '不明'}${meta.admissionsPartial ? '(⑥に日付を読み切れない行がある)' : ''}`,
      行動制限: meta.restraintNote,
      通院の期間: meta.outpatientNote,
      '18歳未満の症例': ageNote,
      最初の入院の時期: meta.ruleContext.label,
      入院形態の回: renderPeriods(periods),
      入院継続: meta.ruleContext.inpatient_on_or_after_2024_04_01_label,
      年の書き方: yearNote,
      注書きの残り: noteNote,
    }, PROMPT_FILES.caseSection),
    render(templates.rubricSection, { 確かめる点: rubric }, PROMPT_FILES.rubricSection),
    render(templates.reportSection, { 対象の範囲: reportLabel, 対象レポート: neutralizeMarkers(reportText) }, PROMPT_FILES.reportSection),
    // 送らない節の知らせは、送るときは足さない(送るときの指示文を変えない)
    ...(lifeHistoryNote ? [lifeHistoryNote] : []),
    render(templates.outputSection, { 箇所の名前: sectionGuide }, PROMPT_FILES.outputSection),
  ];
  return sections.join('\n\n');
}

module.exports = { BOILERPLATE_RANGES, LEGAL_SECTION_START, PROMPT_FILES, PROMPTS_DIR, ageRangeNote, buildAiPrompt, deriveRuleContext, loadPromptTemplates, render, tidyLegalSection };
