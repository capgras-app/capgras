'use strict';

// オープンウェイトのモデルによる AI 添削(試験の方式)。
// OpenAI と同じ形の Chat Completions の窓口(Ollama・LM Studio・llama.cpp の server や、クラウドの推論 API)へ送る。
// - 開発する人が測るための方式。環境変数 SHITEI_LOCAL_AI_URL・SHITEI_LOCAL_AI_MODEL があるときだけ、内部の
//   runAiReview から使える。画面・API の要求と、Word からの添削(lib/ai/review-service.js)からは選べない(lib/ai/ai.js)
// - 送り先は、この PC の中(127.0.0.1・::1)か、下の一覧の会社の HTTPS の窓口だけ。データを扱わせる会社を
//   利用者が選んだものに限るため、一覧はコードに固定し、環境変数では広げない。リダイレクトには従わない
// - この PC の中へは、環境のプロキシ(NODE_USE_ENV_PROXY・HTTP_PROXY)を通さずに直接つなぐ。標準の fetch は
//   127.0.0.1 宛てでもプロキシへ回すことがあり、http のままだと指示文とキーをプロキシが読めるため
// - API キー(SHITEI_LOCAL_AI_KEY)は Authorization の見出しにだけ入れ、画面・ログ・エラーに出さない
// - 送る指示文は伏せ字化済み(lib/ai/prompt.js)。ツールを渡さない
// - 推論の強さ(SHITEI_LOCAL_AI_REASONING_EFFORT)と出力の上限(SHITEI_LOCAL_AI_MAX_TOKENS)は、指定したときだけ送る。
//   考える量の多いモデルが、窓口の既定の出力の上限や時間の上限で、答えを書き終える前に切れるのを防ぐため
// - エラーの detail には HTTP の状態と、決まった種類の語だけを入れ、応答の本文を入れない
// 決まりの正本は docs/要件/安全境界.md の D9「オープンウェイトのモデルの試験の方式」。

const http = require('node:http');
const https = require('node:https');
const { FINDINGS_SCHEMA } = require('../aischema');
const {
  DEFAULT_TIMEOUT_MS, aiError, abortedError, throwIfAborted, onAbort, extractOutput, passTiming, remainingMs,
} = require('../common');
const { checkConnect, isListedRemote } = require('../../net/outbound');
const { LOOPBACK_HOSTS: LOOPBACK_LIST } = require('../../net/destinations');

// この PC の中の送り先。localhost は名前の解決で別の場所を指しうるので受け付けない
const LOOPBACK_HOSTS = new Set(LOOPBACK_LIST);
// この PC の外へ送ってよい窓口は、通信先の台帳(lib/net/destinations.js)で users に local がある先だけ
// (日本・アメリカの会社。中国の会社が運営するサーバーへは送らない)。足すときは台帳に足す
// モデル名は送る JSON の中にだけ入る。LM Studio などは「openai/gpt-oss-20b」のように / を含む
const MODEL_PATTERN = /^[A-Za-z0-9._:/@[\]-]{1,200}$/;
// Codex CLI・SIWC の方式で前に付けている文と同じ
const INSTRUCTIONS = 'ツール、Web検索、外部資料を使わず、与えられた評価基準と対象レポートだけで回答してください。';
// 推論の強さとして送ってよい値(OpenAI と同じ形の窓口で使われる語)。受け付ける値はモデルごとに違い、合わなければ窓口が 400 を返す
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const MAX_TOKENS_LIMIT = 1000000;

// detail に載せてよい種類。ほかの値は応答から来た任意の文字列なので載せない
const KNOWN_TYPES = new Set([
  'not_configured', 'invalid_url', 'invalid_model', 'invalid_option', 'redirect', 'network', 'length', 'empty_output', 'invalid_response', 'blocked',
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
]);

function localError(code, message, info = {}) {
  const type = KNOWN_TYPES.has(info.type) ? info.type : null;
  const parts = [info.status ? `HTTP ${Number(info.status)}` : null, type].filter(Boolean);
  const error = aiError(code, message, parts.length ? `error: ${parts.join(' ')}` : undefined);
  if (info.status) error.httpStatus = Number(info.status);
  return error;
}

function notConfigured(type, message) {
  return localError('LOCAL_AI_NOT_CONFIGURED', message, { type });
}

function isAllowedRemote(hostname) {
  return isListedRemote(hostname, 'local');
}

// 環境変数から送り先・モデル・キーを読む。送り先が決まりに合わなければ送る前に止める
function localConfig(env = process.env) {
  const rawUrl = String(env.SHITEI_LOCAL_AI_URL || '').trim();
  const model = String(env.SHITEI_LOCAL_AI_MODEL || '').trim();
  if (!rawUrl || !model) return { error: notConfigured('not_configured', '試験の方式の送り先(SHITEI_LOCAL_AI_URL)とモデル(SHITEI_LOCAL_AI_MODEL)を指定してください。') };
  if (!MODEL_PATTERN.test(model)) return { error: notConfigured('invalid_model', 'SHITEI_LOCAL_AI_MODEL のモデル名の書き方が正しくありません。') };
  let url;
  try { url = new URL(rawUrl); } catch { return { error: notConfigured('invalid_url', 'SHITEI_LOCAL_AI_URL の書き方が正しくありません。') }; }
  // URL に利用者名・パスワード・問い合わせ・#を入れさせない(キーは SHITEI_LOCAL_AI_KEY で渡す)。
  // 「?」「#」だけのときは URL の search・hash が空になるので、書いた文字で見る
  if (url.username || url.password || /[?#]/.test(rawUrl)) {
    return { error: notConfigured('invalid_url', 'SHITEI_LOCAL_AI_URL には、送り先の場所だけを書いてください。') };
  }
  const hostname = url.hostname.toLowerCase();
  const loopback = LOOPBACK_HOSTS.has(hostname);
  if (loopback) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: notConfigured('invalid_url', 'SHITEI_LOCAL_AI_URL は http か https で指定してください。') };
  } else if (url.protocol !== 'https:' || !isAllowedRemote(hostname)) {
    return { error: notConfigured('invalid_url', '試験の方式の送り先は、この PC の中(127.0.0.1)か、決められたクラウドの HTTPS の窓口だけです。') };
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const key = String(env.SHITEI_LOCAL_AI_KEY || '').trim();
  // 空の値は指定なしとする。空白だけの値は書き損じなので、指定なしとして送らずに止める
  const rawEffort = String(env.SHITEI_LOCAL_AI_REASONING_EFFORT || '');
  const reasoningEffort = rawEffort.trim();
  if (rawEffort && !REASONING_EFFORTS.has(reasoningEffort)) {
    return { error: notConfigured('invalid_option', `SHITEI_LOCAL_AI_REASONING_EFFORT は ${[...REASONING_EFFORTS].join('・')} のどれかで指定してください。`) };
  }
  const rawMaxTokensValue = String(env.SHITEI_LOCAL_AI_MAX_TOKENS || '');
  const rawMaxTokens = rawMaxTokensValue.trim();
  const maxTokens = rawMaxTokens ? Number(rawMaxTokens) : null;
  if (rawMaxTokensValue && (!/^[1-9]\d*$/.test(rawMaxTokens) || (maxTokens ?? 0) > MAX_TOKENS_LIMIT)) {
    return { error: notConfigured('invalid_option', `SHITEI_LOCAL_AI_MAX_TOKENS は 1〜${MAX_TOKENS_LIMIT} の整数で指定してください。`) };
  }
  return {
    endpoint: `${base}/chat/completions`, model, key: key || null, remote: !loopback,
    reasoningEffort: reasoningEffort || null, maxTokens,
  };
}

function localEnabled(env = process.env) {
  return Boolean(String(env.SHITEI_LOCAL_AI_URL || '').trim());
}

// label は送り先の呼び名(試験の方式は「試験の方式の送り先」、OpenAI と同じ形の窓口は lib/ai/providers/endpoint.js が決める)
const LOCAL_LABEL = '試験の方式の送り先';

function networkError(error, label = LOCAL_LABEL) {
  if (error?.code === 'ABORTED') return error;
  const cause = String(error?.cause?.code || error?.code || 'network');
  return localError('NETWORK', `${label}に接続できませんでした。AIを動かすソフトが起動しているか確認してください。`, { type: KNOWN_TYPES.has(cause) ? cause : 'network' });
}

function classifyHttpError(status, label = LOCAL_LABEL) {
  if (status === 401 || status === 403) return localError('NOT_LOGGED_IN', `${label}が、API キーを受け付けませんでした。`, { status });
  if (status === 404) return localError('MODEL_UNAVAILABLE', `${label}で、指定したモデルか窓口が見つかりませんでした。`, { status });
  if (status === 429) return localError('USAGE_LIMIT', `${label}の利用の上限に達しました。`, { status });
  if (status === 503) return localError('SERVICE_UNAVAILABLE', `${label}を一時的に使用できません。`, { status });
  return localError('PROVIDER_ERROR', `${label}からエラーが返されました。`, { status });
}

// 応答の本文の上限(これを超える応答は読まずに失敗にする)
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

// fetch の Response.json() と同じく、先頭の BOM を除いて UTF-8 として読む
function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

// この PC の中への送信。環境のプロキシを使わないよう、プロキシの設定を持たない新しい Agent で直接つなぐ。
// リダイレクトには従わない(http.request は従わない)。戻り値は fetch の Response のうち、使う部分(status・ok・json)だけ
function directPost(endpoint, init) {
  const url = new URL(endpoint);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      method: 'POST',
      headers: { ...init.headers, 'Content-Length': Buffer.byteLength(init.body) },
      agent: new transport.Agent({ keepAlive: false }),
      signal: init.signal,
    }, (response) => {
      const status = response.statusCode || 0;
      const ok = status >= 200 && status < 300;
      if (!ok) {
        // 本文には送った指示文の一部が返ることがあるので読まずに閉じる
        response.destroy();
        resolve({ status, ok, json: async () => null });
        return;
      }
      const chunks = [];
      let size = 0;
      let ended = false;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          response.destroy();
          reject(Object.assign(new Error('response too large'), { code: 'invalid_response' }));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        ended = true;
        const text = decodeUtf8(Buffer.concat(chunks));
        resolve({ status, ok, json: async () => JSON.parse(text) });
      });
      response.on('error', reject);
      response.on('close', () => { if (!ended) reject(Object.assign(new Error('response closed'), { code: 'ECONNRESET' })); });
    });
    // 101(Switching Protocols)では応答の関数が呼ばれず、そのままだと時間切れでも終わらないので、閉じて失敗にする
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      reject(Object.assign(new Error('unexpected upgrade'), { code: 'invalid_response' }));
    });
    request.on('error', reject);
    request.end(init.body);
  });
}

// 成功の応答の本文を、上限まで数えながら読んで JSON にする(大きすぎる応答でメモリを使い切らないため)。
// この PC の中への応答(directPost)は受け取るときに数え済みなので、そのまま読む
async function readJson(response) {
  if (!response.body?.getReader) return response.json();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw Object.assign(new Error('response too large'), { code: 'invalid_response' });
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return JSON.parse(decodeUtf8(Buffer.concat(chunks)));
}

// 戻り値は lib/ai/ai.js の runAiReview と同じ { findings, groups, meta }
async function runLocalReview(prompt, options = {}) {
  throwIfAborted(options.signal);
  const config = localConfig(options.env || process.env);
  if (config.error) throw config.error;
  const timing = passTiming(options.timeoutMs);
  const result = await invokeChat(prompt, { ...options, ...timing, config });
  return {
    ...extractOutput(result.output),
    meta: { provider: 'local', model: result.model, costUsd: null, durationMs: result.durationMs },
  };
}

async function invokeChat(prompt, options) {
  const { config } = options;
  const label = config.label || LOCAL_LABEL;
  // テストは options.fetchFn で通信を差し替える。この PC の中へはプロキシを通さない directPost、外へは fetch
  const fetchFn = options.fetchFn || (config.remote ? fetch : directPost);
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  /** @type {string|null} */
  let reason = null;
  const timer = setTimeout(() => { reason = 'timeout'; controller.abort(); }, remainingMs(options, timeoutMs));
  const detach = onAbort(options.signal, () => { reason = 'aborted'; controller.abort(); });
  const startedAt = options.startedAt ?? Date.now();
  try {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (config.key) headers.Authorization = `Bearer ${config.key}`;
    // つなぐ前に、送り先を関所(lib/net/outbound.js)でもう一度確かめる(差し替えた fetchFn でも同じ)
    try { checkConnect(config.endpoint, config.user || 'local'); } catch {
      throw localError('PROVIDER_ERROR', '決められた送り先の外へはつなぎません。', { type: 'blocked' });
    }
    let response;
    try {
      response = await fetchFn(config.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages: [{ role: 'system', content: INSTRUCTIONS }, { role: 'user', content: prompt }],
          response_format: { type: 'json_schema', json_schema: { name: 'findings', schema: FINDINGS_SCHEMA, strict: true } },
          stream: false,
          ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
          ...(config.maxTokens ? { max_tokens: config.maxTokens } : {}),
        }),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.code === 'invalid_response') throw localError('PROVIDER_ERROR', `${label}から想定外の応答が返りました。`, { type: 'invalid_response' });
      throw networkError(error, label);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      throw localError('PROVIDER_ERROR', `${label}から想定外の応答が返りました。`, { status: response.status, type: 'redirect' });
    }
    if (!response.ok) {
      // 本文には送った指示文の一部が返ることがあるので読まずに閉じる
      await response.body?.cancel?.().catch(() => {});
      throw classifyHttpError(response.status, label);
    }
    let body;
    try { body = await readJson(response); } catch (error) {
      if (reason) throw error;
      throw localError('PROVIDER_ERROR', `${label}の応答を読み取れませんでした。`, { type: 'invalid_response' });
    }
    const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
    if (choice?.finish_reason === 'length') {
      throw localError('PROVIDER_ERROR', 'AI の出力が長さの上限で途中で切れました。', { type: 'length' });
    }
    const output = choice?.message?.content;
    if (typeof output !== 'string' || !output.trim()) {
      throw localError('PROVIDER_ERROR', 'AI の出力が空でした。', { type: 'empty_output' });
    }
    const model = typeof body.model === 'string' && MODEL_PATTERN.test(body.model) ? body.model : config.model;
    return { output, model, durationMs: Date.now() - startedAt };
  } catch (error) {
    if (reason === 'aborted') throw abortedError();
    if (reason === 'timeout') throw aiError('TIMEOUT', `AIの応答が${Math.round(timeoutMs / 1000)}秒以内に返りませんでした。`);
    throw error;
  } finally {
    clearTimeout(timer);
    detach();
  }
}

module.exports = {
  runLocalReview, localEnabled, localConfig,
  // OpenAI と同じ形の窓口の方式(lib/ai/providers/endpoint.js)が、送り方と応答の読み方をそのまま使う
  invokeChat, MODEL_PATTERN,
  // テスト用
  _internal: { INSTRUCTIONS, REASONING_EFFORTS, isAllowedRemote },
};
