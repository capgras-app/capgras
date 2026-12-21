'use strict';

// AI 添削の方式の一覧。方式ごとに違うこと(使えるか・送り方・送る前に掛ける利用の条件・送り方へ渡す設定・ログインが要るか)を
// ここに集め、添削の手順(lib/ai/review-service.js)と入口(lib/ai/ai.js)は方式の名前で分けない。
// 方式を足すときは、この一覧に1つ足す。画面は /api/ai/provider でサーバーが決めた方式を受け取る。
// 試験の方式(local)はこの一覧に入れない(画面・Word からの添削で選べないようにするため。lib/ai/ai.js の runAiReview だけが受け付ける)。

const codexCli = require('./codex-cli');
const siwc = require('./siwc');
const endpoint = require('./endpoint');
const { ageGate } = require('../age-gate');

// 13歳未満の症例を送らない(SIWC の利用規約。外の会社へ送る方式で使う。医局版は Codex CLI の方式が本筋で、
// 同じ ChatGPT のアカウントで OpenAI へ送るので、医局版の Codex CLI にも掛ける)。
// 表紙から13歳未満でないと決められない症例は、利用者が送る内容の確認で13歳以上だったと確かめた(ageConfirmed)ときだけ送る。
// 決められないときは、何を読めなかったかを理由(reason)で返す(画面が確認の窓に出す)
function under13Refusal(report, options = {}) {
  const { under13, reason } = ageGate(report || {});
  if (under13 === false) return null;
  if (under13) return { code: 'SIWC_AGE_UNDER13', error: '診療期間中に13歳未満だった患者の症例には、AI添削を使用できません。' };
  if (options.ageConfirmed === true) return null;
  return { code: 'SIWC_AGE_UNKNOWN', error: '表紙から患者の年齢を確認できません。', reason };
}

/**
 * @typedef {{ code: string, error: string, reason?: string|null }} SendRefusal
 * @typedef {{ siwc?: Record<string, unknown> }} ProviderOptions 起動側の設定(方式ごとに名前で分ける)
 * @typedef {object} AiProvider
 * @property {string} id 要求・応答で使う名前
 * @property {string} name 画面に出す方式の名前
 * @property {boolean} login 画面でログインの手順を出すか
 * @property {(env?: NodeJS.ProcessEnv) => boolean} enabled この起動で使えるか
 * @property {(prompt: string, options?: Record<string, unknown>) => Promise<unknown>} run 指示文を送って応答を受け取る
 * @property {(options?: ProviderOptions) => Record<string, unknown>} runOptions 起動側の設定のうち、この方式へ渡すもの
 * @property {(report: object, options?: { ageConfirmed?: boolean }) => SendRefusal | null} checkReport 送る前に掛ける利用の条件。
 *   送れないときは理由を返す。ageConfirmed は、年齢を決められない症例を利用者が13歳以上だったと確かめたしるし
 */

/** @type {Readonly<Record<string, AiProvider>>} */
const PROVIDERS = Object.freeze({
  // Codex CLI(予備。医局版では本筋。SHITEI_USE_CODEX_CLI=1 のとき既定になる)。内部の runAiReview は SIWC が既定のときも受け付ける
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex CLI',
    login: false,
    enabled: () => true,
    run: (prompt, options) => codexCli.runCodexReview(prompt, options),
    runOptions: () => ({}),
    // 医局版の印(SHITEI_EDITION)は起動(scripts/launch.js)が方式の切り替えと一緒に立てる
    checkReport: (report, options) => (process.env.SHITEI_EDITION === 'ikyoku' ? under13Refusal(report, options) : null),
  }),
  // Sign in with ChatGPT(既定)。利用規約が13歳未満の利用を認めないので、13歳未満の症例は送らない。表紙から13歳未満で
  // ないと決められない症例は、利用者が確かめたときだけ送る。送り方へ渡すのは保存先・通信・環境だけ(ブラウザーを開く関数などは渡さない)
  siwc: Object.freeze({
    id: 'siwc',
    name: 'ChatGPT',
    login: true,
    enabled: (env) => siwc.siwcEnabled(env),
    run: (prompt, options) => siwc.runSiwcReview(prompt, options),
    runOptions: (options = {}) => {
      const { dir, fetchFn, env } = options.siwc || {};
      return Object.fromEntries(Object.entries({ dir, fetchFn, env }).filter(([, value]) => value !== undefined));
    },
    checkReport: under13Refusal,
  }),
  // OpenAI と同じ形の窓口(送り先を替えるための備え。SHITEI_AI_ENDPOINT_URL があるときだけ使える)。画面からはまだ選べない
  // (DEFAULT_ORDER に入れていない)。外の会社(OpenAI API など)へ送るときは、SIWC と同じく13歳未満の症例を送らない。
  // この PC の中・院内のネットワークへ送るときは、この決まりは掛けない
  endpoint: Object.freeze({
    id: 'endpoint',
    name: endpoint.LABEL,
    login: false,
    enabled: (env) => endpoint.endpointEnabled(env),
    run: (prompt, options) => endpoint.runEndpointReview(prompt, options),
    runOptions: () => ({}),
    checkReport: (report, options) => {
      const config = endpoint.endpointConfig();
      return config.error || config.inside ? null : under13Refusal(report, options);
    },
  }),
});

// 既定の方式を選ぶ順。使える方式のうち先頭のものを既定にする。endpoint は画面の設定を決めるまで入れない
const DEFAULT_ORDER = Object.freeze(['siwc', 'codex']);

/** @param {string} id @returns {AiProvider | null} */
function providerById(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id) ? PROVIDERS[id] : null;
}

module.exports = { PROVIDERS, DEFAULT_ORDER, providerById };
