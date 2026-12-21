'use strict';

// インストールしたショートカット・インストール用CMD・起動.cmd(Mac は .command・<アプリの名前>.app)から同梱Nodeで直接起動する入口。秘密の保存や、既存ポートへのトークン送信を行わない。
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startServer, DEFAULT_PORT } = require('../../app/server');
const { nodeVersionSupported, nodeVersionMessage } = require('./runtime');
const { RULE, createConsoleUi } = require('./console-ui');
const { startWindowIcon } = require('./window-icon');
const { APP_NAME } = require('../shared/app-name');
const { currentIdentity } = require('./identity');
const {
  distributionChannel, distributionLocalRulesDir, isDistributionRoot, localRulesFileName, previousLocalRulesDirs,
  STORE_LOGIN_FOLDER,
} = require('../rubrics/storagepaths');
const { prepareLocalRulesDir } = require('../rubrics/rubricstore');

const ROOT = path.join(__dirname, '..', '..');

// 使用中かの確かめで、答えを待つ時間
const PORT_PROBE_TIMEOUT_MS = 2000;

// unknownOnTimeout のときは、時間内に答えが来なければ null(分からない)を返す
/** @returns {Promise<boolean | null>} */
function portOccupied(port, { unknownOnTimeout = false, timeoutMs = PORT_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', (/** @type {NodeJS.ErrnoException} */ error) => {
      socket.destroy();
      if (error.code === 'ECONNREFUSED') resolve(false); else reject(error);
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      if (unknownOnTimeout) resolve(null); else reject(new Error('使用するポートに接続できませんでした。'));
    });
  });
}

// 画面が閉じてからアプリが終わるまでの時間(lib/launch/presence.js の既定 5 秒)より長く待つ
const PORT_WAIT_MS = 8000;
// 重い PC やセキュリティソフトで確かめの答えが2秒で来ないときは、起動を止めず、待つ時間の中で確かめ直す。
// 最後まで分からなければ起動へ進む(本当に使用中なら listen が EADDRINUSE になり、同じ「すでに起動しています」を出す)。
// 確かめ直すときは、答えを待つ時間を待つ時間の残りに収める(毎回2秒待つと、答えが来ないときに決めた待ち時間を超えるため)。
// 最後の確かめのために、残りの PORT_FINAL_PROBE_MS は空けておく(期限まで休むと、期限の間際に確かめ直せないため)。
// 1回目は待つ時間が短くても2秒待つ(待たずに確かめるとき(waitMs が 0)も、今までどおり答えを待てるように)
const PORT_FINAL_PROBE_MS = 100;
async function portStaysOccupied(port, waitMs, intervalMs = 500) {
  const deadline = Date.now() + waitMs;
  let timeoutMs = PORT_PROBE_TIMEOUT_MS;
  for (;;) {
    const state = await portOccupied(port, { unknownOnTimeout: true, timeoutMs });
    if (state === false) return false;
    const remaining = deadline - Date.now();
    if (remaining <= PORT_FINAL_PROBE_MS) return state === true;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remaining - PORT_FINAL_PROBE_MS)));
    // 0 は時間切れを外す意味になるので、少なくとも 1ms にする
    timeoutMs = Math.max(1, Math.min(PORT_PROBE_TIMEOUT_MS, deadline - Date.now()));
  }
}

// タブやアドレスバーのない専用の窓(--app)で開けるブラウザーの、決まった置き場所。
// Windows は OS に入っている Edge(Microsoft の署名付き)、Mac は Chrome があるときだけ使う。
// 置き場所は環境変数と固定の場所からだけ作り、PATH や利用者の入力からは探さない。
function appWindowCandidates(platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    return [env['ProgramFiles(x86)'], env.ProgramFiles]
      // ドライブ名から始まる場所だけを使う(\Program Files のような形は、今いるドライブで別のものを指しうる)
      .filter(/** @returns {dir is string} */ dir => typeof dir === 'string' && /^[A-Za-z]:\\/.test(dir))
      .map(dir => path.win32.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  if (platform === 'darwin') {
    const app = path.posix.join('Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome');
    const userApps = typeof home === 'string' && home.startsWith('/') ? [path.posix.join(home, 'Applications', app)] : [];
    return [path.posix.join('/Applications', app), ...userApps];
  }
  return [];
}

// 専用の窓のブラウザーは、すでに動いているブラウザーへ依頼を渡してすぐ終わることも、
// ブラウザー本体としてずっと動き続けることもある。終わるのを待たず、起動できたことだけを確かめる。
function openAppWindow(executable, url, options) {
  return new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    const child = (options.spawn || spawn)(executable, [`--app=${url}`], {
      shell: false, windowsHide: true, stdio: 'ignore', detached: true,
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref?.(); resolve(); });
  });
}

function openDefaultBrowser(url, platform, options) {
  const [executable, args] = platform === 'darwin'
    ? ['/usr/bin/open', [url]]
    : [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]];
  return new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    const child = (options.spawn || spawn)(executable, args, {
      shell: false, windowsHide: true, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('ブラウザーを自動で開けませんでした。')));
  });
}

// URLは自分が待ち受けたアドレスと乱数からだけ生成する。ShellやCMDへ渡さない。
// ブラウザーらしい見た目(タブ・アドレスバー)を出さないよう、専用の窓で開けるときはそうする。
// 専用の窓のブラウザーがない・起動できないときは、既定のブラウザーで開く
// (Mac は /usr/bin/open に URL を1つの引数として渡す)。
// 開いた先を返す('app' は専用の窓、'default' は既定のブラウザー)。
/** @returns {Promise<'app' | 'default'>} */
function openBrowser(url, options = {}) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/#token=[A-Za-z0-9_-]{43}$/.test(url)) throw new Error('画面のURLが正しくありません。');
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && platform !== 'darwin') return Promise.reject(new Error('ブラウザーを自動で開けませんでした。'));
  const exists = options.exists || (file => fs.existsSync(file));
  const appBrowser = appWindowCandidates(platform, options.env, options.home).find(file => exists(file));
  const viaDefault = () => openDefaultBrowser(url, platform, options).then(() => /** @type {const} */ ('default'));
  if (!appBrowser) return viaDefault();
  return openAppWindow(appBrowser, url, options).then(() => /** @type {const} */ ('app'), viaDefault);
}

// 配布版は追加ルールを本体の外(%LOCALAPPDATA%\<アプリの名前>。Mac は ~/Library/Application Support/<アプリの名前>)に置き、新しい版へ差し替えても引き継ぐ。
// 以前の版の保存先(ドキュメントの下。lib/rubrics/storagepaths.js の PREVIOUS_LOCAL_RULES_FOLDER)にあれば初回に写す(医局版だけ)。開発フォルダーでは従来どおり本体の rubrics を使う。
// Store 版は以前の版から引き継がず、空から始める。保存先も ZIP 版と別の名前のフォルダーにする
// (パッケージのアプリは %LOCALAPPDATA% の既存のファイルを読めるので、同じ名前だと ZIP 版のものを読んでしまう)。
// Store 版は ChatGPT のログインの控えもホームでなくこの保存先の下に置く
// (Store のアンインストールはアプリの処理を動かせず、アプリ専用の保存場所だけを消すので、そこに置いたものだけが消える)。
async function defaultStorageOptions(root = ROOT, options = {}) {
  if (!isDistributionRoot(root)) return {};
  const channel = options.channel || distributionChannel(root);
  const localRulesDir = (options.resolveLocalRulesDir || (() => distributionLocalRulesDir({ channel, accountHome: options.accountHome })))();
  // 以前の保存先を読むのは、それを使った版の続き(医局版)だけ(lib/launch/identity.js)
  // (テストは resolvePreviousLocalRulesDirs で候補そのものを、findPreviousLocalRulesDirs で探し方だけを差し替える)
  const find = options.findPreviousLocalRulesDirs || previousLocalRulesDirs;
  const readsPrevious = options.resolvePreviousLocalRulesDirs || (() => (currentIdentity(root).readsPreviousPlaces ? find() : []));
  const previousDirs = channel === 'store' ? [] : readsPrevious();
  // 引き継いだファイルに基準として読めない行があったときは、旧名の取り込み(app/server.js の startServer)と同じ形で知らせる
  const notice = options.writeNotice || ((message) => process.stderr.write(`${message}\n`));
  const onUnreadBackup = ({ from, keptAs }) => notice(`以前の追加ルールのファイル ${from} には基準として読み取れない行があったため、読み取れた基準だけを引き継ぎました。元の内容は、追加ルールの保存場所に ${keptAs} という名前で残しています。`);
  try { await prepareLocalRulesDir(localRulesDir, path.join(root, 'rubrics'), previousDirs, { onUnreadBackup }); }
  catch (error) {
    if (error.previousDir) {
      // 以前の保存先は OneDrive の中のことが多い。どこを直せばよいか分かるよう、その場所を示す
      throw Object.assign(new Error(`以前のバージョンの追加ルールを読み取れなかったため、引き継げませんでした。\n${path.join(error.previousDir, localRulesFileName(error.previousDir))}\nOneDriveの中にある場合は、インターネットに接続して、このファイルを開けるか確認してから、もう一度起動してください。`), { cause: error });
    }
    throw Object.assign(new Error(`追加ルールの保存場所を準備できませんでした。\n${localRulesDir}`), { cause: error });
  }
  if (channel !== 'store') return { localRulesDir };
  return { localRulesDir, siwc: { dir: path.join(localRulesDir, STORE_LOGIN_FOLDER) } };
}

// 起動先が使用中のとき。少し待っても空かなければ、ほぼ前に起動したこのアプリが画面を開いたまま動いているので、
// それを結論として見出しにする。別のアプリが使っている・前のものが残ったままの珍しい場合は、補足の1行で逃げ道だけを示す。
// 画面を閉じればアプリも終わるので、閉じるものは画面だけを示す(タスクバーには画面の窓もコンソールも
// 「<アプリの名前>」の名前で並ぶので、タスクバーの名前では指せない)
function portInUseError(platform) {
  const mac = platform === 'darwin';
  return Object.assign(new Error([
    '開いている画面をそのまま使用できます。',
    '起動し直す場合は、その画面を閉じてから',
    'もう一度開いてください。',
  ].join('\n')), {
    code: 'EADDRINUSE',
    reportTitle: `${APP_NAME}はすでに起動しています。`,
    reportHint: `画面が見つからない場合は、${mac ? 'Mac' : 'PC'}を再起動してください。`,
  });
}

async function launch(options = {}) {
  if (!nodeVersionSupported()) throw new Error(nodeVersionMessage());
  const port = options.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('起動先のポートの番号が正しくありません。');
  // 固定healthを信用しない。トークンは起動中のメモリーだけに置く。
  // 画面を閉じてすぐ開き直したときは、前のアプリが終わる途中(閉じてから数秒で終わる)のことがある。
  // 起動の窓は最小化しているので、すぐ失敗にせず、少し待ってから決める。
  if (port && await portStaysOccupied(port, options.portWaitMs ?? PORT_WAIT_MS)) {
    throw portInUseError(options.platform || process.platform);
  }
  const storageOptions = options.storageOptions ?? await defaultStorageOptions(options.root);
  const apiToken = crypto.randomBytes(32).toString('base64url');
  // 画面との接続が切れて終わるときは、終わった理由をこの窓に1行残す(黙って消えると、
  // 利用者には「数秒で落ちた」としか見えず、画面を閉じたせいか不具合かを見分けられないため)。
  // 理由の行は、下で案内を出す write ができてから差し替える
  let reportAutoShutdown = () => {};
  let server;
  try {
    server = await startServer({
      ...options.serverOptions, ...storageOptions,
      apiToken, port, autoShutdown: true,
      onAutoShutdown: () => { reportAutoShutdown(); options.serverOptions?.onAutoShutdown?.(); },
    });
  } catch (error) {
    // ほぼ同時に2回開くと、どちらも上の確かめを通ったあとで、後の方だけがポートを取れない。
    // そのときも英語の生のエラーではなく、先に開いた方を使う案内を出す
    if (port && error?.code === 'EADDRINUSE') throw portInUseError(options.platform || process.platform);
    throw error;
  }
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/#token=${apiToken}`;
  const ui = options.ui || createConsoleUi();
  const write = options.write || ((message, color) => ui.line(message, color));
  reportAutoShutdown = () => {
    write('');
    write('  画面との接続が切れたため、終了しました。');
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) return server.shutdown();
    stopped = true;
    await server.shutdown();
  };
  // 起動後の思わぬ例外のとき、scripts/launch.js がキーを待つ前にサーバーを止められるよう知らせる
  options.onStarted?.({ server, stop });
  // 子Nodeを作らず同じプロセスで保持する。通常の中断はAIの中断処理も通る。
  const onSignal = () => { stop().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; }); };
  // Mac はターミナルの窓を閉じると SIGHUP が来る
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];
  for (const signal of signals) process.on(signal, onSignal);
  server.once('close', () => { for (const signal of signals) process.removeListener(signal, onSignal); });
  // 見た目と文言は docs/画面/コンソール.md「コンソールの表示」。見出しは scripts/launch.js が先に出す。
  // 大事な「閉じると終わる」を先に出し、URLの案内はURLのすぐ上に置く。どの行も罫線の幅に収める。
  // 画面は Edge のアプリの窓(タブがない)か普通のブラウザーで開くので「タブ」と呼ばず「画面」と呼び、
  // このコンソールは「このウィンドウ」と呼び分ける。すぐ上のタイトルにアプリ名があるので、案内では繰り返さない
  write('  起動しました。', 'primary');
  write('  画面かこのウィンドウを閉じると終了します。');
  write('');
  write('  画面が開かない場合は、', 'muted');
  write('  次のURLをブラウザーで開いてください。', 'muted');
  write(`  URL: ${url}`);
  /** @type {'app' | 'default' | null | void} */
  let opened = null;
  try { opened = await (options.openBrowser || openBrowser)(url); }
  catch {
    // 起動は済んでいて止まるエラーではないが、手で開いてもらう必要があるので注意の色で囲む。
    write('');
    write(RULE, 'warning');
    write('   画面を自動で開けませんでした。', 'warning');
    write('   上のURLをブラウザーで開いてください。');
    write(RULE, 'warning');
  }
  // 専用の窓で開けたときだけ、タスクバーの絵を鮮明にする(Windows のみ。lib/launch/window-icon.js)。
  // 既定のブラウザーの窓は利用者のものなので触らない。アプリが終わるときは、絵の係に知らせて、付けた絵を外して
  // から終わってもらう(強制で止めると外せず、消えた絵が残った画面の窓に残る)。失敗しても画面の案内には響かせない
  if (opened === 'app') {
    try {
      const helper = (options.startWindowIcon || startWindowIcon)();
      // 画面を開く間にサーバーがもう閉じていれば、close は来ないのですぐ知らせる
      if (helper && server.listening) server.once('close', () => helper.stop());
      else helper?.stop();
    } catch { /* 粗い絵のままにする */ }
  }
  return { server, stop, url };
}

module.exports = { defaultStorageOptions, launch, openBrowser, portInUseError, portOccupied };
