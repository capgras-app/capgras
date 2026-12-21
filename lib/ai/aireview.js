'use strict';

// AI 添削の流れ: 回(法規・整合性 / 本文・医学的内容)を
// 並列に走らせ、失敗した回を分け、成功した回の出力を確かめる点(plan)で検証し、判断できない一覧の重なりを除く。
// 結果は伏せ字のまま返す。伏せ字を戻す・画面の名前を付ける・スキップの鍵・統合(mergeFindings)・結果の版・応答の形は
// lib/ai/aireview-response.js、保存の関所への登録は app/server.js が受け持つ。

const { applyMaskOperations } = require('../mask/operations');
const { LIFE_HISTORY_OMITTED } = require('../mask/lifehistory');
const { groupLabel, notAssessableKey, validateAiReview } = require('./aivalidate');

// Node のファイル・プロセスの失敗(syscall・errno がある)と、プログラムの誤り(TypeError など)の文には
// PC の中のパスや本文が入りうるので、画面へ返す前に決まった文に置き換える。AI の失敗として作った例外はそのまま
function publicPassError(error) {
  const internal = error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || (error && (error.syscall !== undefined || typeof error.errno === 'number'));
  if (!internal) return error;
  return Object.assign(new Error('AI添削の途中で問題が発生したため、中止しました。もう一度実行してください。'), { code: 'AI_FAILED' });
}

// 回ごとに AI を呼ぶ。回は独立した CLI のプロセスなので並列に走らせる(待ち時間は遅い方だけ)。失敗は回ごとに持つ
async function runPasses(passes, run, runOptions = {}) {
  return Promise.all(passes.map(async (pass) => {
    try {
      return { pass, ai: await run(pass.prompt, runOptions) };
    } catch (error) {
      return { pass, error: publicPassError(error) };
    }
  }));
}

// 画面へ返す回ごとの結果(失敗のコード・CLI の出力の詳細、成功した回の AI の指摘の数)
function summarizePasses(passResults) {
  return passResults.map(({ pass, ai, error }) => (error
    ? { id: pass.id, label: pass.label, status: 'error', code: error.code || 'AI_FAILED', error: error.message, detail: error.detail || null, retryAt: error.retryAt || null }
    : { id: pass.id, label: pass.label, status: 'ok', findingCount: Array.isArray(ai.findings) ? ai.findings.length : 0 }));
}

// 1つの回の AI の出力を、その回の確かめる点・送った全文・箇所の文で検証する
function reviewPass(pass, ai, sectionContext) {
  return validateAiReview(ai, {
    plan: pass.plan,
    passId: pass.id,
    reportText: pass.reportText,
    unnumberedReportText: pass.unnumberedReportText,
    validSectionIds: sectionContext?.ids,
    sectionTexts: sectionContext?.texts,
    sectionCountTexts: sectionContext?.countTexts,
    sectionAliases: sectionContext?.aliases,
  });
}

// 成功した回の結果を検証してまとめる(伏せ字のまま)。
// - findings: 回ごとの指摘(統合する前。pass_id 付き)
// - groupStates・unfinished・unknownGroups: まとまりの判定、点検が終わっていないまとまり、送っていない番号・決まりにない判定
// - notAssessable: 判断できないまとまりと点検が終わっていないまとまりの一覧(判定項目と根拠で重なりを除く)。
//   利用者が原本で確かめる一覧に出す(AI へ送り直す仕組みは作らない)。
//   unfinished: true のものの理由はアプリが書いた文、それ以外の理由は AI の文(伏せ字のまま)
function collectReviews(succeeded, sectionContext) {
  const findings = [];
  const groupStates = [];
  const unfinished = [];
  const unknownGroups = [];
  const notAssessable = [];
  const notAssessableSeen = new Set();
  for (const { pass, ai } of succeeded) {
    const reviewed = reviewPass(pass, ai, sectionContext);
    groupStates.push(...reviewed.groupStates);
    unfinished.push(...reviewed.unfinished);
    unknownGroups.push(...reviewed.unknownGroups.map((entry) => ({ pass_id: pass.id, entry })));
    for (const item of [
      ...reviewed.notAssessable,
      ...reviewed.unfinished.map((entry) => ({
        rule_id: entry.items.join('、'), rule_label: groupLabel(entry.name), basis: '', reason: `${entry.reason}、この基準の添削が完了していません。`, group: entry.group, pass_id: entry.pass_id, unfinished: true,
      })),
    ]) {
      const key = notAssessableKey(item);
      if (notAssessableSeen.has(key)) continue;
      notAssessableSeen.add(key);
      notAssessable.push(item);
    }
    for (const finding of reviewed.findings) findings.push({ ...finding, pass_id: pass.id });
  }
  return { findings, groupStates, unfinished, unknownGroups, notAssessable };
}

// AI 添削の流れの入口。built は lib/ai/prompt.js の buildAiPrompt の結果、passes はそのうち走らせる回(失敗した回だけの
// やり直しなら1つ)、run は AI を呼ぶ関数(lib/ai/ai.js の runAiReview と同じ形)、runOptions はそれに渡すもの(中断の信号 signal を含む)。
// 戻り値: aborted(AI を呼んでいる間に中断された。検証・統合はしない)、passResults・passes(回ごとの結果と画面への要約)、
// failed・succeeded、sectionContext(引用の照合とスキップの鍵に使う箇所の文。伏せ字のまま)、collectReviews の結果、aiMeta
/** @param {{built: any, passes: any[], run: Function, runOptions?: {signal?: AbortSignal, [key: string]: any}}} args */
async function runAiReviewPasses({ built, passes, run, runOptions = {} }) {
  const passResults = await runPasses(passes, run, runOptions);
  if (runOptions.signal?.aborted) return { aborted: true };
  const failed = passResults.filter((result) => result.error);
  const succeeded = passResults.filter((result) => result.ai);
  const summary = { passResults, passes: summarizePasses(passResults), failed, succeeded };
  if (!succeeded.length) return summary;
  const sectionContext = aiSectionContext(built);
  return {
    ...summary,
    sectionContext,
    ...collectReviews(succeeded, sectionContext),
    aiMeta: combineAiMeta(succeeded.map((result) => result.ai.meta)),
  };
}

// 複数パスの AI メタ情報をまとめる。費用は合算し、所要時間はパスを並列に実行するため長い方を採る。
// モデル名は先頭パスの値を代表として model に入れ、パスごとに違う場合に備えて models に全種類を並べる。
function combineAiMeta(metas) {
  if (!metas.length) return {};
  if (metas.length === 1) return metas[0] || {};
  const costs = metas.map((meta) => meta?.costUsd).filter((value) => value != null);
  const durations = metas.map((meta) => meta?.durationMs).filter((value) => value != null);
  return {
    provider: metas[0]?.provider || null,
    model: metas[0]?.model || null,
    models: [...new Set(metas.map((meta) => meta?.model).filter(Boolean))],
    // 指定モデルを使えず CLI の既定モデルでやり直したパスがあれば、その指定モデル名
    fallbacks: [...new Set(metas.map((meta) => meta?.fallbackFrom).filter(Boolean))],
    costUsd: costs.length ? costs.reduce((sum, value) => sum + value, 0) : null,
    durationMs: durations.length ? Math.max(...durations) : null,
  };
}

// AI の指摘の箇所(section_id)の一覧と、箇所ごとの文(伏せ字のまま)。引用の照合とスキップの鍵に使う
function aiSectionContext(built) {
  const report = built?.mask?.report;
  if (!report) return null;
  const maskText = (value) => built.mask.mask(String(value ?? ''));
  const ids = new Set(['document', 'cover', 'body', 'body.character_count', 'body.patient_age']);
  const texts = {};
  const coverTexts = [];
  for (const [id, field] of Object.entries(report.cover || {})) {
    const sectionId = `cover.${id}`;
    const text = maskText(field?.raw ?? field?.value);
    ids.add(sectionId);
    texts[sectionId] = text;
    if (text) coverTexts.push(text);
  }
  texts.cover = coverTexts.join('\n');
  // 短い引用が1か所に決まるかを数えるための表紙全体の文。同じセル・段落から取った欄(診断名の欄と、そこから取った ICD コード
  // など)は、いちばん長い文だけを入れる(texts.cover は指摘を飛ばす鍵にも使うので変えない)
  const coverByUnit = new Map();
  for (const field of Object.values(report.cover || {})) {
    const text = maskText(field?.raw ?? field?.value);
    if (!text) continue;
    const key = field?.internal_id || `text:${text}`;
    if (!coverByUnit.has(key) || coverByUnit.get(key).length < text.length) coverByUnit.set(key, text);
  }
  const countTexts = { cover: [...coverByUnit.values()].join('\n') };
  // AI が箇所を日本語の見出しで書いたとき(legal_医療保護入院 など)の読み替え
  const aliases = {};
  const aliasKey = (value) => String(value || '').normalize('NFKC').replace(/[\s<>＜＞【】()（）]/g, '');
  // 関係法規欄の節の文は、AI へ送った全文と同じ伏せ方にする(様式の固定文の年は残し、医師が書いた年だけ相対にする)。
  // 節の表のセルの範囲を文書の文から切り出し、文書全体の置き換えのうちその範囲に入るものだけを当てる。
  // mask.mask で伏せると固定文の年まで相対になり、節の中の引用が「箇所の外」と記録されるため。
  // 文書の位置が分からないとき(手で作った report)は、解析が作った節の文(section.text)を mask.mask で伏せる
  const documentText = String(report.document?.text || '');
  const documentOperations = documentText && built.mask.documentMaskOperations ? built.mask.documentMaskOperations(documentText) : null;
  const cellUnits = (report.document?.offsets || []).filter((unit) => unit?.type === 'cell');
  // 表ごとに切り出してからつなぐ(節の表が2つ以上あるとき、その間にある別の表や段落を入れない)
  const tableText = (tableIndex) => {
    const units = cellUnits.filter((unit) => unit.table_index === tableIndex);
    if (!units.length) return null;
    const start = Math.min(...units.map((unit) => unit.start));
    const end = Math.max(...units.map((unit) => unit.end));
    const inside = documentOperations.filter((operation) => operation.start >= start && operation.end <= end)
      .map((operation) => ({ ...operation, start: operation.start - start, end: operation.end - start }));
    return applyMaskOperations(documentText.slice(start, end), inside);
  };
  const legalText = (section) => {
    const tables = [...new Set((section.rows || []).map((row) => row.table_index))];
    const parts = documentOperations ? tables.map(tableText) : [];
    if (!parts.length || parts.some((part) => part == null)) return maskText(section.text);
    return parts.join('\n');
  };
  for (const section of report.legal || []) {
    if (!section?.id) continue;
    ids.add(section.id);
    texts[section.id] = legalText(section);
    if (section.heading) aliases[`legal_${aliasKey(section.heading)}`] = section.id;
  }
  const bodyTexts = [];
  for (const [id, section] of Object.entries(report.body?.sections || {})) {
    const sectionId = `body.${id}`;
    // 生育・生活歴を送らなかったときは、節の文も送った置き換えの文にする(送っていない文で引用を数えない)
    const text = id === 'life_history' && built.sendLifeHistory === false ? LIFE_HISTORY_OMITTED : maskText(section?.text);
    ids.add(sectionId);
    if (section?.heading) aliases[`body.${aliasKey(section.heading)}`] = sectionId;
    texts[sectionId] = text;
    if (text) bodyTexts.push(text);
  }
  texts.body = bodyTexts.join('\n');
  texts['body.character_count'] = maskText(report.body?.declared_count?.raw ?? report.body?.declared_count?.value);
  texts['body.patient_age'] = maskText(report.body?.patient_age?.raw ?? report.body?.patient_age?.value);
  return { ids, texts, countTexts, aliases };
}

module.exports = { aiSectionContext, collectReviews, combineAiMeta, reviewPass, runAiReviewPasses, runPasses, summarizePasses };
