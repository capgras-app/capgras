'use strict';

// AI 添削の手順。
// 保存の関所(exportGate)で添削を始め、指示文を組み立て、送ってよいかを確かめ、回を選び、AI を走らせ、応答を組み立てて、
// 保存できる結果を関所へ登録する。HTTP の読み書き(認証・本文の読み取り・切断から中断への変換・応答の送信)は app/server.js に残す。
// request/response は受け取らず、応答は respond(status, body) で返す。関所への登録は今までどおり応答を返したあとに行う。
// 個々の処理は既存のファイル: 指示文 lib/ai/prompt.js、回の実行と検証 lib/ai/aireview.js、応答の形 lib/ai/aireview-response.js。

const { buildAiPrompt: defaultBuildAiPrompt } = require('./prompt');
const { runAiReview: defaultRunAiReview, aiProvider } = require('./ai');
const { runAiReviewPasses } = require('./aireview');
const { buildAiReviewResult } = require('./aireview-response');

// params: input(docx)・reviewId(null なら新しく作る)・pass(1つの回だけ走らせるときの id)・provider・skipCoverBlankCheck・allowUnsafe・
//   useRecommended(false なら推奨基準を送らない。追加ルールは送る)、sendLifeHistory(false なら生育・生活歴の節を送らない)、
//   ageConfirmed(年齢を決められない症例を、利用者が13歳以上だったと確かめた)
// deps: exportGate・signal(切断・アプリの終了で中断)・respond・localRulesDir・timeoutMs、差し替え用の buildAiPrompt・runAiReview、
//   providerOptions(起動側の方式ごとの設定。どれを渡すかは方式が決める。lib/ai/providers/index.js)

async function reviewDocx(params, deps) {
  const { input, pass = null, skipCoverBlankCheck = false, allowUnsafe = false, useRecommended = true, sendLifeHistory = true } = params;
  const { exportGate, signal, respond } = deps;
  // 単一リクエストのAPI利用でも、成功応答のIDを使って保存できる。
  const reviewId = params.reviewId ?? exportGate.create(input);
  const finishReview = exportGate.begin(reviewId, input, pass);
  let completedPasses = [];
  try {
    const aiMethod = aiProvider(params.provider || 'codex');
    const provider = aiMethod.id;
    const built = await (deps.buildAiPrompt || defaultBuildAiPrompt)(input, { skipCoverBlankCheck, localRulesDir: deps.localRulesDir, useRecommended, sendLifeHistory });
    // 方式ごとの利用の条件(SIWC の13歳未満の止めなど)を、送る前に掛ける。送れない理由は方式が決める(画面は app-ai.js の aiErrorInfo)
    // 年齢を決められない症例は、送る内容の確認で利用者が13歳以上だったと確かめたとき(ageConfirmed)だけ送る
    const refusal = aiMethod.checkReport(built.mask?.report || {}, { ageConfirmed: params.ageConfirmed === true });
    if (refusal) {
      return respond(200, { status: 'ai_error', provider, passes: [], retryAt: null, detail: null, code: refusal.code, error: refusal.error, ...(refusal.reason ? { reason: refusal.reason } : {}) });
    }
    // 解析不能項目があってもAI添削は止めない。解析の取りこぼしは
    // アプリ側の未対応が原因のこともあり、それでAI添削を使えなくするのは不利益が大きい。
    // 精度低下の注意は画面側で表示する。
    // マスキングで未解決の実名候補が残る場合は、privacy 上の理由から従来どおり送信を止める(R5)
    if (!built.safe && !allowUnsafe) {
      return respond(200, { status: 'needs_confirmation', unresolved: built.unresolved, meta: built.meta });
    }
    // 2パス実行(D14): 法規・整合性 → 本文・医学的内容。?pass=<id> で単一パスのみ実行(失敗パスの再実行用)。
    // 回ごとの確かめる点(plan)がない指示文は検証できないので送らない(rule_id と basis で検証していた古い経路は
    // 消した)
    const allPasses = Array.isArray(built.passes) ? built.passes : [];
    if (!allPasses.length || allPasses.some((item) => !item.plan)) {
      throw Object.assign(new Error('AI_PROMPT_INVALID'), {
        status: 500,
        publicMessage: 'AI添削の指示文を組み立てられませんでした。作成者に連絡してください。',
      });
    }
    const passesToRun = pass ? allPasses.filter((item) => item.id === pass) : allPasses;
    if (!passesToRun.length) return respond(400, { error: '指定された添削の回がありません。', code: 'PASS_INVALID' });
    // 回を走らせ、検証してまとめるところまでは lib/ai/aireview.js(結果は伏せ字のまま)
    const reviewed = await runAiReviewPasses({
      built,
      passes: passesToRun,
      run: deps.runAiReview || defaultRunAiReview,
      // reportChecked: 上の checkReport を通したしるし(外の会社へ送る方式は、これがないと送らない)
      runOptions: { ...aiMethod.runOptions(deps.providerOptions), timeoutMs: deps.timeoutMs, provider, signal, reportChecked: true },
    });
    // 受け取る相手がいないので、結果の検証・統合はしない
    if (reviewed.aborted) return undefined;
    if (!reviewed.succeeded.length) {
      const first = reviewed.failed[0].error;
      // detail は CLI の stderr/stdout(500字まで)。これが無いと利用者も開発者も原因を追えないため返す。
      // 対象レポートは stdin 渡しでありエコーされないので、本文が混ざることはない(D9)。
      return respond(200, { status: 'ai_error', code: first.code || 'AI_FAILED', error: first.message, detail: first.detail || null, retryAt: first.retryAt || null, provider, passes: reviewed.passes });
    }
    // 伏せ字を戻し・名前とスキップの鍵を付け・統合して応答の形にするのは lib/ai/aireview-response.js
    const result = buildAiReviewResult({ reviewed, built, input, passesToRun, reviewId, provider });
    if (signal.aborted) return undefined;
    respond(200, result.body);
    completedPasses = result.completedPasses;
    return undefined;
  } finally {
    // 中断された結果は保存できる結果にしない
    finishReview(signal.aborted ? [] : completedPasses);
  }
}

module.exports = { reviewDocx };
