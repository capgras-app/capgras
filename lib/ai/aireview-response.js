'use strict';

// AI 添削の応答の組み立て。
// lib/ai/aireview.js が伏せ字のまま返した結果から、伏せ字を戻し・画面の名前を付け・スキップの鍵を付け・同じ内容の指摘を
// 統合(mergeFindings)し・結果の版を添えて、画面へ返す形にする。HTTP の読み書きは app/server.js、保存の関所(exportGate)での開始と登録は lib/ai/review-service.js。
// 伏せ字を戻した文は表示・添削済み docx の出力用(ローカルのみ)で、ログ・一時ファイルには書かない。

const crypto = require('node:crypto');
const { mergeFindings } = require('../shared/finding-merge');
const { assignAiSkipKeys } = require('../findings/findingskip');
const { withRuleLabel } = require('../findings/rulelabels');
const { withSection } = require('../docx/sections');
const { pageForQuotes, pagesForQuotes } = require('../docx/pages');
const { pageFields } = require('../findings/page-fields');

// AI の指摘にも記載チェックと同じ概算ページを付ける(画面に「p.N付近」と出す)。引用で探し、なければ欄の位置から補う。
// 引用が2つ以上のページにわたるときは、記載チェックと同じく pages にどのページも持つ(画面に「p.3、p.12付近」と出す)。
// ページは、探す範囲で1か所だけに見つかる引用のページだけにする(ありふれた語が前のページに当たって、見出しのページが前へずれないように)。
// 1か所に決まる引用がなければ、今までどおり最初に見つかった引用のページ(なければ欄の位置)の1ページにする。
// ページは画面の表示だけに使い、保存の関所へ登録する指摘(completedPasses)には入れない
function withPage(finding, report) {
  if (!report?.pages?.byId || Number.isInteger(finding.page)) return finding;
  const unique = pageFields(pagesForQuotes(report, finding.quote, finding.section_id));
  if (Number.isInteger(unique.page)) return { ...finding, ...unique };
  const page = pageForQuotes(report, finding.quote, finding.section_id);
  return Number.isInteger(page) ? { ...finding, page } : finding;
}

// 成功した回が1つ以上あるときの応答。completedPasses は保存の関所へ登録する回ごとの指摘(応答を返し終えてから登録する)
function buildAiReviewResult({ reviewed, built, input, passesToRun, reviewId, provider }) {
  const { failed, succeeded, passes: passSummary } = reviewed;
  // 表示・出力用にマスクトークンを実値へ復元(添削済み docx へ書く前提。ローカルのみ)。同じ内容の指摘は
  // 上位層を優先して統合する(mergeFindings)
  const unmask = (text) => built.mask.unmask(text);
  const groupStates = reviewed.groupStates.map((state) => ({ ...state, reason: unmask(state.reason) }));
  const { unfinished, unknownGroups, aiMeta } = reviewed;
  // 点検が終わっていないまとまりの理由はアプリが書いた文なので戻さない
  const notAssessable = reviewed.notAssessable.map((item) => (item.unfinished ? item : { ...item, reason: unmask(item.reason) }));
  const sectionTextOf = (finding) => reviewed.sectionContext?.texts?.[finding.section_id] || '';
  // 送った文書の文の位置から元の文を切り出して戻す(lib/mask/mask.js の unmaskQuote)。差し替えたマスクで使えなければ記号ごとに戻す
  const restore = (text, scope = '') => (built.mask.unmaskQuote ? built.mask.unmaskQuote(text, scope) : unmask(text));
  const findings = reviewed.findings.map((finding) => withRuleLabel({
    ...finding,
    message: unmask(finding.message),
    suggestion: unmask(finding.suggestion),
    // 引用は指摘の箇所の中で探して戻す(Word のコメントを引用の所に付けるため)
    quote: finding.quote.map((q) => restore(q, sectionTextOf(finding))),
  }));
  // スキップの鍵は、マスキング前のその箇所の文と引用で作る(マスクの番号の振り直しで鍵が変わらないように)。
  // 箇所の文は文書の位置から戻す(記号ごとに戻すと、同じ日付の戻し先がほかの節の書き方で変わり、鍵が変わるため)。
  // 同じ回で同じ判定項目・箇所の指摘が並んだときは引用も加えて見分ける(lib/findings/findingskip.js)
  const keyedFindings = assignAiSkipKeys(findings, { sectionTextOf, unmask: (text) => restore(text) });
  const body = {
    status: failed.length ? 'partial' : 'ok',
    reviewId,
    findings: mergeFindings(keyedFindings).map((finding) => withPage(withSection(finding, built.mask?.report), built.mask?.report)),
    notAssessable,
    // まとまりごとの判定と、点検が終わっていないまとまり
    groupStates,
    unfinished,
    unknownGroups,
    // 結果に結ぶ版: レポート(送る前の docx)・評価基準(台帳の指紋)・回ごとの指示文
    versions: {
      report: crypto.createHash('sha256').update(input).digest('hex').slice(0, 16),
      ledger: built.ledgerFingerprint || null,
      prompts: Object.fromEntries(passesToRun.map((pass) => [pass.id, pass.promptSha || null])),
    },
    aiMeta,
    meta: built.meta,
    provider,
    passes: passSummary,
  };
  const completedPasses = succeeded.map(({ pass }) => ({ id: pass.id, findings: keyedFindings.filter((finding) => finding.pass_id === pass.id) }));
  return { body, completedPasses };
}

module.exports = { buildAiReviewResult, withPage };
