'use strict';

// Sign in with ChatGPT(SIWC)による AI 添削。
// 利用者の ChatGPT のプランの枠で、OpenAI の Responses API を直接呼ぶ。Codex CLI を起動しないので、ツールを持たない。
// - AI 添削の既定の方式。環境変数 SHITEI_USE_CODEX_CLI=1 のときだけ使わず、Codex CLI の方式に戻す
//   (SIWC が止まったときの予備。lib/ai/ai.js の aiProviders)
// - 送り先は下の固定の URL だけ(設定で変えられない)。HTTPS のみで、リダイレクトには従わない
// - トークンは利用者のフォルダーのファイル(一時ファイルからの置き換え)に置き、画面・ログ・エラーに出さない
// - 送る指示文は伏せ字化済み(lib/ai/prompt.js)。13歳未満の症例は送らない(lib/ai/review-service.js)
// - エラーの detail には HTTP の状態と、既知のエラーの種類だけを入れ、応答の本文を入れない
// 決まりの正本は docs/要件/安全境界.md の D9「Sign in with ChatGPT(SIWC)の方式」。

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { FINDINGS_SCHEMA } = require('../aischema');
const { APP_NAME } = require('../../shared/app-name');
const { appHomeDir, defaultAppHomeDir } = require('../../launch/apphome');
const {
  DEFAULT_TIMEOUT_MS, aiError, withModelFallback, withFallbackMeta, abortedError, throwIfAborted, onAbort, extractOutput,
  passTiming, remainingMs,
} = require('../common');
const { PREFERRED_MODELS, modelCandidates, latestFirst, chooseListedModel, isModelName } = require('../models');
const { checkConnect, checkBrowser } = require('../../net/outbound');

const AUTH_BASE = 'https://auth.openai.com';
const AUTHORIZE_URL = `${AUTH_BASE}/api/accounts/authorize`;
const USAGE_URL = 'https://chatgpt.com/settings/usage';
const TOKEN_URL = `${AUTH_BASE}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${AUTH_BASE}/.well-known/openid-configuration`;
const ID_TOKEN_CLOCK_SKEW_MS = 5 * 60 * 1000;
const API_BASE = 'https://api.openai.com/v1';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const FIRST_CLIENT_ID = 'dynamic_agent_client';
// 受け取り口は 127.0.0.1 の固定の番号(localhost は不可。Codex CLI の 1455 とぶつけない)。2回目以降に変えてよいのは番号だけ
const CALLBACK_PORT = 47621;
const CALLBACK_PATH = '/auth/callback';
// ブラウザーでのログインから、トークンの検証・保存までの全体の期限
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
// 期限の2分前から更新する
const REFRESH_MARGIN_MS = 2 * 60 * 1000;

// モデルは、そのアカウントで使える一覧にある astra の最も新しい版 → lib/ai/models.js の候補、の順に試す。
// SHITEI_SIWC_MODEL で上書きできる(そのときは、使えなかったときの選び直しまで一覧を見ない)。
// どれも使えなければ、一覧から選び直す(chooseListedModel)
async function siwcModels(options) {
  const override = (options.env || process.env).SHITEI_SIWC_MODEL;
  if (isModelName(override)) return { candidates: modelCandidates(override), listed: null };
  const listed = await listedSlugs(options);
  return { candidates: latestFirst(listed || []), listed };
}

// 試す順を決めるための一覧。取れなければ null。
// トークンの取得(期限が近ければ更新)の失敗は、添削の要求と同じエラーなので理由ごとそのまま返す。
// 一覧の窓口だけの失敗(古いトークンの 401 など)は、添削を止めず候補の並びで進める。
// トークンを更新し直すのは添削の要求の 401 だけにする(更新トークンを余分に使わないため)。
// 中断・回の時間切れ・応答が届かないときは止める(添削の要求で同じ待ちを重ねないため)
async function listedSlugs(options) {
  const watch = watchRequest(options);
  const inner = { ...options, signal: watch.signal };
  try {
    const token = await accessToken(inner);
    try {
      return (await fetchModelList(inner, token, watch.started)).map((item) => item.slug);
    } catch (error) {
      if (watch.reason()) throw error;
      return null;
    }
  } catch (error) {
    throw watch.failed(error);
  } finally {
    watch.close();
  }
}
const REASONING_EFFORT = 'medium';
// Codex CLI の方式で lib/ai/providers/codex-cli.js が前に付けている文と同じ。SIWC は system の役割を拒むので instructions で渡す
const INSTRUCTIONS = 'ツール、Web検索、外部資料を使わず、与えられた評価基準と対象レポートだけで回答してください。';

// Codex CLI の方式に戻す切替(SIWC を既定にした。決まりは docs/要件/安全境界.md の D9)
function useCodexCli(env = process.env) {
  return env.SHITEI_USE_CODEX_CLI === '1';
}

function siwcEnabled(env = process.env) {
  return !useCodexCli(env);
}

// ---- エラー ----

// detail に載せてよいエラーの種類(公式の errors-and-recovery と OAuth の決まった語)。ほかの値は応答から来た任意の文字列なので載せない
const KNOWN_TYPES = new Set([
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_user_not_eligible', 'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable', 'subscription_sharing_unsupported_capability', 'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context',
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused',
  'invalid_client', 'invalid_request', 'access_denied', 'model_not_found', 'invalid_request_error', 'server_error', 'rate_limit_exceeded',
  // アプリの中で決めた印
  'invalid_id_token', 'scope_not_granted', 'missing_token', 'missing_client_id', 'client_id_mismatch', 'account_mismatch', 'invalid_url',
  'unsupported_platform', 'spawn_failed', 'open_failed', 'stream_incomplete', 'stream_too_large', 'storage_failed', 'redirect', 'network', 'signed_out', 'concurrent_login', 'blocked',
  'EADDRINUSE', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'response.failed', 'response.incomplete', 'error',
]);

function siwcError(code, message, info = {}) {
  // detail は HTTP の状態・既知のエラーの種類だけ(本文・トークン・項目の値を入れない)。aiError の行の選び方に合わせて error: で始める
  const type = KNOWN_TYPES.has(info.type) ? info.type : null;
  const parts = [info.status ? `HTTP ${Number(info.status)}` : null, type].filter(Boolean);
  const error = aiError(code, message, parts.length ? `error: ${parts.join(' ')}` : undefined);
  if (info.status) error.httpStatus = Number(info.status);
  return error;
}

function networkError(error) {
  if (error?.code === 'ABORTED') return error;
  const cause = String(error?.cause?.code || error?.code || 'network');
  return siwcError('NETWORK', 'OpenAIに接続できませんでした。通信状態を確認してください。', { type: KNOWN_TYPES.has(cause) ? cause : 'network' });
}

function storageFailed() {
  // 例外の message には PC 内のパスが入るので、決まった文にする
  return siwcError('PROVIDER_ERROR', 'ChatGPTのログイン情報を保存できませんでした。ログアウトしてから、もう一度ログインしてください。', { type: 'storage_failed' });
}

// ---- 保存(トークン・PC ごとの ID) ----

// 保存先は利用者のフォルダーに固定する(環境変数で変えない。ほかの利用者が読める場所を指させないため)。Store 版(アンインストールで消える場所に置く)とテストは、起動側が options.dir で渡す
// os.homedir() は USERPROFILE・HOME の環境変数に従うので、OS のアカウントの情報(os.userInfo)から取る。
// フォルダーは lib/shared/app-name.js の APP_HOME_FOLDER(医局版の以前の版の場所は lib/launch/apphome.js が移す)
// fsOps はテスト用(この PC の本物のフォルダーを移さずに確かめる)
function storeDir(fsOps) {
  return fsOps ? appHomeDir(os.userInfo().homedir, fsOps) : defaultAppHomeDir();
}
// 添削の要求を送ってから、応答の始まり(HTTP の状態と見出し)が届くまでの期限。答えは流れ(stream)で受け取るので、
// ふつうは数秒で届く。通信が切れたあとに前の接続を使い回すと、OS が諦めるまで数分待つことがあるので、
// この期限で通信できないとして止める(機内モードで2〜3分かかった)
const RESPONSE_START_TIMEOUT_MS = 60 * 1000;
// 共有の更新・取り消しの通信の期限(添削ごとの中断とは別。通信が返らなくてもログアウトを終えられるように)
const AUTH_REQUEST_TIMEOUT_MS = 60 * 1000;
const credentialsPath = (dir) => path.join(dir, 'siwc-credentials.json');
const hostPath = (dir) => path.join(dir, 'siwc-host.json');
// 最初の案内を出した印。登録の控え(siwc-host.json)とは分ける(控えを読み直して書き戻すと、別のプロセスの登録の更新を
// 巻き戻したり、読めなかった控えを印だけで置き換えたりしうるため)
const welcomePath = (dir) => path.join(dir, 'siwc-welcome.json');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// 一時ファイルに書いてから置き換える(途中で止まっても壊れたファイルを残さない)。Unix では所有者だけが読める権限にする。
// Windows では mode が効かないので、利用者のフォルダー(ほかの一般の利用者は読めない)の権限に頼る(D9)
function writePrivate(file, data) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    throw storageFailed();
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* noop */ }
  }
}

// 保存先に書けるかを、ほかのファイルに触れずに確かめる(書けなければ storageFailed)
function checkWritable(dir) {
  // 控えの名前がファイル以外(フォルダーなど)なら、あとで置き換えられない
  /** @type {fs.Stats|null} */
  let hostStat = null;
  try { hostStat = fs.statSync(hostPath(dir)); } catch { /* なければ作れる */ }
  if (hostStat && !hostStat.isFile()) throw storageFailed();
  const probe = path.join(dir, `.write-check.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  writePrivate(probe, {});
  removeFile(probe);
}

function removeFile(file) {
  try { fs.rmSync(file, { force: true }); } catch { throw storageFailed(); }
}

// PC ごとに変わらない ID(ext_agent_host_id)と、発行されたクライアント ID・そのアカウント(sub)。最初のログインの前に作って保存する
function readHost(dir) {
  return readJson(hostPath(dir)) || {};
}

function hostId(dir) {
  const host = readHost(dir);
  if (typeof host.ext_agent_host_id === 'string' && /^urn:uuid:[0-9a-f-]{36}$/.test(host.ext_agent_host_id)) return host.ext_agent_host_id;
  const id = `urn:uuid:${crypto.randomUUID()}`;
  writePrivate(hostPath(dir), { ...host, ext_agent_host_id: id, created_at: new Date().toISOString() });
  return id;
}

function updateHost(dir, values) {
  writePrivate(hostPath(dir), { ...readHost(dir), ...values });
}

function readCredentials(dir) {
  const saved = readJson(credentialsPath(dir));
  return saved && typeof saved.access_token === 'string' && typeof saved.client_id === 'string' ? saved : null;
}

// 発行されたクライアント ID は、ログインしている間のログインし直しでだけ使い回す(ログインしていなければ login が登録を消す)
// 登録の控え(siwc-host.json)に client_id の項目があればそれを正とする(null は「登録を消した」)。なければトークンのファイルから読む
function savedClientId(dir) {
  const host = readHost(dir);
  const id = 'client_id' in host ? host.client_id : readJson(credentialsPath(dir))?.client_id;
  return typeof id === 'string' && id ? id : null;
}

// ログアウト・打ち切りの更新エラーのたびに進める番号。古い更新・ログインが、消したあとにトークンを書き戻さないようにする
const generations = new Map();
const generationOf = (dir) => generations.get(dir) || 0;
function bumpGeneration(dir) { generations.set(dir, generationOf(dir) + 1); }
// ログアウトの途中の保存先。終わるまでトークンを使わせず、更新も始めさせない
const loggingOut = new Map();

function clearTokens(dir) {
  bumpGeneration(dir);
  // クライアント ID が登録の控えにまだなければ、消す前に写す
  const clientId = savedClientId(dir);
  if (clientId && !('client_id' in readHost(dir))) updateHost(dir, { client_id: clientId });
  removeFile(credentialsPath(dir));
}

// 画面へ返すのは、ログインしているか(プランの利用の許可つきで)・ログイン中か・前のログインの失敗の種類だけ(トークン・メールは返さない)
function status(options = {}) {
  const dir = options.dir || storeDir();
  const saved = readCredentials(dir);
  return {
    enabled: siwcEnabled(options.env),
    signedIn: Boolean(saved && hasPlanScope(saved.scopes)),
    loginInProgress: Boolean(logins.get(dir)),
    lastLoginError: lastLoginErrors.get(dir) || null,
    welcomeShown: readJson(welcomePath(dir))?.shown === true,
  };
}

// ログアウトで取り消す更新トークンを保存しているか(プランの許可の有無は問わない。logout はこれがあれば取り消しの通信をする)
function savedLogin(options = {}) {
  return typeof readCredentials(options.dir || storeDir())?.refresh_token === 'string';
}

// ログインの控えのファイルがあるか(壊れていて更新トークンを読めないものも含む。logout はどちらも消す)
function savedCredentialsFile(options = {}) {
  return fs.existsSync(credentialsPath(options.dir || storeDir()));
}

// 初めてログインしたあとに一度だけ出す案内を出したことを、この PC の保存先(siwc-welcome.json)に覚える。
// ブラウザーの保存領域だと、別のブラウザー・ポートで開くとまた出ていた。
// ログアウト・別のアカウントでのログインでは消さない(公式の決まりは「最初のサインインのあと」)
function markWelcomeShown(options = {}) {
  writePrivate(welcomePath(options.dir || storeDir()), { shown: true }); // 使わない日時は残さない
}

function hasPlanScope(scopes) {
  return Array.isArray(scopes) && scopes.includes(PLAN_SCOPE);
}

// ---- 通信 ----

// リダイレクトには従わない(固定の送り先から別の場所へ、指示文・更新トークンを持ち出させない)
// つなぐ前に、送り先が通信先の台帳にあるかを関所(lib/net/outbound.js)で確かめる(差し替えた fetchFn でも同じ)
async function send(fetchFn, url, init) {
  try { checkConnect(url, 'siwc'); } catch {
    throw siwcError('PROVIDER_ERROR', '決められた送信先以外には接続できません。', { type: 'blocked' });
  }
  let response;
  try { response = await fetchFn(url, { ...init, redirect: 'error' }); } catch (error) { throw networkError(error); }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel?.().catch(() => {});
    throw siwcError('PROVIDER_ERROR', 'OpenAIから想定外の応答が返されました。もう一度実行してください。', { status: response.status, type: 'redirect' });
  }
  return response;
}

// 応答の本文から、エラーの種類だけを読む(本文そのものは使わない)
async function errorInfo(response) {
  /** @type {any} */
  let body = null;
  try { body = await response.json(); } catch { /* 本文が JSON でない */ }
  const error = body?.error && typeof body.error === 'object' ? body.error : null;
  // OAuth のエラーは { error: 'invalid_grant' }(文字列)、API のエラーは { error: { code, type, param } }
  const type = [typeof body?.error === 'string' ? body.error : null, error?.code, error?.type, body?.detail?.code]
    .find((value) => typeof value === 'string' && KNOWN_TYPES.has(value)) || null;
  return { status: response.status, type, paramIsModel: error?.param === 'model' };
}

function postForm(fetchFn, url, form, signal) {
  return send(fetchFn, url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form), signal });
}

// onResponse は、HTTP の状態と見出しが届いたときに呼ぶ(応答の始まりの期限を止めるため)
async function getJson(fetchFn, url, signal, headers = {}, onResponse = () => {}) {
  const response = await send(fetchFn, url, { headers: { Accept: 'application/json', ...headers }, signal });
  onResponse();
  if (!response.ok) throw classifyHttpError(await errorInfo(response), 'OpenAIの情報を読み込めませんでした。もう一度実行してください。');
  try { return await response.json(); } catch { throw siwcError('PROVIDER_ERROR', 'OpenAIの応答を読み取れませんでした。もう一度実行してください。'); }
}

// 中断の合図が来たら、待っている Promise を捨てて ABORTED にする(共有の処理そのものは止めない)
function raceAbort(promise, signal) {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const detach = onAbort(signal, () => reject(abortedError()));
    promise.then((value) => { detach(); resolve(value); }, (error) => { detach(); reject(error); });
  });
}

// ---- ID トークンの検証(署名・発行者・宛先・期限・nonce) ----

async function verifyIdToken(idToken, clientId, nonce, { fetchFn, now, signal }) {
  const invalid = () => siwcError('LOGIN_FAILED', 'ログインを確認できませんでした。もう一度ログインしてください。', { type: 'invalid_id_token' });
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw invalid();
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { throw invalid(); }
  if (header.alg !== 'RS256') throw invalid();
  const discovery = await getJson(fetchFn, DISCOVERY_URL, signal);
  // 発見の情報は、取りに行った発行者のものだけを使う(別の発行者を名乗る情報で、その鍵や iss を通さない)
  if (discovery.issuer !== AUTH_BASE) throw invalid();
  if (typeof discovery.jwks_uri !== 'string' || !discovery.jwks_uri.startsWith(`${AUTH_BASE}/`)) throw invalid();
  const jwks = await getJson(fetchFn, discovery.jwks_uri, signal);
  const jwk = (jwks.keys || []).find((key) => key.kid === header.kid);
  if (!jwk) throw invalid();
  let valid = false;
  try {
    valid = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  } catch { valid = false; }
  if (!valid) throw invalid();
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.iss !== discovery.issuer || !audience.includes(clientId) || !(payload.exp * 1000 > now()) || payload.nonce !== nonce
    || typeof payload.sub !== 'string' || !payload.sub) throw invalid();
  // nbf(使い始めてよい時刻)があれば、その後だけ受ける。PC の時計の少しの遅れでログインできなくならないよう5分の幅を持たせる
  if (payload.nbf !== undefined && !(typeof payload.nbf === 'number' && payload.nbf * 1000 <= now() + ID_TOKEN_CLOCK_SKEW_MS)) throw invalid();
  return payload;
}

// ---- ログイン ----

const logins = new Map();
const lastLoginErrors = new Map();

// 進行中のログインをやめる(画面の「やめる」)。保存したトークンには触れない。やめるログインがなければ false
function cancelLogin(options = {}) {
  const entry = logins.get(options.dir || storeDir());
  if (!entry) return false;
  entry.controller.cancelled = true;
  entry.controller.abort();
  return true;
}

// ブラウザーで ChatGPT にログインしてもらい、トークンを保存する。保存先ごとに同時に1つだけ。
// openBrowser(url) は既定のブラウザーで開く関数(openAuthorizeUrl)
function login(options = {}) {
  const dir = options.dir || storeDir();
  if (logins.get(dir)) return logins.get(dir).promise;
  // ログアウトの途中は始めない(終わったあとのログアウトが、新しいトークンを消してしまうため)
  if (loggingOut.has(dir)) return Promise.reject(siwcError('LOGIN_FAILED', 'ログアウトの処理中です。処理が終わってから、もう一度ログインしてください。', { type: 'signed_out' }));
  lastLoginErrors.delete(dir);
  const controller = new AbortController();
  const entry = { controller };
  entry.promise = runLogin({ ...options, dir }, controller)
    .catch((error) => { lastLoginErrors.set(dir, error.code || 'LOGIN_FAILED'); throw error; })
    .finally(() => { if (logins.get(dir) === entry) logins.delete(dir); });
  logins.set(dir, entry);
  return entry.promise;
}

async function runLogin(options, controller) {
  const { dir } = options;
  const fetchFn = options.fetchFn || fetch;
  const now = options.now || Date.now;
  const generation = generationOf(dir);
  // 期限・中断・ログアウトのどれでも、検証と保存の途中まで止める
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || LOGIN_TIMEOUT_MS);
  const detach = onAbort(options.signal, () => controller.abort());
  const signal = controller.signal;
  const stopped = () => (options.signal?.aborted ? abortedError()
    : controller.cancelled ? siwcError('LOGIN_CANCELLED', 'ログインを中止しました。')
    : generationOf(dir) !== generation ? siwcError('LOGIN_FAILED', 'ログインは取り消されました。', { type: 'signed_out' })
      : siwcError('LOGIN_TIMEOUT', '制限時間内にログインが完了しませんでした。'));
  const check = () => { if (signal.aborted || generationOf(dir) !== generation) throw stopped(); };
  try {
    // トークンのファイルがなければ(ログインしていなければ)、前の登録を使わず登録からやり直す。前の登録が別のアカウント・
    // ワークスペースのものだと、OpenAI のログインの画面で断られてアプリに戻らず、別のアカウントで入れなくなるため。
    // PC ごとの ID も新しくする(前の登録と結び付いている場合に備える)。控えは新しい登録が発行されるまで書き換えない
    // (失敗した試行や、別のプロセスの進行中のログインの登録を消さないため)。ファイルはあるが読めないときは、前の登録を使う
    const fresh = !fs.existsSync(credentialsPath(dir));
    // PC ごとの ID は受け取り口を開く前に決める(保存できなければ、口を開かずに止める)
    // 登録からやり直すときは控えに書かないので、書けるかを別の一時のファイルで確かめる
    if (fresh) checkWritable(dir);
    const hostIdValue = fresh ? `urn:uuid:${crypto.randomUUID()}` : hostId(dir);
    const host = fresh ? {} : readHost(dir);
    const existingClientId = fresh ? null : savedClientId(dir);
    const state = crypto.randomBytes(32).toString('base64url');
    const nonce = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

    const { server, port, result } = await listenForCallback(options.port ?? CALLBACK_PORT, state, signal);
    let callback;
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    try {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: existingClientId || FIRST_CLIENT_ID,
        redirect_uri: redirectUri,
        scope: SCOPES,
        resource: RESOURCE,
        state,
        nonce,
        code_challenge_method: 'S256',
        code_challenge: challenge,
        ext_agent_host_id: hostIdValue,
      });
      if (!existingClientId) params.set('agent_name_hint', APP_NAME);
      // 2回目以降も id_token_hint は付けない(URL はブラウザーを開くコマンドの引数に載るので、署名済みの ID トークンを
      // プロセスの記録に残さない。アカウントは交換のあとに sub で照らす)
      // 受け取り口を開く間に取り消されていたら、ブラウザーを開かない。開く処理が返らなくても、期限・取り消しで止める
      check();
      const opening = Promise.resolve().then(() => options.openBrowser(`${AUTHORIZE_URL}?${params}`));
      opening.catch(() => {});
      await raceAbort(opening, signal);
      callback = await result;
    } catch (error) {
      if (signal.aborted) throw stopped();
      throw error;
    } finally {
      server.close();
    }
    check();
    if (callback.error) {
      throw siwcError(callback.error === 'access_denied' ? 'LOGIN_DECLINED' : 'LOGIN_FAILED',
        callback.error === 'access_denied' ? 'ChatGPTのプランの使用が許可されませんでした。' : 'ChatGPTへのログインが完了しませんでした。',
        { type: callback.error });
    }
    const clientId = existingClientId || callback.client_id;
    if (!clientId || typeof callback.code !== 'string') throw siwcError('LOGIN_FAILED', 'ChatGPTへのログインが完了しませんでした。', { type: 'missing_client_id' });
    if (existingClientId && callback.client_id && callback.client_id !== existingClientId) throw siwcError('LOGIN_FAILED', 'ChatGPTへのログインが完了しませんでした。', { type: 'client_id_mismatch' });
    // 発行されたクライアント ID は、使った PC ごとの ID と組で、このあとの交換が失敗しても控えに残す
    // (ログインしていないときの次のログインは登録からやり直す)
    if (!existingClientId) {
      // 待つ間に別のプロセスがログインを終えていたら、その登録とトークンの組を上書きしない(プロセスをまたぐ鍵は持たない)
      if (fresh && fs.existsSync(credentialsPath(dir))) {
        throw siwcError('LOGIN_FAILED', 'ほかの画面でChatGPTへのログインが完了しました。', { type: 'concurrent_login' });
      }
      updateHost(dir, { client_id: clientId, sub: null, ext_agent_host_id: hostIdValue });
    }

    const response = await postForm(fetchFn, TOKEN_URL, { grant_type: 'authorization_code', client_id: clientId, code: callback.code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE }, signal)
      .catch((error) => { if (signal.aborted) throw stopped(); throw error; });
    if (!response.ok) throw classifyLoginError(await errorInfo(response));
    const tokens = await response.json().catch(() => ({}));
    if (typeof tokens.access_token !== 'string' || typeof tokens.refresh_token !== 'string') throw siwcError('LOGIN_FAILED', 'ChatGPTへのログインが完了しませんでした。', { type: 'missing_token' });
    const identity = await verifyIdToken(tokens.id_token, clientId, nonce, { fetchFn, now, signal })
      .catch((error) => { if (signal.aborted) throw stopped(); throw error; });
    // 登録したアカウントと違うアカウントでは使わない。登録を消し、次のログインは登録からやり直す
    if (host.sub && host.sub !== identity.sub) {
      // 前のアカウントのトークンも残さない(残すと、この失敗のあとも前のアカウントで送ってしまう)
      clearTokens(dir);
      updateHost(dir, { client_id: null, sub: null });
      throw siwcError('LOGIN_FAILED', '前にログインしたChatGPTアカウントと一致しません。もう一度ログインしてください。', { type: 'account_mismatch' });
    }
    // 許可はトークンの応答の scope だけで決める(受け取り口に届いた値で補わない)
    const scopes = typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : [];
    if (!hasPlanScope(scopes)) throw siwcError('LOGIN_DECLINED', 'ChatGPTのプランの使用が許可されませんでした。', { type: 'scope_not_granted' });
    check();
    // ログインの前に始まった更新の結果で、新しいトークンを上書きさせない
    bumpGeneration(dir);
    updateHost(dir, { client_id: clientId, sub: identity.sub, ext_agent_host_id: hostIdValue });
    saveTokens(dir, { client_id: clientId }, tokens, scopes, now);
    return status({ dir, env: options.env });
  } finally {
    clearTimeout(timer);
    detach();
  }
}

function classifyLoginError(info) {
  // コードの交換を断られた: 無料プランのアカウントでは、許可の画面のあとここで断られる。画面は有料プランを案内する
  if (info.type === 'invalid_grant') return siwcError('LOGIN_REJECTED', 'ChatGPTへのログインが拒否されました。', info);
  return siwcError('LOGIN_FAILED', 'ChatGPTへのログインが完了しませんでした。', info);
}

function saveTokens(dir, base, tokens, scopes, now) {
  writePrivate(credentialsPath(dir), {
    client_id: base.client_id,
    id_token: typeof tokens.id_token === 'string' ? tokens.id_token : base.id_token || null,
    access_token: tokens.access_token,
    refresh_token: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : base.refresh_token,
    expires_at: now() + (Number(tokens.expires_in) > 0 ? Number(tokens.expires_in) : 3600) * 1000,
    scopes,
    saved_at: new Date(now()).toISOString(),
  });
}

// 127.0.0.1 の受け取り口。state が合う /auth/callback の1回だけを受け取る。中断の合図(期限・取り消し)で待つのをやめる
function listenForCallback(port, state, signal) {
  return new Promise((resolveListen, rejectListen) => {
    let settle;
    const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    result.catch(() => {});
    let done = false;
    let detach = () => {};
    const finish = (fn, value) => { if (done) return; done = true; detach(); fn(value); };
    const server = http.createServer((request, response) => {
      /** @type {URL|null} */
      let url = null;
      try { url = new URL(request.url || '', 'http://127.0.0.1'); } catch { /* 読めない要求は捨てる */ }
      if (!url || request.method !== 'GET' || url.pathname !== CALLBACK_PATH || url.searchParams.get('state') !== state || done) {
        response.writeHead(url ? 404 : 400, { 'Content-Type': 'text/plain; charset=utf-8' }).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; form-action 'none'; frame-ancestors 'none'" });
      response.end(`<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title><p>ブラウザーでの操作は完了しました。このページを閉じて、${APP_NAME}の画面に戻ってください。</p>`);
      finish(settle.resolve, Object.fromEntries(url.searchParams));
    });
    server.on('clientError', (_error, socket) => { try { socket.destroy(); } catch { /* noop */ } });
    server.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
      if (server.listening) return;
      rejectListen(error.code === 'EADDRINUSE'
        ? siwcError('LOGIN_PORT_BUSY', 'ログインの受け取りに使う番号を、ほかのアプリが使っています。', { type: 'EADDRINUSE' })
        : siwcError('LOGIN_FAILED', 'ログインの受け取りを始められませんでした。'));
    });
    server.listen(port, '127.0.0.1', () => {
      detach = onAbort(signal, () => finish(settle.reject, abortedError()));
      resolveListen({ server, port: /** @type {import('node:net').AddressInfo} */ (server.address()).port, result });
    });
  });
}

// URL を既定のブラウザーで開く。シェルを通さず引数の配列で渡す
// (lib/launch/node-launch.js の openBrowser と同じ起動の仕方。あちらはアプリ自身の URL しか開かない)
function openInDefaultBrowser(url, options, failure) {
  // 開くのは通信先の台帳のブラウザーで開くページだけ(lib/net/outbound.js)
  try { checkBrowser(url); } catch { return Promise.reject(failure('blocked')); }
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && platform !== 'darwin') return Promise.reject(failure('unsupported_platform'));
  const [executable, args] = platform === 'darwin'
    ? ['/usr/bin/open', [url]]
    : [path.join(process.env.SystemRoot || String.raw`C:\Windows`, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]];
  return new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    const child = (options.spawn || spawn)(executable, args, { shell: false, windowsHide: true, stdio: 'ignore' });
    child.once('error', () => reject(failure('spawn_failed')));
    child.once('exit', (code) => (code === 0 ? resolve() : reject(failure('open_failed'))));
  });
}

// ログインの URL を既定のブラウザーで開く。開くのは AUTHORIZE_URL で始まる URL だけ
function openAuthorizeUrl(url, options = {}) {
  const failure = (type) => siwcError('LOGIN_FAILED', 'ログインのページを開けませんでした。', { type });
  if (!String(url).startsWith(`${AUTHORIZE_URL}?`) || !/^[A-Za-z0-9:/?&=%._~+-]+$/.test(url)) {
    return Promise.reject(failure('invalid_url'));
  }
  return openInDefaultBrowser(url, options, failure);
}

// 使用量の設定のページを既定のブラウザーで開く(ログインしたブラウザーと同じにし、もう一度ログインさせないため。
// 画面のリンクのままだと、アプリの窓のブラウザーで開く)。開くのは決まった1つの URL だけ
function openUsagePage(options = {}) {
  return openInDefaultBrowser(USAGE_URL, options, (type) => siwcError('OPEN_FAILED', '使用量のページを開けませんでした。', { type }));
}

// ---- トークンの更新 ----

const refreshesInFlight = new Map();
// 期限が近ければ更新して、使えるアクセストークンを返す。プランの利用の許可がないトークンは使わない。
// 同時の更新は1つにまとめる(更新トークンは使うたびに替わるため)。中断の合図で、この呼び出しだけ待つのをやめる
async function accessToken(options = {}) {
  const dir = options.dir || storeDir();
  const now = options.now || Date.now;
  if (loggingOut.has(dir)) throw notSignedIn({ type: 'signed_out' });
  const saved = readCredentials(dir);
  if (!saved || !hasPlanScope(saved.scopes)) throw notSignedIn();
  if (!options.forceRefresh && saved.expires_at - REFRESH_MARGIN_MS > now()) return saved.access_token;
  let pending = refreshesInFlight.get(dir);
  if (!pending) {
    pending = refreshTokens(dir, saved, options).finally(() => refreshesInFlight.delete(dir));
    refreshesInFlight.set(dir, pending);
  }
  return raceAbort(pending, options.signal);
}

const TERMINAL_REFRESH_ERRORS = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

async function refreshTokens(dir, saved, options) {
  const fetchFn = options.fetchFn || fetch;
  const now = options.now || Date.now;
  const generation = generationOf(dir);
  // 同じ保存先を使う別のアプリ(別のプロセス)が先に更新していたら、その結果を使う
  const latest = readCredentials(dir);
  if (latest && latest.refresh_token !== saved.refresh_token && hasPlanScope(latest.scopes) && latest.expires_at - REFRESH_MARGIN_MS > now()) return latest.access_token;
  const base = latest || saved;
  const response = await postForm(fetchFn, TOKEN_URL, { grant_type: 'refresh_token', client_id: base.client_id, refresh_token: base.refresh_token, resource: RESOURCE }, AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS));
  if (!response.ok && generationOf(dir) !== generation) throw notSignedIn({ type: 'signed_out' });
  if (!response.ok) {
    const info = await errorInfo(response);
    if (TERMINAL_REFRESH_ERRORS.has(info.type)) {
      // 送ったあとに別のプロセスが更新していたら、消さずにそちらを使う
      const current = readCredentials(dir);
      if (current && current.refresh_token !== base.refresh_token && hasPlanScope(current.scopes)) return current.access_token;
      // ログインし直すしかない失敗では、トークンを消す(クライアント ID は残す)
      clearTokens(dir);
      throw notSignedIn(info);
    }
    throw siwcError('PROVIDER_ERROR', 'ChatGPTのログイン情報を更新できませんでした。もう一度実行してください。', info);
  }
  const tokens = await response.json().catch(() => ({}));
  if (typeof tokens.access_token !== 'string') throw siwcError('PROVIDER_ERROR', 'ChatGPTのログイン情報を更新できませんでした。もう一度実行してください。', { type: 'missing_token' });
  // scope の項目がないときだけ前の許可を引き継ぐ(空の文字列・文字列でない値は「許可なし」)
  const scopes = !Object.hasOwn(tokens, 'scope') ? base.scopes
    : typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : [];
  if (generationOf(dir) !== generation || !hasPlanScope(scopes)) {
    // 待っている間にログアウトした・許可が外れた: 新しいトークンは保存せず、新しい更新トークンを取り消しておく
    revokeRefreshToken(fetchFn, tokens.refresh_token, base.client_id).catch(() => {});
    if (generationOf(dir) !== generation) throw notSignedIn({ type: 'signed_out' });
    clearTokens(dir);
    throw notSignedIn({ type: 'scope_not_granted' });
  }
  saveTokens(dir, base, tokens, scopes, now);
  return tokens.access_token;
}

function notSignedIn(info = {}) {
  return siwcError('NOT_LOGGED_IN', 'ChatGPTにログインしていません。ログインしてから、もう一度実行してください。', info);
}

// ---- ログアウト ----

// 進行中のログインを取り消し、更新の結果も保存させない。更新トークンを取り消してから、保存したトークンを消す。
// 取り消しに失敗してもトークンは消す。revokeTimeoutMs で取り消しの通信の期限を短くできる(裏で片付けるときに、
// 通信が返らないままプロセスの終わりを長く引き止めないため)
// 同じ保存先のログアウトは1つにまとめる(先に終わった方が印を消して、ほかのログアウトの途中にログインが通らないように)
function logout(options = {}) {
  const dir = options.dir || storeDir();
  if (loggingOut.has(dir)) return loggingOut.get(dir);
  const pending = runLogout(dir, options).finally(() => loggingOut.delete(dir));
  loggingOut.set(dir, pending);
  return pending;
}

async function runLogout(dir, options) {
  const fetchFn = options.fetchFn || fetch;
  bumpGeneration(dir);
  // 進行中のログインを取り消し、終わるのを待つ(終わる前に消すと、そのあとに保存されることがあるため)
  const login = logins.get(dir);
  if (login) {
    login.controller.abort();
    await login.promise.catch(() => {});
  }
  // 進行中の更新が終わるのを待つ(期限つき。結果は保存されず、新しい更新トークンは更新の側で取り消す)
  const pending = refreshesInFlight.get(dir);
  if (pending) await raceAbort(pending, AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS)).catch(() => {});
  const saved = readCredentials(dir);
  let revoked = false;
  if (saved?.refresh_token) {
    const timeoutMs = Math.min(AUTH_REQUEST_TIMEOUT_MS, Number(options.revokeTimeoutMs) > 0 ? Number(options.revokeTimeoutMs) : AUTH_REQUEST_TIMEOUT_MS);
    try { revoked = await revokeRefreshToken(fetchFn, saved.refresh_token, saved.client_id, timeoutMs); } catch { /* 取り消せなくても消す */ }
  }
  clearTokens(dir);
  // 印はまだ消していないので、status の loginInProgress などは今の状態を返す
  return { ...status({ dir, env: options.env }), revoked };
}

async function revokeRefreshToken(fetchFn, token, clientId, timeoutMs = AUTH_REQUEST_TIMEOUT_MS) {
  if (typeof token !== 'string' || !token) return false;
  const signal = AbortSignal.timeout(timeoutMs);
  const discovery = await getJson(fetchFn, DISCOVERY_URL, signal);
  if (typeof discovery.revocation_endpoint !== 'string' || !discovery.revocation_endpoint.startsWith(`${AUTH_BASE}/`)) return false;
  const response = await postForm(fetchFn, discovery.revocation_endpoint, { token, token_type_hint: 'refresh_token', client_id: clientId }, signal);
  return response.ok;
}

// ---- モデルの一覧 ----

async function listModels(options = {}) {
  return fetchModelList(options, await accessToken(options));
}

async function fetchModelList(options, token, onResponse) {
  const fetchFn = options.fetchFn || fetch;
  const body = await getJson(fetchFn, `${API_BASE}/models`, options.signal, { Authorization: `Bearer ${token}` }, onResponse);
  // 正しい空の一覧({ models: [] })と区別し、形の崩れた応答は取れなかったものとして扱う
  if (!Array.isArray(body?.models)) throw siwcError('PROVIDER_ERROR', 'OpenAIの応答を読み取れませんでした。もう一度実行してください。');
  return body.models.filter((model) => model?.visibility === 'list' && isModelName(model.slug))
    .map((model) => ({ slug: model.slug, displayName: typeof model.display_name === 'string' ? model.display_name : model.slug }));
}

// ---- 添削 ----

// 戻り値は lib/ai/ai.js の runAiReview と同じ { findings, groups, meta }
async function runSiwcReview(prompt, options = {}) {
  throwIfAborted(options.signal);
  const timing = passTiming(options.timeoutMs);
  const { candidates, listed } = await siwcModels({ ...options, ...timing });
  // 確かめた候補の外から自動で選んだ版。新しい版の仕様の違い(受け付けない指定・出力の形)で
  // 添削全体が止まらないよう、この版だけは、添削の要求を断られた・出力を読めなかったときも次の候補へ進む
  const untested = listed && !PREFERRED_MODELS.includes(candidates[0]) ? candidates[0] : null;
  /** @type {Error|null} */
  let untestedError = null;
  const attempt = async (/** @type {string|null} */ model, /** @type {string[]} */ tried) => {
    try {
      const done = await invokeResponses(prompt, { ...options, ...timing, model, tried, listed });
      return { result: done, output: extractOutput(done.output) };
    } catch (error) {
      if (model && model === untested && (error?.code === 'PARSE_FAILED' || REJECTED_BY_MODEL.has(error))) {
        untestedError = error;
        throw aiError('MODEL_UNAVAILABLE', 'ChatGPTのプランでは、AI添削のモデルを使用できませんでした。');
      }
      throw error;
    }
  };
  // 候補もどれも使えなければ、AI添削が動かないことを避けるため、一覧からほかの版・系統を選び直す(画面に知らせが出る)。
  // 選び直す先も見つからなかったときは、自動の版が断った理由のほうが手がかりになる
  let settled;
  try {
    settled = await withModelFallback(candidates, attempt, options.signal);
  } catch (error) {
    if (untestedError && error?.code === 'MODEL_UNAVAILABLE') throw untestedError;
    throw error;
  }
  const { value: { result, output }, fallbackFrom } = settled;
  return withFallbackMeta({
    ...output,
    meta: { provider: 'siwc', model: result.model, costUsd: null, durationMs: result.durationMs },
  }, fallbackFrom);
}

// 添削の要求そのものが断られた・流れの中で失敗したエラー(トークンの更新・送り先の関所などの失敗は入れない)
const REJECTED_BY_MODEL = new WeakSet();

// 1回の要求の見張り。回の時間切れ・応答の始まりの期限・中断で止め、理由に合うエラーにする
function watchRequest(options) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  /** @type {string|null} */
  let reason = null;
  const timer = setTimeout(() => { reason = 'timeout'; controller.abort(); }, remainingMs(options, timeoutMs));
  // 要求ごとに、モデルの一覧・トークンの更新・添削の要求の応答の始まりまでを、まとめてこの期限で見る(届いたら止める)
  const startTimer = setTimeout(() => { reason = reason || 'stalled'; controller.abort(); }, options.responseStartTimeoutMs || RESPONSE_START_TIMEOUT_MS);
  const detach = onAbort(options.signal, () => { reason = 'aborted'; controller.abort(); });
  return {
    signal: controller.signal,
    reason: () => reason,
    started: () => clearTimeout(startTimer),
    failed: (error) => {
      if (reason === 'aborted') return abortedError();
      if (reason === 'timeout') return aiError('TIMEOUT', `AIの応答が${Math.round(timeoutMs / 1000)}秒以内に返りませんでした。`);
      if (reason === 'stalled') return siwcError('NETWORK', 'OpenAIに接続できませんでした。通信状態を確認してください。', { type: 'network' });
      return error;
    },
    close: () => {
      clearTimeout(timer);
      clearTimeout(startTimer);
      detach();
    },
  };
}

// model が null のときは、アカウントで使えるモデルの一覧(取ってあれば listed。取れていなければ取り直す)から、使えなかったモデル(tried)を除いて選ぶ
async function invokeResponses(prompt, options) {
  const fetchFn = options.fetchFn || fetch;
  const startedAt = options.startedAt ?? Date.now();
  const watch = watchRequest(options);
  const inner = { ...options, signal: watch.signal };
  try {
    const model = options.model || chooseListedModel(options.listed || (await listModels(inner)).map((item) => item.slug), options.tried || []);
    if (!model) throw siwcError('MODEL_UNAVAILABLE', 'ChatGPTのプランで使用できるモデルが見つかりませんでした。');
    let token = await accessToken(inner);
    const body = JSON.stringify({
      model,
      instructions: INSTRUCTIONS,
      input: [{ role: 'user', content: prompt }],
      reasoning: { effort: REASONING_EFFORT },
      text: { format: { type: 'json_schema', name: 'findings', schema: FINDINGS_SCHEMA, strict: true } },
      store: false,
      stream: true,
    });
    const post = () => send(fetchFn, `${API_BASE}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body,
      signal: watch.signal,
    });
    let response = await post();
    // 期限の前に無効になったトークン: 1回だけ更新してやり直す
    if (response.status === 401) {
      await response.body?.cancel?.().catch(() => {});
      token = await accessToken({ ...inner, forceRefresh: true });
      response = await post();
    }
    watch.started();
    if (!response.ok) {
      const error = classifyHttpError(await errorInfo(response));
      if (error.code === 'PROVIDER_ERROR' && response.status >= 400 && response.status < 500) REJECTED_BY_MODEL.add(error);
      throw error;
    }
    const streamed = await readStream(response, watch.signal).catch((error) => {
      if (error?.code === 'PROVIDER_ERROR') REJECTED_BY_MODEL.add(error);
      throw error;
    });
    return { ...streamed, model: streamed.model || model, durationMs: Date.now() - startedAt };
  } catch (error) {
    throw watch.failed(error);
  } finally {
    watch.close();
  }
}

// HTTP のエラーを、画面が案内を選ぶコードに分ける(公式の errors-and-recovery)
function classifyHttpError(info, fallbackMessage = 'OpenAIからエラーが返されました。もう一度実行してください。') {
  const type = info.type || '';
  if (type === 'subscription_sharing_usage_limit_exceeded' || type === 'rate_limit_exceeded' || info.status === 429) {
    // アプリごとの上限でも返るので、プラン全体を使い切ったとは書かない。戻る時刻はこの応答から決めない(公式)。retryAt は付けない
    return siwcError('USAGE_LIMIT', 'このアプリでのAI添削の利用上限に達しました。', info);
  }
  if (type === 'subscription_sharing_invalid_user' || info.status === 401) return notSignedIn(info);
  if (type === 'subscription_sharing_user_not_eligible') return siwcError('NOT_ELIGIBLE', 'ログイン中のChatGPTアカウントでは、AI添削を使用できません。', info);
  if (type === 'model_not_found' || info.paramIsModel) {
    return siwcError('MODEL_UNAVAILABLE', 'ChatGPTのプランでは、AI添削のモデルを使用できませんでした。', info);
  }
  if (info.status === 503 || type === 'subscription_sharing_usage_unavailable' || type === 'subscription_sharing_user_unavailable') {
    return siwcError('SERVICE_UNAVAILABLE', 'ChatGPTのプランを一時的に使用できません。時間をおいて、もう一度実行してください。', info);
  }
  return siwcError('PROVIDER_ERROR', fallbackMessage, info);
}

// 応答の流れの上限。指摘の JSON と途中のイベントはこれよりずっと小さい。届き続ける流れでメモリーを使い切らないため
const MAX_STREAM_BYTES = 32 * 1024 * 1024;

// サーバーからのイベントの流れ(SSE)を読み、response.completed を受け取ったら読むのをやめて結果にする
async function readStream(response, signal) {
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let model = null;
  let completed = false;
  /** @type {import('../common').AiError|null} */
  let failure = null;
  const handle = (block) => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') text += event.delta;
    else if (event.type === 'response.completed') { completed = true; model = typeof event.response?.model === 'string' ? event.response.model : model; }
    else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
      const error = event.response?.error || event.error || event;
      const type = [error?.code, error?.type].find((value) => typeof value === 'string' && KNOWN_TYPES.has(value)) || event.type;
      failure = classifyHttpError({ status: null, type });
    }
  };
  if (!response.body) throw siwcError('PROVIDER_ERROR', 'OpenAIの応答が途中で切れました。もう一度実行してください。', { type: 'stream_incomplete' });
  const reader = response.body.getReader();
  let received = 0;
  let scanned = 0;
  try {
    while (!completed && !failure) {
      throwIfAborted(signal);
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_STREAM_BYTES) throw siwcError('PROVIDER_ERROR', 'OpenAIの応答が大きすぎるため、受信を中止しました。もう一度実行してください。', { type: 'stream_too_large' });
      buffer += decoder.decode(value, { stream: true });
      // 区切り(空行)は、前に探し終えた所の少し手前から探す(届くたびに全体を探し直すと、長い区切りのない流れで2乗の時間になる)
      while (!completed && !failure) {
        const separator = /\r?\n\r?\n/g;
        separator.lastIndex = Math.max(0, scanned - 3);
        const found = separator.exec(buffer);
        if (!found) { scanned = buffer.length; break; }
        const block = buffer.slice(0, found.index);
        buffer = buffer.slice(found.index + found[0].length);
        scanned = 0;
        handle(block);
      }
    }
    if (!completed && !failure) {
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer);
    }
  } catch (error) {
    if (error?.code) throw error;
    throw networkError(error);
  } finally {
    // 完了・失敗を受け取ったら、残りの流れは読まずに閉じる
    reader.cancel().catch(() => {});
  }
  if (failure) throw failure;
  if (!completed) throw siwcError('PROVIDER_ERROR', 'OpenAIの応答が途中で切れました。もう一度実行してください。', { type: 'stream_incomplete' });
  return { output: text, model };
}

module.exports = {
  runSiwcReview, login, cancelLogin, logout, status, savedLogin, savedCredentialsFile, markWelcomeShown, listModels, accessToken, siwcEnabled, useCodexCli, openAuthorizeUrl, openUsagePage,
  CALLBACK_PORT,
  // テスト用
  _internal: { classifyHttpError, readStream, send, openInDefaultBrowser, storeDir, credentialsPath, hostPath, welcomePath, AUTHORIZE_URL, TOKEN_URL, DISCOVERY_URL, API_BASE, INSTRUCTIONS, MAX_STREAM_BYTES },
};
