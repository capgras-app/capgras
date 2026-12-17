'use strict';

// OpenAI と同じ形の窓口(Chat Completions)の方式。送り先を、この PC の中・院内のネットワーク・OpenAI API などへ替えられるようにする備え。
// - 環境変数 SHITEI_AI_ENDPOINT_URL・SHITEI_AI_ENDPOINT_MODEL があるときだけ使え、キーは SHITEI_AI_ENDPOINT_KEY で渡す
// - 送ってよい先は実行時の関所(lib/net/outbound.js)の user 'endpoint' の決まりのとおり:
//   この PC の中(127.0.0.1・[::1])、院内のネットワークの IP アドレス(10.・172.16〜31.・192.168.)、
//   通信先の台帳(lib/net/destinations.js)で users に endpoint がある外の HTTPS の先(今は api.openai.com だけ)
// - 院内のネットワークは IP アドレスで指定する(名前は、名前の解決で外の場所を指しうるので受け付けない)
// - つながらないときに、ほかの方式(ChatGPT のプランなど)へ切り替えない
// - 外の先へ送るのは、13歳未満の止めを確かめたあと(reportChecked)だけ
// - 画面からはまだ選べない(lib/ai/providers/index.js の DEFAULT_ORDER に入れていない)。画面で選べるようにするのは、
//   設定の画面の見た目を決めてから
// 送り方と応答の読み方は試験の方式(lib/ai/providers/local.js)と同じ部品を使う(プロキシを通さない直接の接続・リダイレクトに
// 従わない・応答の大きさの上限・本文を detail に入れない)。

const { aiError, throwIfAborted, extractOutput, passTiming } = require('../common');
const { invokeChat, MODEL_PATTERN } = require('./local');
const { checkConnect, isPrivateIpv4 } = require('../../net/outbound');
const { LOOPBACK_HOSTS } = require('../../net/destinations');

const LABEL = 'AI の送り先';

function notConfigured(message) {
  return aiError('ENDPOINT_NOT_CONFIGURED', message, 'error: not_configured');
}

function endpointEnabled(env = process.env) {
  return Boolean(String(env.SHITEI_AI_ENDPOINT_URL || '').trim());
}

// 環境変数から送り先・モデル・キーを読む。送り先が決まりに合わなければ送る前に止める
function endpointConfig(env = process.env) {
  const rawUrl = String(env.SHITEI_AI_ENDPOINT_URL || '').trim();
  const model = String(env.SHITEI_AI_ENDPOINT_MODEL || '').trim();
  if (!rawUrl || !model) return { error: notConfigured('AI の送り先(SHITEI_AI_ENDPOINT_URL)とモデル(SHITEI_AI_ENDPOINT_MODEL)を指定してください。') };
  if (!MODEL_PATTERN.test(model)) return { error: notConfigured('SHITEI_AI_ENDPOINT_MODEL のモデル名の書き方が正しくありません。') };
  // URL に問い合わせ・#を入れさせない(キーは SHITEI_AI_ENDPOINT_KEY で渡す)。利用者名・パスワードは関所が断る
  if (/[?#]/.test(rawUrl)) return { error: notConfigured('SHITEI_AI_ENDPOINT_URL には、送り先の場所だけを書いてください。') };
  let url;
  try { url = checkConnect(rawUrl, 'endpoint'); } catch {
    return { error: notConfigured('AI の送り先は、この PC の中(127.0.0.1)、院内のネットワークの IP アドレス、決められた HTTPS の窓口だけです。') };
  }
  const hostname = url.hostname.toLowerCase();
  const inside = LOOPBACK_HOSTS.includes(hostname) || isPrivateIpv4(hostname);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const key = String(env.SHITEI_AI_ENDPOINT_KEY || '').trim();
  return {
    endpoint: `${base}/chat/completions`, model, key: key || null,
    // 外の先へは標準の送り方、この PC の中・院内へはプロキシを通さない直接の接続
    remote: !inside, inside, user: 'endpoint', label: LABEL,
    reasoningEffort: null, maxTokens: null,
  };
}

// 戻り値は lib/ai/ai.js の runAiReview と同じ { findings, groups, meta }
async function runEndpointReview(prompt, options = {}) {
  throwIfAborted(options.signal);
  const config = endpointConfig(options.env || process.env);
  if (config.error) throw config.error;
  // 外の会社へは、送る前に症例の条件(13歳未満の止め)を確かめた指示文だけを送る。確かめるのは Word からの添削
  // (lib/ai/review-service.js が方式の checkReport を通したあと reportChecked を付ける)。runAiReview を直接呼ぶ道からは外へ送らない
  if (config.remote && options.reportChecked !== true) {
    throw aiError('ENDPOINT_REPORT_UNCHECKED', '外の会社の AI の送り先へは、症例の条件を確かめてからでないと送りません。', 'error: report_unchecked');
  }
  const timing = passTiming(options.timeoutMs);
  const result = await invokeChat(prompt, { ...options, ...timing, config });
  return {
    ...extractOutput(result.output),
    meta: { provider: 'endpoint', model: result.model, costUsd: null, durationMs: result.durationMs },
  };
}

module.exports = { runEndpointReview, endpointEnabled, endpointConfig, LABEL };
