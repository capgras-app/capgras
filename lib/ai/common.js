'use strict';

// AI 添削の実行方式に依らない部分。
// エラーの作り方と画面へ返す診断の行の選び方、中断、時間切れの既定値、モデルを使えないときのやり直し、
// 出力からの JSON の取り出し。Codex CLI の起動・隔離・終了の分類は lib/ai/providers/codex-cli.js。

const { splitAiOutput } = require('./aivalidate');

// 実測: 混雑時や低速モデルでは10分を超えることがあるため900秒。
// SHITEI_AI_TIMEOUT_MS で上書き可能。
const DEFAULT_TIMEOUT_MS = Number(process.env.SHITEI_AI_TIMEOUT_MS) > 0 ? Number(process.env.SHITEI_AI_TIMEOUT_MS) : 900000;

/**
 * AI 添削の失敗。retryAt(利用枠が戻る時刻)と httpStatus(接続先の応答の番号)は分かったときだけ付ける
 * @typedef {Error & {code: string, detail?: string, retryAt?: string, httpStatus?: number}} AiError
 */
/** @returns {AiError} */
function aiError(code, message, detail, { prompt = '' } = {}) {
  const text = detail ? diagnosticLines(detail, prompt) : '';
  return Object.assign(new Error(message || code), { code, detail: text ? text.slice(0, 500) : undefined });
}

// 画面へ返す detail は、CLI・Node・Windows が出すエラーの書式の行(行の頭が ERROR:・Error:・時刻つきの ERROR など)だけにする。
// Codex の標準エラーには、送ったプロンプト(伏せ字にしたレポート本文)の冒頭がそのまま出ることがあり、
// AI の出力にも本文の引用が入るため、そのまま返すと画面に本文の断片が出る。
// 語を含むかどうかで選ぶと、本文の「error」などの語で本文の行が残るので、行の頭の書式で選び、送ったプロンプトにある行は除く。
// Codex の標準出力は AI の出力そのもの(本文の引用を含む)なので、detail には使わない(classifyExit)。
const DIAGNOSTIC_LINE = new RegExp([
  String.raw`^(?:ERROR|WARN(?:ING)?|FATAL)\b`,
  String.raw`^\d{4}-\d{2}-\d{2}T\S*\s+(?:ERROR|WARN)\b`,
  String.raw`^(?:error|warning|fatal)(?:\[[^\]]*\])?:`,
  String.raw`^[A-Za-z]*Error\b:`,
  String.raw`^'[^']+' is not recognized as an internal or external command`,
  String.raw`^'[^']+' は、内部コマンドまたは外部コマンド`,
  // Node の起動・通信の失敗(「spawn codex.cmd ENOENT」「connect ECONNREFUSED 127.0.0.1:443」など)
  String.raw`^(?:spawn|connect|getaddrinfo|read|write)\s+(?:\S+\s+)?(?:ENOENT|EPERM|EACCES|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT)\b`,
].join('|'));
function diagnosticLines(detail, prompt = '') {
  return String(detail).split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && DIAGNOSTIC_LINE.test(line) && !(prompt && prompt.includes(line)))
    .join('\n');
}

// 試す並びのモデルを順に試し(lib/ai/models.js の候補。ChatGPT のプランでは一覧にある最新版を先頭に足したもの)、
// 受け付けられなければ(CLI の版が古い・提供終了など)次へ進む。
// どれも使えなければ model を null にして呼ぶ(方式ごとの既定のモデル・一覧から選ぶ)。run の2つ目の引数は使えなかったモデル。
// モデル名が古くなっても添削そのものは止めない。並びの外のモデルになったときだけ、
// 画面に指定モデルを使えなかったことを出す(fallbackFrom)。並びの中で移ったときは、使ったモデル名の表示で分かる。
// モデル以外の失敗はそのまま返す。
async function withModelFallback(candidates, run, signal) {
  const tried = [];
  for (const model of Array.isArray(candidates) ? candidates : [candidates]) {
    try {
      return { value: await run(model, tried), fallbackFrom: null };
    } catch (error) {
      if (error.code !== 'MODEL_UNAVAILABLE') throw error;
      throwIfAborted(signal);
      tried.push(model);
    }
  }
  return { value: await run(null, tried), fallbackFrom: tried[0] || null };
}

// 1回の添削(1つの回)の時間切れは、候補のモデルを移っても回の始まりから数える(試すたびに数え直さない)。
// 所要時間も回の始まりから測る
function passTiming(timeoutMs) {
  const startedAt = Date.now();
  return { startedAt, deadline: startedAt + (timeoutMs || DEFAULT_TIMEOUT_MS) };
}

function remainingMs(options, timeoutMs) {
  return options.deadline ? Math.max(1, options.deadline - Date.now()) : timeoutMs;
}

function withFallbackMeta(result, fallbackFrom) {
  if (!fallbackFrom) return result;
  return { ...result, meta: { ...result.meta, fallbackFrom } };
}

// 利用者が画面を離れる・別のファイルを読み込む等で要求が取り消されたときの中断(AbortSignal)。
// 結果を受け取る相手がいないのにAIを最後まで動かすと、AIの利用枠を無駄に消費する。
function abortedError() {
  return aiError('ABORTED', 'AI添削は中断されました。');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortedError();
}

// 中断時に handler を呼ぶ。戻り値は監視の解除関数。既に中断済みなら直ちに呼ぶ。
function onAbort(signal, handler) {
  if (!signal) return () => {};
  if (signal.aborted) { handler(); return () => {}; }
  signal.addEventListener('abort', handler, { once: true });
  return () => signal.removeEventListener('abort', handler);
}

// モデル出力テキストから JSON を取り出す。コードフェンスや前後の文を許容する。
function parseOutputJson(text) {
  const stripped = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const parsed = tryParse(stripped) || tryParse(firstJsonObject(stripped));
  // AI の出力には本文の引用が入るので、detail には中身でなく長さだけを返す
  if (!parsed) throw aiError('PARSE_FAILED', 'AIの出力からJSONを取り出せませんでした。', `error: output is not JSON (${String(text).length} chars)`);
  return parsed;
}

// JSON を取り出し、findings・groups に分ける
function extractOutput(text) {
  return splitAiOutput(parseOutputJson(text));
}

function tryParse(value) {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function firstJsonObject(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return start >= 0 && end > start ? text.slice(start, end + 1) : null;
}

module.exports = {
  DEFAULT_TIMEOUT_MS, aiError, diagnosticLines, withModelFallback, withFallbackMeta, passTiming, remainingMs,
  abortedError, throwIfAborted, onAbort, parseOutputJson, extractOutput,
};
