'use strict';

// AI 添削の入口 — R3/D9。runAiReview(prompt, options) の約束は docs/要件/基本方針.md。
// 実行方式に依らない部分は lib/ai/common.js、方式ごとに違うこと(使えるか・送り方・利用の条件・渡す設定)は
// lib/ai/providers/index.js、Codex CLI の起動・隔離・終了の分類は lib/ai/providers/codex-cli.js にある。
// ほかのモジュールとテストはこのファイルから読む。

const { aiError, throwIfAborted, parseOutputJson, extractOutput, DEFAULT_TIMEOUT_MS } = require('./common');
const codexCli = require('./providers/codex-cli');
const local = require('./providers/local');
const { PROVIDERS, DEFAULT_ORDER, providerById } = require('./providers/index');

// この起動で使える方式(lib/ai/providers/index.js の一覧のうち使えるもの)。SHITEI_USE_CODEX_CLI=1 のときは SIWC を外す。
// OpenAI と同じ形の窓口の方式(endpoint)は SHITEI_AI_ENDPOINT_URL があるときだけ入る(画面・API の既定にはならない)。
// オープンウェイトのモデルの試験の方式(local)はこの一覧に入れない。Word からの添削(lib/ai/review-service.js)も
// この一覧で方式を確かめるので、入れると実際のレポートの指示文が試験の方式へ渡りうるため。local は runAiReview だけが受け付ける
function aiProviders(env = process.env) {
  return Object.values(PROVIDERS).filter((provider) => provider.enabled(env)).map((provider) => provider.id);
}

// 画面・API が方式を指定しなかったときの方式(使える方式のうち DEFAULT_ORDER の先頭)
function defaultProvider(env = process.env) {
  const available = aiProviders(env);
  const id = DEFAULT_ORDER.find((candidate) => available.includes(candidate));
  if (!id) throw aiError('INVALID_PROVIDER', '使用できるAIの方式がありません。');
  return id;
}

// 画面・API(/api/ai-preview・/api/ai-review)から使える方式は、既定の1つだけ(R3)。予備の方式は
// SHITEI_USE_CODEX_CLI で切り替えたときだけ使え、要求の指定では選べない。
// 内部の runAiReview は、使える方式(aiProviders)のどれも受け付け、SHITEI_LOCAL_AI_URL があれば試験の方式(local)も受け付ける
function requestProvider(value, env = process.env) {
  const provider = normalizeProvider(value || defaultProvider(env), env);
  if (provider !== defaultProvider(env)) throw aiError('INVALID_PROVIDER', '対応していないAIの方式です。');
  return provider;
}

// 画面が使う方式の情報(/api/ai/provider)。画面は方式の名前とログインが要るかを、自分で決めずにこれで受け取る
function providerInfo(env = process.env) {
  const provider = PROVIDERS[defaultProvider(env)];
  return { provider: provider.id, name: provider.name, login: provider.login };
}

// 方式の名前から、方式ごとの処理(送り方・利用の条件・渡す設定)を引く。使えない方式は断る
function aiProvider(value, env = process.env) {
  const provider = providerById(normalizeProvider(value, env));
  if (!provider) throw aiError('INVALID_PROVIDER', '対応していないAIの方式です。');
  return provider;
}

async function runAiReview(prompt, options = {}) {
  // 試験の方式は、測定の道具がこの関数を直接呼ぶときだけ使う(SHITEI_USE_CODEX_CLI に関わらず)
  if (options.provider === 'local' && local.localEnabled()) {
    throwIfAborted(options.signal);
    return local.runLocalReview(prompt, options);
  }
  const provider = aiProvider(options.provider || 'codex');
  throwIfAborted(options.signal);
  return provider.run(prompt, options);
}

function normalizeProvider(value, env = process.env) {
  const provider = String(value || '').trim().toLowerCase();
  if (!aiProviders(env).includes(provider)) throw aiError('INVALID_PROVIDER', '対応していないAIの方式です。');
  return provider;
}

// defaultSpawn は options.spawnFn の既定値。実CLIスモークテスト(D12)が
// 「本番と同じ起動方法のまま子プロセスを掴む」ために包めるよう公開している。
module.exports = {
  runAiReview, normalizeProvider, aiProviders, defaultProvider, requestProvider, providerInfo, aiProvider,
  parseOutputJson, extractOutput, DEFAULT_TIMEOUT_MS,
  parseCodexOutput: codexCli.parseCodexOutput,
  parseCodexModel: codexCli.parseCodexModel,
  defaultSpawn: codexCli.defaultSpawn,
  quoteCmdArg: codexCli.quoteCmdArg,
  killTree: codexCli.killTree,
  ensureCodexIsolated: codexCli.ensureCodexIsolated,
  probeCodexIsolation: codexCli.probeCodexIsolation,
  DEFAULT_CODEX_MODEL: codexCli.DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_REASONING_EFFORT: codexCli.DEFAULT_CODEX_REASONING_EFFORT,
  CODEX_DISABLED_FEATURES: codexCli.CODEX_DISABLED_FEATURES,
  TESTED_CODEX_VERSION: codexCli.TESTED_CODEX_VERSION,
};
