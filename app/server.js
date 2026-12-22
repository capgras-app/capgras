'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { DEFAULT_LIMITS } = require('../lib/docx/zip');
const { runLocalChecks } = require('../lib/localchecks/localchecks');
const { buildAnalyzeResponse: buildAnalyzeResponseFor, reportCharacterCount } = require('../lib/findings/analyze-response');
const { parseReport } = require('../lib/docx/parse');
const { evaluateApplicationSet, summarizeApplicationDocument, summarizeApplicationReport } = require('../lib/application-set/application-set');
const { readDocx } = require('../lib/docx/docx');
const { APP_CHANNEL_PLACEHOLDER, APP_EDITION_PLACEHOLDER, APP_NAME, APP_NAME_PLACEHOLDER, CHANNEL, EDITION, relaunchFrom } = require('../lib/shared/app-name');
const { BRAND_PLACEHOLDER, FAVICON_PLACEHOLDER, brandMarkup, faviconHref, iconFilesFor } = require('../lib/shared/brand');
const { documentKind } = require('../lib/application-set/application-forms');
const { buildAiPrompt } = require('../lib/ai/prompt');
const { aiProvider, requestProvider, providerInfo } = require('../lib/ai/ai');
const siwc = require('../lib/ai/providers/siwc');
const { reviewDocx } = require('../lib/ai/review-service');
const { exportReviewedDocx } = require('../lib/export/export-service');
const { createExportGate } = require('../lib/export/exportgate');
const { localSkipKey } = require('../lib/findings/findingskip');
const { createPresence } = require('../lib/launch/presence');
const { listRubrics, migrateLegacyLocalRules, readRubric, readUserSettings, updateRubric, updateUserSettings } = require('../lib/rubrics/rubricstore');
const { attachCoverage, listRubricSources } = require('../lib/rubrics/rubriccoverage');
const {
  LOCAL_RUBRIC_NAME, MAX_ITEMS, MAX_TEXT_LENGTH,
  addLocalRule, describeLocalRules, parseLocalRules,
  removeLocalRule, serializeLocalRules, updateLocalRule,
} = require('../lib/rubrics/localrules');
const { nodeVersionMessage, nodeVersionSupported } = require('../lib/launch/runtime');
const { resolveStoragePaths } = require('../lib/rubrics/storagepaths');
const { SHARED_BROWSER_SCRIPTS } = require('../lib/shared/browser-scripts');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const RUBRICS_DIR = path.join(ROOT, 'rubrics');
const HOST = '127.0.0.1';
// 起動の番号と起動中かを確かめる ID は版で分ける(lib/launch/identity.js)
const { port: DEFAULT_PORT, appId: APP_ID } = require('../lib/launch/identity').currentIdentity(ROOT);
const APP_VERSION = require('../package.json').version;
// 起動し直す入口の案内(画面の auth.js・presence.js と同じ言い方。lib/shared/app-name.js)
const RELAUNCH_FROM = relaunchFrom({ appName: APP_NAME, mac: process.platform === 'darwin', channel: CHANNEL });
// 画面の HTML の中で、配るときに版番号へ置き換える印
const APP_VERSION_PLACEHOLDER = '__APP_VERSION__';
const MAX_EXPORT_JSON_SIZE = Math.ceil(DEFAULT_LIMITS.maxArchiveSize * 4 / 3) + (2 * 1024 * 1024);
const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
});
function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, securityHeaders({
    'Content-Type': MIME_TYPES['.json'],
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }));
  response.end(body);
}

function sendDocx(response, result) {
  const asciiName = 'reviewed.docx';
  response.writeHead(200, securityHeaders({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Length': result.buffer.length,
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
    'X-Shitei-Finding-Count': String(result.findingCount ?? 0),
    'X-Shitei-Comment-Count': String(result.commentCount ?? 0),
    'X-Shitei-Overall-Count': String(result.overallCount ?? 0),
    'X-Shitei-Removed-Comment-Count': String(result.removedCommentCount ?? 0),
    'X-Shitei-Skipped-Count': String(result.skippedCount ?? 0),
    'Cache-Control': 'no-store',
  }));
  response.end(result.buffer);
}

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    // form-action は default-src を引き継がないので別に書く。画面のフォームは送信を止めて API で送るので、どこへも送らせない
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...extra,
  };
}

function trustedHost(value) {
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(String(value || '').toLowerCase());
}

function requestSourceAllowed(request) {
  const host = String(request.headers.host || '').toLowerCase();
  if (!trustedHost(host)) return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

// 起動ごとの API トークン(app/public/auth.js が X-Shitei-Token ヘッダーで送る)。
// Host/Origin 検査は Web サイトからの攻撃(CSRF・DNSリバインディング)への対策で、利用者認証ではない。
// 同じPCの別ユーザー・別プロセスは Origin を付けずに 127.0.0.1 へ接続できるため、これで止める。
const API_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

function resolveApiToken(value = process.env.SHITEI_API_TOKEN) {
  return API_TOKEN_PATTERN.test(String(value || '')) ? String(value) : crypto.randomBytes(32).toString('base64url');
}

function apiTokenValid(request, expected) {
  if (!expected) return true; // createServer で disableAuth: true を明示した場合(テスト)のみ
  const supplied = Buffer.from(String(request.headers['x-shitei-token'] || ''));
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && crypto.timingSafeEqual(supplied, wanted);
}

// JSON で受け取る入口か(入口の表の json。true か、JSON で受け取るメソッドの並び)
function requiresJson(route, method) {
  return Boolean(route) && (route.json === true || (Array.isArray(route.json) && route.json.includes(method)));
}

function hasJsonContentType(request) {
  return /^application\/json(?:\s*;|$)/i.test(String(request.headers['content-type'] || ''));
}

function readBinary(request, maxBytes = DEFAULT_LIMITS.maxArchiveSize) {
  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    request.resume();
    return Promise.reject(Object.assign(new Error('DOCX_FILE_TOO_LARGE'), { status: 413 }));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    request.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        chunks.length = 0;
        request.resume();
        reject(Object.assign(new Error('DOCX_FILE_TOO_LARGE'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks, size));
    });
    request.on('error', (error) => {
      if (!settled) reject(error);
    });
  });
}

function buildAnalyzeResponse(report, issues) {
  return buildAnalyzeResponseFor(report, issues, { skipKey: localSkipKey });
}

async function serveStatic(urlPath, response, publicDir) {
  let relative;
  try { relative = decodeURIComponent(urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')); }
  catch { return sendJson(response, 400, { error: 'URLが正しくありません。' }); }
  // タブのアイコンは版ごとに別のファイル(lib/shared/brand.js)。画面の HTML はそのファイルを指し、
  // HTML を通さずに /favicon.ico を求められたときも版のファイルを返す
  if (relative === 'favicon.ico') relative = path.posix.basename(iconFilesFor(EDITION).favicon);
  // NUL 文字を含む道はファイルの読み取りが例外で止まるので、読む前に断る
  if (relative.includes('\u0000')) return sendJson(response, 400, { error: 'URLが正しくありません。' });
  const root = path.resolve(publicDir);
  // サーバーと共用の部品(lib/shared/)は、表に名前のあるものだけを決まったファイルから配る
  const filePath = SHARED_BROWSER_SCRIPTS.get(relative) || path.resolve(root, relative);
  if (!SHARED_BROWSER_SCRIPTS.has(relative) && filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) return sendJson(response, 403, { error: 'アクセスできません。' });
  try {
    let body = await fs.readFile(filePath);
    // フッターの版番号は package.json の版から、アプリの名前は lib/shared/app-name.js から、ヘッダーのロゴと
    // ファビコンの URL は lib/shared/brand.js から入れる(版を上げるたび・名前を変えるたびに HTML を直さなくてよいように)
    if (path.extname(filePath).toLowerCase() === '.html') {
      body = Buffer.from(body.toString('utf8').replaceAll(BRAND_PLACEHOLDER, brandMarkup(EDITION, APP_NAME)).replaceAll(FAVICON_PLACEHOLDER, faviconHref(EDITION))
        .replaceAll(APP_VERSION_PLACEHOLDER, APP_VERSION).replaceAll(APP_NAME_PLACEHOLDER, APP_NAME), 'utf8');
    }
    // 名前の部品には、動いている版と配布の経路を入れて配る(医局版と標準の版で画面の名前を分け、Store 版の案内を分けるため)
    if (relative === 'app-name.js') {
      body = Buffer.from(body.toString('utf8').replace(`'${APP_EDITION_PLACEHOLDER}'`, `'${EDITION}'`)
        .replace(`'${APP_CHANNEL_PLACEHOLDER}'`, `'${CHANNEL}'`), 'utf8');
    }
    response.writeHead(200, securityHeaders({
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    }));
    response.end(body);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return sendJson(response, 404, { error: '見つかりません。' });
    throw error;
  }
}

// docx の本文を読む。空なら 400 を返して null を返す(呼んだ側はそのまま終える)
async function readDocxBody(request, response) {
  const input = await readBinary(request);
  if (input.length) return input;
  sendJson(response, 400, { error: '選択したファイルが空です。Wordで内容を確認して、もう一度選択してください。', code: 'DOCX_EMPTY' });
  return null;
}

// ── API の入口 ──
// 送信元・JSON・health・トークン・終了済み・presence の検査は、この表を引く前に createServer で決まった順に行う。
// 処理はどれも (context, request, response, url) を受ける。context は createServer が作る(options・保存の関所・保存先など)

async function handleApplicationSetReport(context, request, response, url) {
  const input = await readDocxBody(request, response);
  if (!input) return undefined;
  const requestedName = path.basename(String(url.searchParams.get('name') || 'report.docx')).slice(0, 255);
  // テストは解析を差し替えて、ケースレポートの要約だけを確かめる
  if (context.options.parseApplicationReport) {
    const report = await context.options.parseApplicationReport(input, { skipCoverBlankCheck: true });
    return sendJson(response, 200, summarizeApplicationReport(report, requestedName));
  }
  // 中身で書類の種類を見分け、様式1-1・3-2は表から読む。それ以外は様式3-1として解析し、版の確かめを通す
  // (版の見出しを書き換えたレポートも、対応外の版として知らせるため)
  const document = await readDocx(input);
  const isForm = ['form11', 'form12', 'form32'].includes(documentKind(document.text) || '');
  const report = isForm ? null : await parseReport(document, { skipCoverBlankCheck: true });
  return sendJson(response, 200, summarizeApplicationDocument(document, report, requestedName));
}

async function handleApplicationSetCheck(context, request, response) {
  const raw = await readBinary(request, 128 * 1024);
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('APPLICATION_SET_JSON_INVALID'), { status: 400 }); }
  if (!payload || typeof payload !== 'object') payload = {};
  return sendJson(response, 200, evaluateApplicationSet({ cases: payload.cases, form11: payload.form11, form32: payload.form32 }, payload.ignored));
}

async function handleAnalyze(context, request, response, url) {
  const input = await readDocxBody(request, response);
  if (!input) return undefined;
  const skipCoverBlankCheck = url.searchParams.get('skipCoverBlank') === 'true';
  const digitRule = url.searchParams.get('digitRule') === 'mixed' ? 'mixed' : 'hankaku';
  const { report, issues } = await context.analyze(input, { skipCoverBlankCheck, digitRule });
  return sendJson(response, 200, buildAnalyzeResponse(report, issues));
}

// 推奨基準を AI 添削に使うか(評価基準の画面の切替)。追加ルールはどちらでも送る。
// 送信内容の確認は、いつも保存先の 設定.json を読み、使った値を返す(指定は受け付けない)。
// 実行は、画面が確認で受け取った値を「on」「off」で渡す(確認した内容のまま送る。確認のあとに切り替えても、その実行には効かない)。
// 実行で指定がないときも 設定.json を読む
async function savedUseRecommended(context) {
  return (await readUserSettings(context.localRulesDir)).useRecommended;
}
async function resolveUseRecommended(context, url) {
  const value = url.searchParams.get('recommended');
  if (value === 'off') return false;
  if (value === 'on') return true;
  return savedUseRecommended(context);
}
// 生育・生活歴を AI 添削に送るか(送信内容の確認の画面のスイッチ)。推奨基準と同じく、確認はいつも 設定.json を読んで使った値を返し、
// 実行は画面が確認で受け取った値を「on」「off」で渡す(確認した内容のまま送る)。実行で指定がないときも 設定.json を読む
async function resolveSendLifeHistory(context, url) {
  const value = url.searchParams.get('lifeHistory');
  if (value === 'off') return false;
  if (value === 'on') return true;
  return (await readUserSettings(context.localRulesDir)).sendLifeHistory;
}

async function handleAiPreview(context, request, response, url) {
  const input = await readDocxBody(request, response);
  if (!input) return undefined;
  const provider = requestProvider(url.searchParams.get('provider'));
  const skipCoverBlankCheck = url.searchParams.get('skipCoverBlank') === 'true';
  const settings = await readUserSettings(context.localRulesDir);
  const { useRecommended, sendLifeHistory } = settings;
  const build = (send) => (context.options.buildAiPrompt || buildAiPrompt)(input, { skipCoverBlankCheck, localRulesDir: context.localRulesDir, useRecommended, sendLifeHistory: send });
  // 生育・生活歴を送らない設定で節の範囲を決められないときも、確認の画面は開き、スイッチの下に理由を出して実行させない
  // (画面を開けないと、スイッチでオンに戻せないため)。そのときの表示は送る形の文で、実行はサーバーがもう一度止める
  let built;
  let lifeHistoryError = null;
  try {
    built = await build(sendLifeHistory);
  } catch (error) {
    if (error?.code !== 'LIFE_HISTORY_UNCERTAIN') throw error;
    lifeHistoryError = error.publicMessage;
    built = await build(true);
  }
  // 方式ごとの利用の条件(13歳未満の止め)を確認の窓を開く前に見る。13歳未満なら画面は窓を開かずに止め、
  // 年齢を決められなければ窓に理由と確認欄を出す(送るときに lib/ai/review-service.js がもう一度確かめる)
  const refusal = aiProvider(provider).checkReport(built.mask?.report || {});
  return sendJson(response, 200, {
    ageCheck: refusal ? { code: refusal.code, error: refusal.error, reason: refusal.reason || null } : null,
    useRecommended,
    sendLifeHistory,
    lifeHistoryError,
    safe: built.safe,
    unresolved: built.unresolved,
    unparseable: built.unparseable || [],
    reportText: built.reportText,
    previewText: built.preview?.text ?? built.reportText,
    legalSummarized: built.preview?.legalSummarized === true,
    // 画面が行の種類ごとに組むための区切り(関係法規欄を絞ったときだけ。lib/ai/aipreview.js)
    previewParts: Array.isArray(built.preview?.parts) ? built.preview.parts : null,
    sizes: built.sizes,
    meta: built.meta,
    provider,
  });
}

async function handleAiSession(context, request, response) {
  const input = await readDocxBody(request, response);
  if (!input) return undefined;
  return sendJson(response, 200, { reviewId: context.exportGate.create(input) });
}

async function handleAiReview(context, request, response, url) {
  // 利用者が画面を離れる・別のファイルを読み込む等で接続が切れたら、AI CLI を止める。
  // 応答を返す前に切れた場合だけが対象(返し終えた後の close は通常の終了)。
  const aiAbort = new AbortController();
  const aiSignal = AbortSignal.any([aiAbort.signal, context.shutdownSignal]);
  response.on('close', () => { if (!response.writableEnded) aiAbort.abort(); });
  const input = await readDocxBody(request, response);
  if (!input) return undefined;
  // 添削の手順(保存の関所での開始と登録・指示文・送ってよいかの確かめ・回の実行・応答の組み立て)は lib/ai/review-service.js
  return reviewDocx({
    input,
    reviewId: url.searchParams.has('reviewId') ? url.searchParams.get('reviewId') : null,
    pass: url.searchParams.get('pass'),
    provider: requestProvider(url.searchParams.get('provider')),
    skipCoverBlankCheck: url.searchParams.get('skipCoverBlank') === 'true',
    allowUnsafe: url.searchParams.get('allowUnsafe') === 'true',
    ageConfirmed: url.searchParams.get('ageConfirmed') === 'true',
    useRecommended: await resolveUseRecommended(context, url),
    sendLifeHistory: await resolveSendLifeHistory(context, url),
  }, {
    exportGate: context.exportGate,
    signal: aiSignal,
    respond: (status, body) => sendJson(response, status, body),
    localRulesDir: context.localRulesDir,
    timeoutMs: context.options.aiTimeoutMs,
    buildAiPrompt: context.options.buildAiPrompt,
    runAiReview: context.options.runAiReview,
    // 方式ごとの起動側の設定。ChatGPT のプランの保存先(Store 版)・通信の差し替え(テスト用)を、状態・ログインと同じく添削にも渡す
    providerOptions: { siwc: context.options.siwc },
  });
}

// 画面が使う AI 添削の方式(名前とログインが要るか)。画面は方式を自分で決めず、サーバーが決めたものを使う
function handleAiProvider(context, request, response) {
  request.resume();
  return sendJson(response, 200, providerInfo());
}

async function handleExport(context, request, response) {
  const raw = await readBinary(request, MAX_EXPORT_JSON_SIZE);
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('EXPORT_JSON_INVALID'), { status: 400 }); }
  if (typeof payload.docxBase64 !== 'string') {
    throw Object.assign(new Error('EXPORT_PAYLOAD_INVALID'), { status: 400 });
  }
  const input = Buffer.from(payload.docxBase64, 'base64');
  if (!input.length) throw Object.assign(new Error('DOCX_EMPTY'), { status: 400 });
  if (input.length > DEFAULT_LIMITS.maxArchiveSize) throw Object.assign(new Error('DOCX_FILE_TOO_LARGE'), { status: 413 });
  // 保存の手順(関所の結果・記載チェックのやり直し・統合・スキップ・Word のコメント・版の照合)は lib/export/export-service.js
  const result = await exportReviewedDocx({
    input,
    reviewId: payload.reviewId,
    digitRule: payload.digitRule,
    skippedKeys: payload.skippedKeys,
    originalName: payload.name,
  }, { exportGate: context.exportGate, analyze: context.analyze, annotateDocx: context.options.annotateDocx });
  return sendDocx(response, result);
}

async function handleRubrics(context, request, response) {
  return sendJson(response, 200, { entries: await attachCoverage(await listRubrics(context.rubricsDir, { localRulesDir: context.localRulesDir }), context.rubricsDir) });
}

async function handleRubricSources(context, request, response) {
  return sendJson(response, 200, { entries: await listRubricSources(await listRubrics(context.rubricsDir, { localRulesDir: context.localRulesDir }), context.rubricsDir) });
}

// 評価基準の生Markdown編集は廃止した。01〜03は厚労省一次資料の転記で改変されると出典と
// 食い違い、どのファイルでも rule_id の無い基準や所定外の見出しを書けてしまうと、
// その基準はAIへ一度も届かないまま画面上は保存成功に見える(silent failure)。
// 追加ルールは /api/local-rules のフォーム経由に限定し、rule_id と配置はアプリが決める。
// 画面からリンクを消すだけでは URL を直接叩けるため、サーバー側で止めるのが本体。
async function handleRubricWrite(context, request, response) {
  request.resume(); // 本文を読まずに返すと送信側が完了を待って固まるため読み捨てる
  return sendJson(response, 403, {
    error: '評価基準ファイルは編集できません。独自の基準は「追加ルール」から追加してください。',
    code: 'RUBRIC_READ_ONLY',
  });
}

// 利用者の設定(推奨基準をAI添削に使うか・生育・生活歴をAI添削に送るか)。保存先は追加ルールと同じ
async function handleSettings(context, request, response) {
  if (request.method === 'GET') return sendJson(response, 200, await readUserSettings(context.localRulesDir));
  let raw;
  try { raw = await readBinary(request, 4 * 1024); }
  catch (error) {
    // readBinary の大きさの超過は docx の文になるので、設定の文にする
    if (error.message === 'DOCX_FILE_TOO_LARGE') throw Object.assign(new Error('SETTINGS_TOO_LARGE'), { status: 413, code: 'SETTINGS_TOO_LARGE', publicMessage: '設定の内容が大きすぎます（4KBまで）。' });
    throw error;
  }
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('SETTINGS_JSON_INVALID'), { status: 400, publicMessage: '設定の内容を読み取れませんでした。' }); }
  return sendJson(response, 200, await updateUserSettings(context.localRulesDir, payload));
}

// Sign in with ChatGPT のログインの状態・ログイン・ログアウト(既定。SHITEI_USE_CODEX_CLI=1 のときは使わない)。
// 画面へはログインしているかだけを返し、トークン・メールは返さない。ログインはブラウザーで進むので、始めたらすぐ返し、
// 画面は状態を問い合わせて終わりを待つ。options.siwc で、Store 版は保存先を、テストは保存先・通信・ブラウザーを差し替える
function siwcOptions(context) {
  return { openBrowser: siwc.openAuthorizeUrl, openUsage: siwc.openUsagePage, ...(context.options.siwc || {}) };
}

async function handleSiwc(context, request, response, url) {
  request.resume();
  if (!siwc.siwcEnabled()) return sendJson(response, 404, { error: 'この機能は使用できません。', code: 'SIWC_DISABLED' });
  const options = siwcOptions(context);
  if (url.pathname === '/api/siwc/status') return sendJson(response, 200, siwc.status(options));
  if (url.pathname === '/api/siwc/login') {
    // アプリの終了でログインの受け取り口も閉じる
    siwc.login({ ...options, signal: context.shutdownSignal }).catch(() => { /* 結果は status の lastLoginError で返す */ });
    return sendJson(response, 202, siwc.status(options));
  }
  // 最初の案内を閉じた(この PC で一度だけ出す)
  if (url.pathname === '/api/siwc/welcome') {
    siwc.markWelcomeShown(options);
    return sendJson(response, 200, siwc.status(options));
  }
  // 画面の「やめる」。保存したトークンには触れない
  if (url.pathname === '/api/siwc/cancel') {
    siwc.cancelLogin(options);
    return sendJson(response, 200, siwc.status(options));
  }
  // 「使用量を見る」。ログインしたのと同じ既定のブラウザーで開く(開けなければ画面がアプリの窓で開く)
  if (url.pathname === '/api/siwc/usage') {
    try {
      await options.openUsage();
      return sendJson(response, 200, { opened: true });
    } catch {
      return sendJson(response, 500, { error: '使用量のページを開けませんでした。', code: 'OPEN_FAILED' });
    }
  }
  return sendJson(response, 200, await siwc.logout(options));
}

async function handleLocalRulesRoute(context, request, response, url) {
  return handleLocalRules(request, response, url, context.localRulesDir);
}

// 入口の表。method: 受けるメソッド(null はすべて。メソッドごとの振り分けは処理の中)、path: 完全一致、prefix: 前方一致、
// json: JSON で受け取るか(true か、JSON で受け取るメソッドの並び)。JSON で受け取る入口は、トークンの検査より前に Content-Type を見る
const ROUTES = Object.freeze([
  { method: 'POST', path: '/api/application-set/report', handle: handleApplicationSetReport },
  { method: 'POST', path: '/api/application-set/check', json: true, handle: handleApplicationSetCheck },
  { method: 'POST', path: '/api/analyze', handle: handleAnalyze },
  { method: 'POST', path: '/api/ai-preview', handle: handleAiPreview },
  { method: 'POST', path: '/api/ai-session', handle: handleAiSession },
  { method: 'POST', path: '/api/ai-review', handle: handleAiReview },
  { method: 'GET', path: '/api/ai/provider', handle: handleAiProvider },
  { method: 'POST', path: '/api/export', json: true, handle: handleExport },
  { method: 'GET', path: '/api/rubrics', handle: handleRubrics },
  { method: 'GET', path: '/api/rubric-sources', handle: handleRubricSources },
  { method: 'PUT', prefix: '/api/rubrics/', json: true, handle: handleRubricWrite },
  { method: null, path: '/api/local-rules', prefix: '/api/local-rules/', json: ['POST', 'PUT', 'DELETE'], handle: handleLocalRulesRoute },
  { method: 'GET', path: '/api/settings', handle: handleSettings },
  { method: 'PUT', path: '/api/settings', json: true, handle: handleSettings },
  { method: 'GET', path: '/api/siwc/status', handle: handleSiwc },
  { method: 'POST', path: '/api/siwc/login', handle: handleSiwc },
  { method: 'POST', path: '/api/siwc/logout', handle: handleSiwc },
  { method: 'POST', path: '/api/siwc/cancel', handle: handleSiwc },
  { method: 'POST', path: '/api/siwc/welcome', handle: handleSiwc },
  { method: 'POST', path: '/api/siwc/usage', handle: handleSiwc },
].map((route) => Object.freeze(route)));

function findRoute(method, pathname) {
  return ROUTES.find((route) => (route.method === null || route.method === method)
    && (route.path === pathname || (route.prefix !== undefined && pathname.startsWith(route.prefix)))) || null;
}

// 画面へ返すエラー。code は、アプリが決めた識別子(大文字と _)だけにする。想定外の例外の message には
// PC 内のパスなどが入ることがあるので返さない
const ERROR_IDENTIFIER = /^[A-Z][A-Z0-9_]{1,63}$/;
// 画面の手順①のエラーの文(app/public/app-core.js の ANALYZE_FAILED_MESSAGE)と同じにする
const DEFAULT_ERROR_MESSAGE = 'ファイルを読み込めませんでした。Wordで開けるか確認して、もう一度選択してください。';
// code ごとの画面の文と status(error.publicMessage・error.status があればそちらを使う)
const ERROR_RESPONSES = Object.freeze({
  DOCX_FILE_TOO_LARGE: Object.freeze({ status: 413, message: 'ファイルの大きさが20MBを超えています。20MB以下のケースレポートを選択してください。' }),
  MASKING_REVIEW_REQUIRED: Object.freeze({ message: '実名らしい表現が残っています。元ファイルをマスキングしてから、もう一度追加してください。' }),
});
const INVALID_PROVIDER_MESSAGE = '対応していないAIの方式です。';

function errorResponse(error) {
  const code = ERROR_IDENTIFIER.test(error.message || '') ? error.message : (ERROR_IDENTIFIER.test(error.code || '') ? error.code : 'ANALYZE_FAILED');
  const known = Object.hasOwn(ERROR_RESPONSES, code) ? ERROR_RESPONSES[code] : null;
  const invalidProvider = error.code === 'INVALID_PROVIDER';
  return {
    status: error.status || known?.status || 400,
    body: {
      error: error.publicMessage || known?.message || (invalidProvider ? INVALID_PROVIDER_MESSAGE : DEFAULT_ERROR_MESSAGE),
      code: invalidProvider ? error.code : code,
      ...(code === 'MASKING_REVIEW_REQUIRED' ? { unresolved: error.unresolved || [] } : {}),
    },
  };
}

// アプリの中の不具合(プログラムの誤り)とみなす例外。アプリが決めた失敗(status・publicMessage・識別子のコードを持つもの)と、
// 壊れたファイルを読んだときの例外(ZIP・XML の読み取りの Error など)は、今までどおりファイルの問題として返す
const INTERNAL_ERROR_MESSAGE = `${APP_NAME}で問題が発生したため、処理を中止しました。`;
/** @param {Error & {status?: number, publicMessage?: string}} error */
function isInternalError(error) {
  if (!(error instanceof TypeError || error instanceof ReferenceError)) return false;
  if (error.status || error.publicMessage) return false;
  return !/^[A-Z][A-Z0-9_]{1,63}(?::|$)/.test(String(error.message || ''));
}

// コンソールに書く1行。エラーの種類と、アプリのフォルダーの中の発生箇所(相対の場所と行)だけを書く。
// message はレポートの本文や PC 内のパスが混ざりうるので書かない(CLAUDE.md の「平文をログに書き出さない」)
function internalErrorLine(error) {
  const places = [];
  // スタックの先頭は「種類: message」で、message が複数行ならその行も続くので、message の行数だけ飛ばす。
  // さらに、アプリのフォルダーの中に実在するファイルを指す行だけを採る(message の文が発生箇所に紛れ込まないように)
  const messageLines = String(error?.message ?? '').split('\n').length;
  for (const line of String(error?.stack || '').split('\n').slice(messageLines)) {
    const match = line.match(/^\s+at (?:.*\()?((?:[A-Za-z]:)?[\\/][^():]*\.[cm]?js):(\d+):\d+\)?\s*$/);
    if (!match) continue;
    const relative = path.relative(ROOT, match[1]);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('node_modules')) continue;
    if (!existsSync(match[1])) continue;
    places.push(`${relative}:${match[2]}`);
    if (places.length >= 5) break;
  }
  const name = /^[A-Za-z]{1,40}$/.test(String(error?.name || '')) ? error.name : 'Error';
  return `${APP_NAME}で問題が発生しました（${name}${places.length ? `。${places.join(' ← ')}` : ''}）。`;
}

/**
 * 待ち受けるサーバー。shutdown は AI の中断と受け付け中の要求の完了を待ってから閉じる
 * @typedef {import('node:http').Server & {shutdown: () => Promise<void>}} ShiteiServer
 */
/** @returns {ShiteiServer} */
function createServer(options = {}) {
  const exportGate = createExportGate();
  const publicDir = options.publicDir || PUBLIC_DIR;
  const rubricsDir = options.rubricsDir || RUBRICS_DIR;
  const storage = resolveStoragePaths({
    ...(options.rubricsDir ? { rubricsDir: options.rubricsDir } : {}),
    ...(options.localRulesDir ? { localRulesDir: options.localRulesDir } : {}),
  });
  const localRulesDir = storage.localRulesDir;
  const analyze = options.analyze || runLocalChecks;
  const logInternalError = options.logInternalError || ((line) => process.stderr.write(`${line}\n`));
  // トークンが無ければ起動しない(fail-closed)。認証を外せるのは、テストが disableAuth: true を
  // 明示した場合だけ(別の入口から createServer() を呼んで無認証になる事故を防ぐ)。
  const apiToken = options.apiToken || null;
  if (!apiToken && options.disableAuth !== true) throw new Error('API_TOKEN_REQUIRED');
  const shutdownAbort = new AbortController();
  const pendingRequests = new Set();
  let shutdownPromise;
  const presence = createPresence({
    delayMs: options.presenceDelayMs,
    onConnected: () => options.onScreenConnected?.(),
    onEmpty: () => {
      if (options.autoShutdown === true) {
        server.shutdown().then(() => options.onAutoShutdown?.(), (error) => server.emit('error', error));
      }
    },
  });
  // 入口の処理(ROUTES)に渡すもの
  const context = Object.freeze({ options, exportGate, localRulesDir, rubricsDir, analyze, shutdownSignal: shutdownAbort.signal });
  const server = /** @type {ShiteiServer} */ (http.createServer(async (request, response) => {
    let finish;
    const completed = new Promise((resolve) => { finish = resolve; });
    pendingRequests.add(completed);
    try {
      const url = new URL(request.url || '', `http://${HOST}`);
      const route = url.pathname.startsWith('/api/') ? findRoute(request.method, url.pathname) : null;
      if (url.pathname.startsWith('/api/') && !requestSourceAllowed(request)) {
        return sendJson(response, 403, { error: `${APP_NAME}の画面から操作してください。`, code: 'REQUEST_SOURCE_INVALID' });
      }
      if (requiresJson(route, request.method) && !hasJsonContentType(request)) {
        request.resume();
        return sendJson(response, 415, { error: 'JSON形式で送信してください。', code: 'CONTENT_TYPE_INVALID' });
      }
      // health は起動.cmd が二重起動を判定するために使う。アプリ識別子以外は返さない。
      if (request.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(response, 200, { status: 'ok', app: APP_ID, version: APP_VERSION });
      }
      if (url.pathname.startsWith('/api/') && !apiTokenValid(request, apiToken)) {
        request.resume();
        return sendJson(response, 401, { error: `以前の画面や、ブックマークから開いた画面では操作できません。${RELAUNCH_FROM}もう一度開いてください。`, code: 'API_TOKEN_INVALID' });
      }
      if (shutdownAbort.signal.aborted) {
        return sendJson(response, 503, { error: `${APP_NAME}は終了しています。${RELAUNCH_FROM}もう一度開いてください。` });
      }
      if (request.method === 'GET' && url.pathname === '/api/presence') {
        const disconnect = presence.connect();
        request.setTimeout(0);
        response.writeHead(200, securityHeaders({
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        }));
        response.write('connected\n');
        // HTTP/1.1の同一接続先6本を監視だけで占有しないよう、定期的に枠を譲る。
        const renewal = setTimeout(() => response.end('renew\n'), options.presenceLeaseMs ?? 2000);
        response.once('close', () => { clearTimeout(renewal); disconnect(); });
        return undefined;
      }
      if (url.pathname.startsWith('/api/')) {
        const release = presence.hold();
        response.once('close', release);
      }
      if (route) return await route.handle(context, request, response, url);
      // await を付け、思わぬ例外もこの catch で受ける(付けないと処理されない拒否になり、プロセスが止まる)
      if (request.method === 'GET') return await serveStatic(url.pathname, response, publicDir);
      return sendJson(response, 404, { error: '見つかりません。' });
    } catch (error) {
      if (isInternalError(error)) {
        logInternalError(internalErrorLine(error));
        return sendJson(response, 500, { error: INTERNAL_ERROR_MESSAGE, code: 'INTERNAL_ERROR' });
      }
      const { status, body } = errorResponse(error);
      sendJson(response, status, body);
    } finally {
      pendingRequests.delete(completed);
      finish();
    }
  }));
  // AIの中断処理(taskkill・D9の一時領域削除)を通し、要求処理が完了してから終了する。
  server.shutdown = () => {
    if (!shutdownPromise) shutdownPromise = (async () => {
      presence.dispose();
      shutdownAbort.abort();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await Promise.allSettled([...pendingRequests]);
      await closed;
    })();
    return shutdownPromise;
  };
  server.once('close', () => presence.dispose());
  return server;
}

// 通常の開発起動とNodeランチャーで、保存先・移行・待受準備を共通にする。
/** @returns {Promise<ShiteiServer>} */
async function startServer(options = {}) {
  if (!nodeVersionSupported()) throw new Error(nodeVersionMessage());
  const storage = resolveStoragePaths(options);
  const migrated = await migrateLegacyLocalRules(storage.localRulesDir);
  for (const item of migrated.filter(entry => entry.kept)) {
    if (item.reason === 'partial') {
      process.stderr.write(`以前の追加ルールのファイル ${item.from} には基準として読み取れない行があったため、読み取れた基準だけを引き継ぎました。元のファイルは ${item.keptAs} という名前で残しています。\n`);
      continue;
    }
    const why = item.reason === 'unreadable'
      ? '読み取れなかったため引き継げませんでした。文字コードがUTF-8でない、ファイルが大きすぎるなどの原因が考えられます。'
      : '今の追加ルールと合わせると基準の数が上限を超えるため、引き継げませんでした。';
    process.stderr.write(`以前の追加ルールのファイル ${item.from} は、${why}ファイルはそのまま残しています。\n`);
  }
  const server = createServer(options);
  try {
    await new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? DEFAULT_PORT, HOST, () => {
        server.removeListener('error', reject); resolve();
      });
    });
    return server;
  } catch (error) {
    await server.shutdown();
    throw error;
  }
}

if (require.main === module) {
    const parsedPort = Number(process.env.PORT);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : DEFAULT_PORT;
    const apiToken = resolveApiToken();
    startServer({
      apiToken,
      autoShutdown: process.env.SHITEI_AUTO_SHUTDOWN === '1',
      onAutoShutdown: () => { process.exitCode = 0; },
      port,
    }).then(() => {
      // npm start で直接起動したときの入口。表示した URL を開いて使う。
      // 配布版の起動は lib/launch/node-launch.js が startServer を直接呼び、トークンを作って画面を開く。
      process.stdout.write(`  URL: http://${HOST}:${port}/#token=${apiToken}\n`);
    }).catch((error) => {
      process.stderr.write(`起動できませんでした: ${error.publicMessage || error.message}\n`);
      process.exitCode = 1;
    });
}

// 追加ルール(04_施設ルール_追記)のフォームAPI。生Markdownは受け取らず、
// 基準の文(1行)だけを受け取って、rule_id と配置はサーバーが組み立てる(lib/rubrics/localrules.js)。
// 同時更新は既存の評価基準と同じく expectedRevision(sha256)で検出する。
async function handleLocalRules(request, response, url, rubricsDir) {
  const current = await readRubric(rubricsDir, LOCAL_RUBRIC_NAME);
  const items = parseLocalRules(current.content);

  if (request.method === 'GET' && url.pathname === '/api/local-rules') {
    return sendJson(response, 200, { items: describeLocalRules(items), revision: current.revision, maxItems: MAX_ITEMS, maxTextLength: MAX_TEXT_LENGTH });
  }
  if (!['POST', 'PUT', 'DELETE'].includes(request.method)) {
    return sendJson(response, 404, { error: '見つかりません。' });
  }

  const raw = await readBinary(request, 64 * 1024);
  let payload;
  try { payload = raw.length ? JSON.parse(raw.toString('utf8')) : {}; }
  catch { throw Object.assign(new Error('LOCAL_RULE_JSON_INVALID'), { status: 400, publicMessage: '入力した内容を読み取れませんでした。' }); }

  let next;
  if (request.method === 'POST' && url.pathname === '/api/local-rules') {
    next = addLocalRule(items, payload);
  } else if (url.pathname.startsWith('/api/local-rules/')) {
    const index = Number(url.pathname.slice('/api/local-rules/'.length));
    next = request.method === 'DELETE' ? removeLocalRule(items, index) : updateLocalRule(items, index, payload);
  } else {
    return sendJson(response, 404, { error: '見つかりません。' });
  }

  // 版を付けない更新を今の版で受け付けると、ほかの画面の変更を黙って上書きするので断る
  if (typeof payload.expectedRevision !== 'string' || !payload.expectedRevision) {
    throw Object.assign(new Error('LOCAL_RULE_REVISION_REQUIRED'), { status: 400, publicMessage: '追加ルールの保存状態を確認できませんでした。画面を再読み込みして、もう一度試してください。' });
  }
  const saved = await updateRubric(rubricsDir, LOCAL_RUBRIC_NAME, serializeLocalRules(next), payload.expectedRevision);
  return sendJson(response, 200, { items: describeLocalRules(parseLocalRules(saved.content)), revision: saved.revision });
}

module.exports = {
  HOST, DEFAULT_PORT, apiTokenValid, buildAnalyzeResponse, resolveApiToken,
  createServer, startServer, reportCharacterCount,
  // 入口の表と画面へ返すエラーの形(tests/server/server_routes.test.js が見る)
  ROUTES, errorResponse, findRoute, requiresJson,
};
