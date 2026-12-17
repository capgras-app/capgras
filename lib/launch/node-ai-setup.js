'use strict';

// 明示して選んだ場合だけ、旧ランチャーと同じ固定版CLIの準備を行う。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { quoteCmdArg, TESTED_CODEX_VERSION } = require('../ai/ai');
const { resolveCodexBin } = require('./clipath');
const { runtimeLayout, runtimePath } = require('./runtime');
const { assertNoLinks, distributionChannel } = require('../rubrics/storagepaths');
const { APP_NAME } = require('../shared/app-name');

function runCommand(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    // npmはnode.exeからnpm-cli.jsを直接起動する。既存CLIのCMDシムのみ引用する。
    const isShim = process.platform === 'win32' && !/\.exe$/i.test(file);
    const command = isShim ? [file, ...args].map(quoteCmdArg).join(' ') : file;
    const child = (options.spawn || spawn)(command, isShim ? [] : args, {
      // eslint-disable-next-line no-restricted-syntax -- .cmd のシムは cmd.exe を通さないと起動できない。引数は quoteCmdArg で検査している
      shell: isShim, stdio: options.quiet ? 'ignore' : 'inherit', windowsHide: Boolean(options.quiet),
    });
    child.once('error', reject); child.once('exit', code => resolve(code));
  });
}

// PATH から実行できるファイルを探す(Mac。which などの外部コマンドに頼らず、PATH の各フォルダーを見る)。
// 相対パスのフォルダーは、今いる場所で変わるので見ない。
function findOnPath(command, { env = process.env, delimiter = path.delimiter } = {}) {
  for (const dir of String(env.PATH || '').split(delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, command);
    try {
      if (fs.statSync(file).isFile()) { fs.accessSync(file, fs.constants.X_OK); return file; }
    } catch { /* 次のフォルダーを見る */ }
  }
  return null;
}

function existingCodex({ platform = process.platform, env = process.env, resolve = resolveCodexBin, run = spawnSync } = {}) {
  const candidate = resolve();
  if (path.isAbsolute(candidate) || /[\\/]/.test(candidate)) return fs.existsSync(candidate) ? candidate : null;
  if (platform === 'darwin') return findOnPath(candidate, { env });
  if (platform !== 'win32') throw new Error('この準備は、Windows版とMac版でだけ使えます。');
  const found = run(path.join(env.SystemRoot || String.raw`C:\Windows`, 'System32/where.exe'), [candidate], { encoding: 'utf8', shell: false, windowsHide: true });
  if (found.error) throw found.error;
  if (found.status === 1) return null;
  if (found.status !== 0) throw new Error('Codex CLIの場所を調べられませんでした。');
  return found.stdout.trim().split(/\r?\n/)[0];
}

// 同梱 Node の中に npm で入れた Codex の部品。取得の途中で止まった(窓を閉じた・通信が切れた・
// 対応外の OS で本体が動かなかった)ものが残ると、次の準備が「既存のCLI」と見なして起動に失敗し続け、
// インストールの更新・入れ直しでも前の版から引き継がれて直らなかった。ここに挙げたものだけを、同梱 Node の
// フォルダーの中に限って消す(利用者が PATH に入れた Codex には触れない)。
// npm は入れ替えの途中で、元の場所の SHA-1 から決めた名前(.codex-<8文字>。同梱 npm の
// @npmcli/arborist/lib/retire-path.js)へ前のものを退避するので、その名前のものだけを消す(ほかの .codex-* は残す)。
function npmRetiredName(from) {
  const hash = crypto.createHash('sha1').update(from).digest('base64').replace(/[^a-zA-Z0-9]+/g, '').slice(0, 8);
  return `.${path.basename(from)}-${hash}`;
}

function bundledCodexParts(root, platform) {
  const layout = runtimeLayout(platform);
  // layout がある OS では runtimePath は null を返さない(無い OS では下の layout.codex で止まる)
  const runtime = /** @type {string} */ (runtimePath(root, platform));
  const modules = platform === 'win32' ? 'node_modules' : 'lib/node_modules';
  const shims = platform === 'win32' ? ['codex.cmd', 'codex', 'codex.ps1'] : [layout.codex];
  const codex = /** @type {string} */ (runtimePath(root, platform, `${modules}/@openai/codex`));
  // npm が見る場所は、文字の上の場所か実体の場所のどちらか
  const froms = [path.resolve(codex)];
  try { froms.push(path.join(fs.realpathSync.native(path.dirname(codex)), 'codex')); } catch { /* まだない */ }
  const retired = [...new Set(froms.map((from) => path.join(path.dirname(codex), npmRetiredName(from))))];
  const shimPaths = shims.map((shim) => /** @type {string} */ (runtimePath(root, platform, shim)));
  return { runtime, shims: shimPaths, parts: [...shimPaths, codex, ...retired] };
}

// 消す前と取得する前に、置き場所までの途中(.runtime・同梱 Node のフォルダー自身・node_modules・@openai など)に
// リンク・ジャンクションがないことを、ルートから、まだないところの手前まで確かめる(lib/rubrics/storagepaths.js の assertNoLinks。
// 途中がリンクで外を指していれば、文字の上では中でも外のもの(利用者が別に入れた Node の Codex など)を消し、取得も外へ
// 書いてしまうため)。確かめられなければ何も消さずに止める。
// シムの場所(Mac の bin/codex、Windows の codex.cmd など)は、ファイルかリンク(リンクはそのものだけを消す。fs.rmSync は
// たどらない)だけを消し、想定外のフォルダーなら中身を消さずに止める。
const LINK_OUTSIDE = `${APP_NAME}に入っているNodeのフォルダーの中に、想定外のリンクやフォルダーがあるため、\nAIの準備を進められませんでした。`;
// 本体(root)から先は、所有者を問わずリンクを通さない(assertNoLinks が通す OS のリンクは、本体に至るまでだけ)。
// まだないところで止める。ない以外の理由で確かめられなければ止める
function assertNoLinksBelow(root, dir) {
  try { assertNoLinks(root); } catch { throw new Error(LINK_OUTSIDE); }
  const relative = path.relative(root, dir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(LINK_OUTSIDE);
  let current = path.resolve(root);
  for (const name of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, name);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw new Error(LINK_OUTSIDE);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(LINK_OUTSIDE);
  }
}

function assertCodexPlace(root, platform) {
  const { runtime, parts, shims } = bundledCodexParts(root, platform);
  const targets = [];
  for (const part of parts) {
    const relative = path.relative(runtime, part);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(LINK_OUTSIDE);
    assertNoLinksBelow(root, path.dirname(part));
    let stat;
    try { stat = fs.lstatSync(part); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new Error(LINK_OUTSIDE);
    }
    if (shims.includes(part) && !stat.isFile() && !stat.isSymbolicLink()) throw new Error(LINK_OUTSIDE);
    targets.push(part);
  }
  return targets;
}

function removeBundledCodex(root, platform, { remove = (target) => fs.rmSync(target, { recursive: true, force: true }) } = {}) {
  for (const target of assertCodexPlace(root, platform)) remove(target);
}

// 見つかった CLI が、このアプリの同梱 Node の中に npm で入れたものか(利用者が入れたものではないか)
function isBundledCodex(cli, root, platform) {
  if (!cli) return false;
  const runtime = runtimePath(root, platform);
  if (!runtime) return false;
  const relative = path.relative(path.resolve(runtime), path.resolve(cli));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// 同じ本体で、2つの窓が同時に Codex を消す・取得しないようにする(片方の後始末が、もう片方の
// 取得したものを消すため)。ロックは本体(program)に置く(同梱 Node の中に置くと、更新で引き継がれる)。
// ロックの決まり(書いたプロセスが動いていなければ取り直す)はインストールと同じ(lib/launch/install.js の acquireLock)。
// 書くのは準備をする Node の pid だけなので、その Node だけが強制終了されて子の npm が残ったときは守れない(窓を閉じると
// 子も一緒に終わる(Mac の SIGHUP・Windows のコンソール)ので、親だけが終わるのは強制終了を選んだときに限る)。
// 囲みの幅(52桁)で文の途中が割れないよう、読みやすい所で行を分ける
const AI_SETUP_BUSY = `AI添削の準備が、ほかの窓で進んでいます。\n終わるのを待ってから、\n${APP_NAME}を起動し直してください。`;
function lockAiSetup(root) {
  return require('./install').acquireLock(path.join(root, '.codex-setup'), AI_SETUP_BUSY);
}

// Codex を探し、なければ・動かなければ取得する。消す・取得するときだけロックを取り、取った後に探し直す
// (ほかの窓が取得し終えていれば、それを使う。開発フォルダーの --prepare-ai も消す・取得するので同じくロックを取る)
async function findOrFetchCodex({ root, run, resolve, exists, write, platform, channel, remove, layout, lock }) {
  // Store 版の本体はパッケージの一部(読み取り専用)なので、消して取り直さない(prepareAi が先に止める)
  const ours = (file) => channel !== 'store' && isBundledCodex(file, root, platform);
  // 同梱 Node の中の Codex は、起動できない例外(実行権限がない EACCES など)も「動かない」として扱う
  const version = async (file) => {
    try { return await run(file, ['--version'], { quiet: true }); } catch (error) { if (ours(file)) return -1; throw error; }
  };
  // 動く Codex があればそれを返す。同梱 Node の中の動かない Codex なら null(取り直す)
  const usable = async (announce) => {
    const cli = resolve();
    if (!cli) return null;
    if (announce) write(`${platform === 'darwin' ? 'Mac' : 'PC'}にあるCodex CLIを使います：${cli}`);
    if (await version(cli) === 0) return cli;
    // 同梱 Node の中に前に取得した Codex が動かないとき(取得の途中で止まった残りなど)は、片付けて取り直す。
    // 利用者が自分で入れた Codex は、従来どおり触らずに止める
    if (!ours(cli)) throw new Error(`${platform === 'darwin' ? 'Mac' : 'PC'}にあるCodex CLIを起動できませんでした。セキュリティの警告や拒否が出ても解除せず、ここでやめてください。`);
    return null;
  };
  const found = await usable(true);
  if (found) return found;
  const release = lock(root);
  try {
    const after = await usable(false);
    if (after) return after;
    return await fetchCodex({ root, run, exists, write, platform, remove, layout, version, broken: Boolean(resolve()) });
  } finally { release(); }
}

async function fetchCodex({ root, run, exists, write, platform, remove, layout, version, broken }) {
  const runtime = runtimePath(root, platform);
  if (broken) write('前回の準備が途中で止まったCodexを片付けて、取り直します。');
  write(`Codex CLIを公式の配布元からダウンロードします。\nインターネット接続と、${platform === 'darwin' ? 'Mac' : 'PC'}の空き容量が要ります。`);
  const npm = runtimePath(root, platform, layout.npmCli);
  if (!exists(npm)) throw new Error(`${APP_NAME}に入っているnpmが見つかりません。AI添削なしで使うときは、普段の起動を使ってください。`);
  // 前回の取得の残り(指す先のないリンク・途中までのフォルダー)を先に消してから取る
  removeBundledCodex(root, platform, { remove });
  // 失敗したら(例外を含む)途中までの Codex を残さない(次の準備・更新が、壊れた Codex を既存のものと見なさないように)
  const failed = (message, cause) => {
    removeBundledCodex(root, platform, { remove });
    return Object.assign(new Error(message), cause ? { cause } : {});
  };
  let code;
  // --ignore-scripts: 取得したパッケージのインストール時のスクリプトを動かさない(サプライチェーン攻撃の対策)。
  // 0.162.1 は本体も各OS用も依存・スクリプトを持たないので、付けても取得と起動は変わらない。
  try {
    code = await run(process.execPath, [npm, 'install', '-g', `@openai/codex@${TESTED_CODEX_VERSION}`,
      '--prefix', runtime, '--registry', 'https://registry.npmjs.org/', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-update-notifier']);
  } catch (error) { throw failed('AIの準備ができませんでした。セキュリティの警告や拒否が出ても、解除しないでください。', error); }
  if (code !== 0) throw failed('AIの準備ができませんでした。セキュリティの警告や拒否が出ても、解除しないでください。');
  // Windows は <同梱Node>\codex.cmd、Mac は <同梱Node>/bin/codex(npm が作るリンク)
  const cli = runtimePath(root, platform, layout.codex);
  if (await version(cli) !== 0) throw failed('Codex CLIを起動できませんでした。');
  return cli;
}

// Store 版(channel 'store')は ChatGPT のプランだけで AI 添削し、Codex CLI を同梱も取得もしない(Store の決まりで、
// 審査を経ていない実行ファイルを後から取得して動かせないため。本体フォルダーも読み取り専用)。scripts/launch.js が先に止めるが、
// ここでも何も聞かず・取得せずに止める。
async function prepareAi({ root, ask, run = runCommand, resolve = existingCodex, exists = fs.existsSync, write = console.log, platform = process.platform, channel = distributionChannel(root), remove, lock = lockAiSetup }) {
  if (channel === 'store') throw new Error('起動のしかたが正しくありません。');
  // コンソールの罫線(54文字)を越えないよう、文ごとに行を分ける
  write(`Codexを使うための準備です。\n${platform === 'darwin' ? 'Mac' : 'PC'}にCodex CLIがあれば、インストールし直さず、\nアップデートもしません。\nログイン情報は、アプリの外に残ることがあります。`);
  if (!/^y$/i.test((await ask('AI添削の準備（Codexの用意とログイン）をしますか？ [y/N] ')).trim())) return false;
  const layout = runtimeLayout(platform);
  if (!layout) throw new Error('この準備は、Windows版とMac版でだけ使えます。');
  const cli = await findOrFetchCodex({ root, run, resolve, exists, write, platform, channel, remove, layout, lock });
  if (await run(cli, ['login', 'status'], { quiet: true }) !== 0) {
    if (!/^y$/i.test((await ask('ブラウザーを開いてChatGPTにログインしますか？ [y/N] ')).trim())) return false;
    if (await run(cli, ['login']) !== 0) throw new Error('ログインできませんでした。セキュリティの警告や拒否が出ても、解除しないでください。');
    if (await run(cli, ['login', 'status'], { quiet: true }) !== 0) throw new Error('ログインできたかを確かめられませんでした。普段の起動で、記載チェックは使えます。');
  }
  process.env.SHITEI_CODEX_BIN = cli;
  write(`Codexの準備ができました。${APP_NAME}を起動します。\nAIへ送るのは、画面でAI添削を始めたときだけです。`);
  return true;
}

// 通常の起動で、AI添削の準備(CLIの取得・ログイン)がまだかを確かめる。AI添削ありきで使うので、
// 準備がまだなら起動のたびに聞く(断った答えは覚えない)。
// 確かめられないときは聞かずに起動を続ける(記載チェックは使えるようにする)。ただし同梱 Node の中の Codex が
// 起動できない(実行権限がないなど)ときは、準備で取り直せるので聞く。
/** @param {{resolve?: Function, run?: Function, root?: string, platform?: NodeJS.Platform, channel?: string}} [options] */
async function aiSetupNeeded({ resolve = existingCodex, run = runCommand, root = path.join(__dirname, '..', '..'), platform = process.platform, channel } = {}) {
  let cli = null;
  try {
    cli = resolve();
    if (!cli) return true;
    return await run(cli, ['login', 'status'], { quiet: true }) !== 0;
  } catch {
    try { return (channel || distributionChannel(root)) !== 'store' && isBundledCodex(cli, root, platform); } catch { return false; }
  }
}

module.exports = { aiSetupNeeded, bundledCodexParts, findOnPath, isBundledCodex, npmRetiredName, prepareAi, removeBundledCodex, runCommand, existingCodex };
