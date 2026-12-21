'use strict';
// 画面の状態と、状態を変える窓口。
// 画面の部品(document・elements)には触れない。表示を変えるのは呼ぶ側(app-*.js)で、ここは「どの結果が今のものか」を決める。
// 窓口を通して状態を変えることで、古いファイル・古い要求の応答を今の画面へ映さない決まりを1か所で守る。
// DOM なしで確かめられる(tests/client/app_state_client.test.js)。index.html が並べた順に読む(画面のスクリプトは大域の名前を共有する)。
//
// 状態は3つに分かれ、世代番号で結び付ける(1つの大きな状態にまとめない。AI の回と保存は並んで動くため):
//   ファイル … fileState(ファイルを読み込み直すと作り直す)と fileGeneration
//   AI添削 … aiRunGeneration・aiAbortController・fileState の AI の結果。送信内容の準備は aiPreviewGeneration
//   保存   … exportInProgress と、保存を始めたときの写し(beginExport)
// 数字の表記のやり直し(digitRuleGeneration)と要件の確認(setRunGeneration)もそれぞれの世代番号を持つ。

// 読み込んだファイルごとの状態。別のファイルを読み込むたびに resetFileState で作り直す
// (以前は analyze で1つずつ戻していて、状態を足したときに戻し忘れやすかった)
function freshFileState() {
  return {
    lastFile: null,
    // 読み込み時にファイル内容をメモリへ確保して以後はこれを使う。
    // (ディスク上のファイルが後から変更されると Chrome は File 参照を無効化するため、
    //  長いAI添削の間に元ファイルをWordで開くと書き出しが失敗する問題への対策)
    lastFileBytes: null,
    // 保存はAI添削が終わってから(AIの指摘を含まないWordを保存させない)
    aiReviewedForFile: false,
    aiReviewId: null,
    // いまのAI添削の結果をWordに保存したか。保存前に別のファイルを読み込むときの確認に使う
    aiResultSaved: false,
    // 表示だけを切り替え、スキップの判断や保存対象は変えない。
    skippedHidden: { local: false, ai: false },
    localFindings: [],
    // 記載チェックで読み取れなかった項目(id と名前)。AIに送る内容の確認で名前を出すのに使う
    unparseableItems: [],
    aiFindings: [],
    lastAiData: null,
    // AI添削の回ごとの結果と進み具合(app-ai.js)
    aiPassData: {},
    aiPassProgress: {},
    // いまのAI添削で推奨基準を送ったか(評価基準の画面のスイッチ)。失敗した回のやり直しも同じ設定で送る
    aiUseRecommended: true,
    // いまのAI添削で生育・生活歴を送ったか(送信内容の確認のスイッチ)。失敗した回のやり直しも同じ設定で送る
    aiSendLifeHistory: true,
    // いまのAI添削で、伏せ字の注意を確かめたうえで送ったか。失敗した回のやり直しも同じ扱いで送る
    aiAllowUnsafe: false,
    // いまのAI添削で、年齢を決められない症例を13歳以上だったと確かめて送ったか。失敗した回のやり直しも同じ扱いで送る
    aiAgeConfirmed: false,
  };
}
const fileState = freshFileState();
function resetFileState() {
  Object.assign(fileState, freshFileState());
}

// ここから下は、ファイルを読み込み直しても引き継ぐ状態
let lastDigitRule = 'hankaku';
let aiSafe = true;
// 開いている確認の窓で、表紙から年齢を決められないと分かったか(確認欄を出す)
let aiAgeUnknown = false;
// 利用者がスキップした指摘の鍵(サーバーが付ける skip_key)。タブを開いている間だけ覚え、別のファイルを
// 読み込んでも引き継ぐ(直して読み込み直したときに、同じ指摘をもう一度スキップしなくてよいように)。保存はしない
const skippedKeys = new Set();
let fileGeneration = 0;
// 送信内容の準備の要求ごとの番号。最後に始めた準備だけが、終わったときにボタンを元に戻す
let aiPreviewGeneration = 0;
let aiRunGeneration = 0;
let digitRuleGeneration = 0;
let setRunGeneration = 0;
let exportInProgress = false;
// 選んだ保存先に書き込めなかった Word と、保存を始めたときの状態。「ダウンロードで保存」を押したら使う(app-export.js)。
// 保存ボタンの下の説明が変わったら捨てる(setExportNote)
let pendingExportDownload = null;
// 実行中のAI添削の通信を中断するためのもの。null なら実行中ではない。
// 中断するとサーバーが接続切れを検知し、AI CLI を止める(利用枠を無駄にしない)。
let aiAbortController = null;
let leaveConfirmed = false;

// ── ファイル ──

// 別のファイルを読み込み始める。前のファイルの記載チェックのやり直し・AI添削・保存の写しを古くし、
// 実行中のAI添削を止め、ファイルごとの状態を作り直す。isCurrent は、この読み込みがまだ今のものか
function beginFileLoad() {
  const generation = ++fileGeneration;
  digitRuleGeneration += 1;
  aiRunGeneration += 1;
  cancelAiRun();
  resetFileState();
  return { isCurrent: () => generation === fileGeneration };
}

// 記載チェックの結果を受け取った(読み込み直後。AI の結果はまだない)
function localFindingsLoaded(findings) {
  fileState.localFindings = findings;
  fileState.aiFindings = [];
  fileState.lastAiData = null;
}

function fileReady(file, bytes) {
  fileState.lastFile = file;
  fileState.lastFileBytes = bytes;
}

// ── 数字の表記 ──

// 記載チェックに使った表記を記録する。findings を渡したら(やり直しの結果)記載チェックの指摘も入れ替える
function digitRuleApplied(digitRule, findings) {
  lastDigitRule = digitRule;
  if (findings !== undefined) fileState.localFindings = findings;
}

// 記載チェックのやり直しを始める。isCurrent は、あとから始めたやり直し・別のファイルの読み込みがないか
function beginDigitRuleCheck() {
  const generation = ++digitRuleGeneration;
  const currentFile = fileGeneration;
  return { isCurrent: () => generation === digitRuleGeneration && currentFile === fileGeneration };
}

// 途中のやり直しの結果を使わない(元の表記に戻したとき)
function discardDigitRuleCheck() {
  digitRuleGeneration += 1;
}

// ── AI添削 ──

// 送信内容の準備を始める。isLatest は最後に始めた準備か、isCurrent はさらにファイルが変わっていないか
function beginAiPreview() {
  const generation = fileGeneration;
  const request = ++aiPreviewGeneration;
  const isLatest = () => request === aiPreviewGeneration;
  return { isLatest, isCurrent: () => generation === fileGeneration && isLatest() };
}

// AI添削(全部の回、または失敗した回のやり直し)を始める。前の実行は止める。返す context で、応答が今の実行のものかを見分ける
function beginAiRunState() {
  cancelAiRun();
  aiAbortController = new AbortController();
  return {
    runGeneration: ++aiRunGeneration,
    fileGeneration,
    fileBytes: fileState.lastFileBytes,
    reviewId: fileState.aiReviewId,
    signal: aiAbortController.signal,
  };
}

// 全部の回をやり直すときは、前の結果を捨てる(保存もできなくなる)
function clearAiResult() {
  fileState.aiReviewedForFile = false;
  fileState.aiReviewId = null;
  fileState.lastAiData = null;
  fileState.aiPassData = {};
  fileState.aiPassProgress = {};
}

function aiSessionStarted(context, reviewId) {
  context.reviewId = reviewId;
  fileState.aiReviewId = reviewId;
}

function setAiPassProgress(passId, state) {
  fileState.aiPassProgress[passId] = state;
}

function recordAiPass(passId, data) {
  fileState.aiPassData[passId] = data;
}

// AI添削を終える。今の実行なら true を返し、実行中の印を外す(古い実行なら何も変えずに false)
function finishAiRunState(context) {
  if (!isCurrentAiRun(context)) return false;
  aiAbortController = null;
  return true;
}

function cancelAiRun() {
  if (!aiAbortController) return;
  aiAbortController.abort();
  aiAbortController = null;
}

function aiRunInProgress() { return aiAbortController !== null; }

function isCurrentAiRun(context) {
  return context.runGeneration === aiRunGeneration && context.fileGeneration === fileGeneration;
}

// AI の指摘を表示した(新しい結果、またはスキップ・数字の表記で中身が変わった結果)。まだWordに入っていない
function aiFindingsShown(data, aiFindings) {
  fileState.aiReviewedForFile = true;
  fileState.aiResultSaved = false;
  fileState.lastAiData = data;
  fileState.aiFindings = aiFindings;
}

// ── 保存 ──

function canExport() {
  return Boolean(fileState.lastFile) && Boolean(fileState.aiReviewId) && fileState.aiReviewedForFile && !aiRunInProgress() && !exportInProgress;
}

// 保存を始める。押した時点の写しを取り、sameFile はファイルが替わっていないか、sameResult はさらに同じ添削の結果か、
// isCurrent はさらに数字の表記も変わっていないか
function beginExport() {
  exportInProgress = true;
  const snapshot = { name: fileState.lastFile.name, bytes: fileState.lastFileBytes, reviewId: fileState.aiReviewId, digitRule: lastDigitRule,
    fileGeneration, aiRunGeneration };
  const sameFile = () => snapshot.fileGeneration === fileGeneration;
  const sameResult = () => sameFile() && snapshot.aiRunGeneration === aiRunGeneration
    && snapshot.reviewId === fileState.aiReviewId;
  return { snapshot, sameFile, sameResult, isCurrent: () => sameResult() && snapshot.digitRule === lastDigitRule };
}

function aiResultSavedToWord() {
  fileState.aiResultSaved = true;
}

function finishExport() {
  exportInProgress = false;
}

// ── 要件の確認 ──

// 要件の確認を始める。isCurrent は、あとから始めた確認がないか
function beginSetRun() {
  const generation = ++setRunGeneration;
  return { isCurrent: () => generation === setRunGeneration };
}
