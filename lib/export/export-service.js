'use strict';

// 添削済み docx の保存の手順。
// 保存の関所(exportGate)から保存できる AI の結果を受け取り、記載チェックをやり直し、指摘を統合し、スキップした指摘を外して、
// Word のコメントを付ける。Word を作る前後で結果の版を照らし、途中で添削がやり直されたら保存しない。
// HTTP の読み書き(本文の JSON の読み取り・docx の取り出しと大きさの確かめ・応答の送信)は app/server.js に残す。

const { annotateDocx: defaultAnnotateDocx } = require('./comments');
const { mergeFindings } = require('../shared/finding-merge');
const { localSkipKey, parseSkippedKeys, splitSkipped } = require('../findings/findingskip');
const { withRuleLabel } = require('../findings/rulelabels');

// params: input(docx)・reviewId・digitRule・skippedKeys(画面から届いたスキップの鍵)・originalName
// deps: exportGate・analyze(記載チェック)、差し替え用の annotateDocx
// 戻り値は annotateDocx の結果に skippedCount を足したもの
async function exportReviewedDocx(params, deps) {
  const { input, reviewId } = params;
  const { exportGate, analyze } = deps;
  const reviewed = exportGate.getResults(reviewId, input);
  // 呼び出し元のfindingsは使わない。AI指摘の削除・改変や、ローカル指摘を装った上書きを防ぐ。
  const digitRule = params.digitRule === 'mixed' ? 'mixed' : 'hankaku';
  const { issues } = await analyze(input, { digitRule });
  const localFindings = issues.map((issue) => withRuleLabel({ ...issue, source: 'local', skip_key: localSkipKey(issue) }));
  exportGate.assertCurrent(reviewId, input, reviewed.revision);
  // 利用者がスキップした指摘は Word に入れない。画面と同じく統合したあとで外す。
  // 届くのは鍵だけなので、サーバーが組み直した指摘のうち鍵の一致するものだけが外れる
  const { kept, skipped } = splitSkipped(mergeFindings([...localFindings, ...reviewed.findings]), parseSkippedKeys(params.skippedKeys));
  const result = await (deps.annotateDocx || defaultAnnotateDocx)(input, kept, { originalName: params.originalName });
  exportGate.assertCurrent(reviewId, input, reviewed.revision);
  return { ...result, skippedCount: skipped.length };
}

module.exports = { exportReviewedDocx };
