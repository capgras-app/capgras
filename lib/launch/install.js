'use strict';

// 配布版のインストール。展開したフォルダーの <アプリの名前>をインストール.cmd を押すと、
// 決まった場所(%LOCALAPPDATA%\Programs\<アプリの名前>。Mac は ~/Applications/<アプリの名前>)へ写して旧版と入れ替え、ショートカットを作り、
// インストール先から起動し直す。外部との通信はしない(自動更新はしない)。docs/DISTRIBUTION.md。
// ショートカットは、署名のある同梱 node.exe を直接指す(Windows 11 26H2 で、
// 署名のない起動用EXEがスマートアプリコントロールに止められるようになったため)。
// Mac 版は ~/Applications/<アプリの名前> に入れ、ショートカットの代わりにその場で小さな <アプリの名前>.app を作る。
// その場で作ったファイルには「ダウンロードした」印(quarantine)が付かないので、起動のたびに Gatekeeper に止められない。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { assertNoLinks, distributionLocalRulesDir, isDistributionRoot, shortcutDirs } = require('../rubrics/storagepaths');
const { writeShortcut } = require('./shortcut');
const appList = require('./app-list');
const { MAC_ARCHES, MAC_MIN_MAJOR, runtimeLayout, runtimePath } = require('./runtime');
const { APP_NAME, EDITION, INSTALLER_CMD, MAC_BUNDLE_ID, MAC_INSTALLER } = require('../shared/app-name');
const { iconFilesFor } = require('../shared/brand');

// 以前の版が入れていた起動用EXE。古いインストールを見分けるときだけ使う。
const LEGACY_LAUNCHER = 'ShiteiNote.exe';
// インストール先の中にも置く起動用のショートカット。デスクトップなどに作れなかったときの入口と、
// インストール直後に起動し直すときに使う。
const APP_SHORTCUT = `${APP_NAME}.lnk`;
// アイコンは動いているプログラムの版のもの(名前の APP_NAME と同じく。lib/shared/brand.js)
const ICON = path.win32.join(...iconFilesFor().tile.split('/'));
const NOTE_FILE = 'install-note.json';
const UNINSTALLER = 'アンインストール.cmd';
const UNINSTALL_SHORTCUT = `${APP_NAME}をアンインストール`;
const START_MENU_FOLDER = APP_NAME;
const GUIDE = '使い方.txt';
const GUIDE_SHORTCUT = `${APP_NAME}の使い方`;
// 展開したフォルダーからインストール先へ写すもの(配布の ZIP の上の階の、インストール用の CMD を除くもの。lib/distribution/distribution.js)
const INSTALLED_FROM_ZIP = ['program', GUIDE, 'ライセンスと利用規約.txt'];
// lib/distribution/distribution.js の NODE_FOLDER と同じ(テストで確かめる)。配布ZIPを作る部品は読み込まない。
const NODE_FOLDER = runtimeLayout('win32').folder;
// Mac 版のアンインストール・起動用の .app(入口の名前は lib/shared/app-name.js の MAC_INSTALLER)
const MAC_UNINSTALLER = 'アンインストール.command';
const MAC_APP = `${APP_NAME}.app`;
// .app の中の起動用の .command
const MAC_LAUNCHER = `${APP_NAME}.command`;
const MAC_ICON = iconFilesFor().icns.split('/');
function installerName(platform = process.platform) { return platform === 'darwin' ? MAC_INSTALLER : INSTALLER_CMD; }
// Windows は「押して」、Mac は「開いて」(Mac はダブルクリックで開くもの)
function pressVerb(platform = process.platform) { return platform === 'darwin' ? '開いて' : '押して'; }
function pressInstaller(platform = process.platform) { return `${installerName(platform)} を${pressVerb(platform)}ください。`; }
// 前の版が動いているときの案内。Windows は動いているフォルダーの名前を変えられずに止まる(installLocked)。
// Mac は動いていても名前を変えられてしまうので、インストールの前に起動中かを確かめて止める(scripts/launch.js)
// 見出し(「<アプリの名前>のインストールを完了できませんでした。」)にアプリ名があるので、文では繰り返さない。
// 画面を閉じればアプリも終わるので、閉じるものは画面だけを示し、画面が残っていない珍しい場合は補足(reportHint)で示す
function inUseMessage(platform = process.platform) {
  return `${APP_NAME}が動いているため、\nファイルを入れ替えられませんでした。\n開いている画面を閉じてから、もう一度\n${pressInstaller(platform)}`;
}
function inUseError(platform = process.platform, cause = undefined) {
  return Object.assign(new Error(inUseMessage(platform)), { cause, reportHint: restartHint(platform) });
}
function restartHint(platform = process.platform) {
  return `画面が見つからない場合は、${platform === 'darwin' ? 'Mac' : 'PC'}を再起動してください。`;
}
// 対応する macOS か。Darwin のカーネルの版(os.release())から macOS の版を出す:
// Darwin 20〜24 は macOS 11〜15、Darwin 25 からは年の番号の macOS 26〜(Darwin 19 以前は macOS 10.x)。
// 読めない形のときは null(止めずに進める。入口の .command が sw_vers でも先に確かめている)。
function macOsMajor(release = os.release()) {
  const match = /^(\d+)\./.exec(String(release || ''));
  if (!match) return null;
  const darwin = Number(match[1]);
  if (darwin < 20) return 10;
  return darwin <= 24 ? darwin - 9 : darwin + 1;
}
function macOsSupported(release = os.release()) {
  const major = macOsMajor(release);
  return major === null || major >= MAC_MIN_MAJOR;
}
// 対応外の macOS では、何も写さず・何も作らずに最初に止める(docs/画面/コンソール.md の Mac 版)
function unsupportedMacMessage(release = os.release()) {
  const major = macOsMajor(release);
  return `このMacのmacOS ${major}では使用できません。\n${APP_NAME}はmacOS ${MAC_MIN_MAJOR}以降に対応しています。\nmacOSをアップデートしてから、もう一度\n${pressInstaller('darwin')}`;
}

// インストール先に置くアンインストール用のCMD。cmd.exe はバッチを画面の文字コードで
// 読むので英数字だけで書き、日本語の確認は Node 側(scripts/launch.js --uninstall)で出す。
// 動いている node.exe はこのフォルダーの中にあるので、Node が確認とショートカットの削除を終えて
// 0 で終わってから、CMD がフォルダーごと消す。CMD は消そうとしている自分の場所(%~dp0)を Node に渡し、
// Node はそこが本物のインストール先そのもの(途中にジャンクションなどもない)ときだけ 0 を返す
// (CMD を別の場所へ写して押しても、その場所を消さない)。
// 消すのは終了コードがちょうど 0 のときだけ(指摘4。`if errorlevel 1` は負の終了コードを素通りさせる)。
const UNINSTALL_DELETE_LINE = '(goto) 2>nul & (for /l %%i in (1,1,10) do if exist "%~dp0." (rmdir /s /q "%~dp0." 2>nul & if exist "%~dp0." ping -n 2 127.0.0.1 >nul))'
  + ` & if exist "%~dp0." (echo. & echo   ${APP_NAME}: some files are in use and could not be deleted.`
  + ' & echo   Close this window, then delete this folder: & echo   "%~dp0" & pause >nul)';
function uninstallerCmd() {
  const node = `.runtime\\${NODE_FOLDER}\\node.exe`;
  return [
    '@echo off',
    `rem ${APP_NAME} uninstaller. Keep this file ASCII-only (cmd.exe reads it in the console code page).`,
    `title ${APP_NAME}`,
    'set "SHITEI_LAUNCHED_BY=cmd"',
    'cd /d "%~dp0program" 2>nul || exit /b',
    `if not exist "${node}" exit /b`,
    // 「設定」→「アプリ」の一覧から開いたとき(lib/launch/app-list.js の FROM_APP_LIST)だけ、Node に印を渡す
    'set "from="',
    `if /i "%~1"=="${appList.FROM_APP_LIST}" set "from=--from-app-list"`,
    `"${node}" "scripts\\launch.js" --uninstall "%~dp0." %from%`,
    'if not "%errorlevel%"=="0" goto stop',
    'cd /d "%TEMP%"',
    // このCMD自身もフォルダーごと消えるので、バッチの実行を終えてから消す。終わったばかりの node.exe を
    // ウイルス対策などが一瞬つかんでいると node.exe だけ消せずに残るため(スマートアプリ
    // コントロールがオンのPCで実際に残った)、残っていれば1秒おきに10回まで消し直す。それでも残れば、
    // 手で消す場所を出して止まる(このCMDは英数字しか書けないので英語)。
    UNINSTALL_DELETE_LINE,
    ':stop',
    // 待つ前にインストール先の外へ出る(この窓が中にいると、ほかの窓のアンインストールがそのフォルダーを消せない)
    'set "code=%errorlevel%"',
    'cd /d "%TEMP%"',
    // 9 は launch.js が理由を表示済み
    'if "%code%"=="9" pause >nul',
    'exit /b',
    '',
  ].join('\r\n');
}

// Mac は管理者の権限が要らない ~/Applications(ホームの中の「アプリケーション」)に入れる
function installRoot(env = process.env, platform = process.platform) {
  if (platform === 'darwin') return env.HOME && path.isAbsolute(env.HOME) ? path.join(env.HOME, 'Applications', APP_NAME) : null;
  return env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs', APP_NAME) : null;
}

// Windows は大文字小文字を区別しない。Mac は区別する形式のディスクもあるので、そのまま比べる
function samePath(left, right, platform = process.platform) {
  if (platform !== 'win32') return path.resolve(left) === path.resolve(right);
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

// インストールできるのは、展開した配布版のフォルダー(インストール先そのものではない)から呼ばれたときだけ。
// 呼ぶのは <アプリの名前>をインストール.cmd(scripts/launch.js --install)。
function shouldInstall(programRoot, { env = process.env, platform = process.platform } = {}) {
  const target = installRoot(env, platform);
  const appDir = path.dirname(path.resolve(programRoot));
  return Boolean(runtimeLayout(platform)) && Boolean(target) && isDistributionRoot(programRoot) && !samePath(appDir, target, platform);
}

// ZIP を作った OS(lib/distribution/distribution.js が distribution.json に書く)。書いていない以前の ZIP は Windows 用
function releasePlatform(appDir) {
  return readRelease(appDir).os === 'mac' ? 'darwin' : 'win32';
}

// インストール先の同梱 node.exe で scripts/launch.js を動かすショートカットの中身。
// edition は ZIP の印の版(lib/rubrics/storagepaths.js の distributionEdition)。省いたときは動いているプログラムの版
function appShortcut(target, edition = EDITION) {
  const program = path.win32.join(target, 'program');
  return {
    target: path.win32.join(program, '.runtime', NODE_FOLDER, 'node.exe'),
    args: String.raw`"scripts\launch.js"`,
    workingDir: program,
    // 絵は窓の出し方と同じく、入れる ZIP の版のもの
    iconPath: path.win32.join(program, ...iconFilesFor(edition).tile.split('/')),
    name: APP_NAME,
    // 使う人に見せるのは画面の窓だけにする。起動できなかった理由は最小化した窓に出る(タスクバーから開ける)。
    // 医局版は Codex CLI の方式なので、AI の準備がまだなら起動のたびに窓で [y/N] を聞く。最小化すると答えるまで画面が開かないので、普通の窓にする
    show: edition === 'ikyoku' ? 'normal' : 'minimized',
  };
}

// ネットから来た印(Zone.Identifier)は写さない。印の付いたファイルをショートカットから開くと
// スマートアプリコントロールに止められるため(docs/DISTRIBUTION.md の検証の表)。
// fs.copyFile は印まで写すので、読み込んで新しいファイルとして書く。
// Mac では実行権限(同梱の node など)も写す。Mac の「ダウンロードした」印(quarantine)も、新しく書くので写らない。
// linkRoot を渡したときだけ(Mac の前の版の同梱 Node の引き継ぎ)、その中を指す相対のリンクを作り直す
// (npm が作る bin/codex など)。外を指すリンク・絶対パスのリンクは写さない。
/**
 * @param {string} source
 * @param {string} destination
 * @param {{linkRoot?: string|null}} [options]
 */
function copyFresh(source, destination, { linkRoot = null } = {}) {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    const link = linkRoot && process.platform !== 'win32' ? fs.readlinkSync(source) : null;
    // 文字の上でたどった先だけでなく、途中のリンクもすべてたどった実体の場所が linkRoot の中にあることを確かめる
    // (リンクを重ねて外を指す形を通さない。指す先がないリンクも写さない)
    /** @type {string|null} */
    let real = null;
    try { real = link && !path.isAbsolute(link) ? fs.realpathSync(source) : null; } catch { real = null; }
    const relative = real && path.relative(fs.realpathSync(/** @type {string} */ (linkRoot)), real);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`リンクはコピーできません：${source}`);
    // real があるのは link を読めたときだけ
    fs.symlinkSync(/** @type {string} */ (link), destination);
    return;
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) copyFresh(path.join(source, name), path.join(destination, name), { linkRoot });
  } else if (stat.isFile()) {
    fs.writeFileSync(destination, fs.readFileSync(source), { flag: 'wx', ...(process.platform !== 'win32' && { mode: stat.mode & 0o777 }) });
  }
}

// 前の版で取得した Codex など、新しい版にない同梱Nodeの中身を引き継ぐ(更新のたびに取り直さないため)。
function carryOver(oldDir, newDir, linkRoot = oldDir) {
  if (!fs.existsSync(oldDir) || !fs.existsSync(newDir)) return;
  for (const entry of fs.readdirSync(oldDir, { withFileTypes: true })) {
    const from = path.join(oldDir, entry.name);
    const to = path.join(newDir, entry.name);
    // リンク(Mac の bin/codex)は指す先がまだないと existsSync が偽になるので、lstat で有無を見る
    let present = true;
    try { fs.lstatSync(to); } catch { present = false; }
    if (!present) copyFresh(from, to, { linkRoot });
    else if (entry.isDirectory() && fs.lstatSync(to).isDirectory()) carryOver(from, to, linkRoot);
  }
}

// 更新のときの .runtime の引き継ぎ。新しい版と同じ名前の同梱 Node のフォルダーは、取得済みの Codex などを
// carryOver で引き継ぐ。名前の違う(版の違う)同梱 Node のフォルダーは写さない(直った穴を残した古い Node を
// インストール先に残さず、Codex の探し方が古いほうを先に見つけないため)。その中で取得した Codex だけは、
// Node の版に関わらず動くので、新しい版のフォルダーへ移す(更新のたびに取り直さないため)。
function carryOverRuntime(oldRuntime, newRuntime, platform) {
  if (!fs.existsSync(oldRuntime) || !fs.existsSync(newRuntime)) return;
  const current = runtimeLayout(platform).folder;
  const kind = (name) => name.replace(/^node-v\d+\.\d+\.\d+/, '');
  for (const entry of fs.readdirSync(oldRuntime, { withFileTypes: true })) {
    const from = path.join(oldRuntime, entry.name);
    if (entry.name !== current && /^node-v\d+\.\d+\.\d+-/.test(entry.name)) {
      // 同じ OS・CPU 用の前の版のフォルダーからだけ、Codex を移す
      if (entry.isDirectory() && kind(entry.name) === kind(current)) carryCodex(from, path.join(newRuntime, current), platform);
      continue;
    }
    const to = path.join(newRuntime, entry.name);
    let present = true;
    try { fs.lstatSync(to); } catch { present = false; }
    if (!present) copyFresh(from, to, { linkRoot: oldRuntime });
    else if (entry.isDirectory() && fs.lstatSync(to).isDirectory()) carryOver(from, to, oldRuntime);
  }
}

// 前の版の同梱 Node のフォルダー(oldFolder)から、AI の準備で取得した Codex の部品(シムと @openai/codex)だけを
// 新しい版のフォルダー(newFolder)へ写す。部品の場所は AI の準備と同じ一覧(lib/launch/node-ai-setup.js)から取る。
function carryCodex(oldFolder, newFolder, platform) {
  if (!fs.existsSync(newFolder)) return;
  const { bundledCodexParts } = require('./node-ai-setup');
  // 一覧は program/.runtime/<今の版>/ の下の場所で返るので、今の版のフォルダーから見た場所に直して使う
  const { runtime, shims, parts } = bundledCodexParts(path.dirname(path.dirname(newFolder)), platform);
  const codexParts = parts.filter((part) => shims.includes(part) || path.basename(part) === 'codex');
  for (const part of codexParts) {
    const relative = path.relative(runtime, part);
    const from = path.join(oldFolder, relative);
    const to = path.join(newFolder, relative);
    try { fs.lstatSync(from); } catch { continue; }
    // 前の版のフォルダー自身から部品の手前までに、リンク・ジャンクションがあれば写さない(外の中身を写さないため。
    // 部品そのもののリンク(Mac の bin/codex)は copyFresh が中を指すものだけを通す)
    if (linkOnTheWay(oldFolder, path.dirname(from))) continue;
    let present = true;
    try { fs.lstatSync(to); } catch { present = false; }
    if (present) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    copyFresh(from, to, { linkRoot: oldFolder });
  }
}

// from から to(from の中)までの途中のフォルダー(from と to を含む)に、リンク・ジャンクションか、読めない所があるか
function linkOnTheWay(from, to) {
  const relative = path.relative(from, to);
  const steps = relative ? relative.split(path.sep) : [];
  let current = from;
  for (const step of ['', ...steps]) {
    current = step ? path.join(current, step) : current;
    try { if (fs.lstatSync(current).isSymbolicLink()) return true; } catch { return true; }
  }
  return false;
}

function removeQuietly(target) {
  try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 }); return true; } catch { return false; }
}

// このアプリのインストールで作ったフォルダーか(配布版の印と、インストールで置くアンインストール.cmd
// ―以前の版では起動用EXE―があり、リンクではない)。
// これに当たらないフォルダーは、置き換えも削除もしない。
function isOurInstall(dir) {
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return false;
    if (!isDistributionRoot(path.join(dir, 'program'))) return false;
    return [UNINSTALLER, MAC_UNINSTALLER, LEGACY_LAUNCHER].some((name) => {
      try { return fs.statSync(path.join(dir, name)).isFile(); } catch { return false; }
    });
  } catch { return false; }
}

// 作業フォルダーの名前は、インストールで付ける形(8桁の16進数)に限る。利用者の「<アプリの名前>.old-backup」などは対象外。
const LEFTOVER_NAME = new RegExp(`^${APP_NAME}\\.(new|old)-[0-9a-f]{8}$`);

// 前回の中断の後始末。インストール先がなく、前の版(.old-…)だけが残っていれば、まずそれを元に戻す。
// そのうえで、作業用(.new-…)と、このアプリのものと確かめられた古い版(.old-…)だけを消す。
function recoverLeftovers(target) {
  const parent = path.dirname(target);
  if (!fs.existsSync(parent)) return;
  const leftovers = fs.readdirSync(parent).filter((name) => LEFTOVER_NAME.test(name)).map((name) => path.join(parent, name));
  const previous = leftovers.filter((dir) => /\.old-/.test(path.basename(dir)) && isOurInstall(dir))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
  if (!fs.existsSync(target) && previous.length) fs.renameSync(previous[0], target);
  for (const dir of leftovers) {
    if (!fs.existsSync(dir)) continue;
    if (/\.new-/.test(path.basename(dir)) || isOurInstall(dir)) removeQuietly(dir);
  }
}

// 同時に2つのインストールが走らないようにする。終わらずに残ったロックは、書いたプロセスが
// もう動いていなければ取り直す。アンインストールも同じロックを使う(lockUninstall)。
// 作った直後でまだ pid を書いていないロック(空・読めない)は、作られてから少しの間は使用中と見なす
// (ダブルクリックで2つの窓がほぼ同時に始まると、その間に奪えてしまうため)。
// 外すときは、中身が自分の pid のときだけ消す(取り直された他の窓のロックを消さない)。
const installBusy = (platform = process.platform) => `インストールが、ほかのウィンドウで進んでいます。\n終わるのを待ってから、もう一度\n${pressInstaller(platform)}`;
const UNWRITTEN_LOCK_GRACE_MS = 10000;
function acquireLock(target, busyMessage = installBusy()) {
  const lock = `${target}.install.lock`;
  const self = String(process.pid);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, self); } finally { fs.closeSync(fd); }
      return () => {
        try { if (fs.readFileSync(lock, 'utf8') === self) fs.rmSync(lock, { force: true }); } catch { /* もうない */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let text;
      let age;
      let mtimeMs;
      try {
        text = fs.readFileSync(lock, 'utf8');
        mtimeMs = fs.statSync(lock).mtimeMs;
        age = Date.now() - mtimeMs;
      } catch (readError) {
        if (readError.code === 'ENOENT') continue;
        throw readError;
      }
      const owner = /^\d+$/.test(text) ? Number(text) : 0;
      let alive = false;
      if (owner > 0) {
        try { alive = (process.kill(owner, 0), true); } catch { alive = false; }
      } else {
        alive = age < UNWRITTEN_LOCK_GRACE_MS;
      }
      if (alive) throw new Error(busyMessage);
      reclaimStaleLock(lock, { text, mtimeMs }, busyMessage);
    }
  }
  throw new Error(`インストールの準備ができませんでした。\nもう一度\n${pressInstaller()}`);
}

// 古いロックの取り直しは、取り直し用のロック(.reclaim)を取った1つの窓だけが行い、取った後にもう一度読んで、
// 確かめたときと同じ古いロック(中身と更新時刻が同じ)のときだけ消す。2つの窓が同時に取り直すと、片方が新しく
// 取ったロックをもう片方が消してしまい、両方が進めたため(Mac のアンインストールには
// Windows の名前付きパイプのような別の仕切りがない)。取り直しの途中で落ちて残った .reclaim は、10秒たったら消す。
function reclaimStaleLock(lock, seen, busyMessage) {
  const reclaim = `${lock}.reclaim`;
  try {
    fs.closeSync(fs.openSync(reclaim, 'wx'));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let age = 0;
    try { age = Date.now() - fs.statSync(reclaim).mtimeMs; } catch { return; }
    if (age < UNWRITTEN_LOCK_GRACE_MS) throw new Error(busyMessage);
    fs.rmSync(reclaim, { force: true });
    return;
  }
  try {
    let current;
    try { current = { text: fs.readFileSync(lock, 'utf8'), mtimeMs: fs.statSync(lock).mtimeMs }; } catch { return; }
    if (current.text === seen.text && current.mtimeMs === seen.mtimeMs) fs.rmSync(lock, { force: true });
  } finally {
    fs.rmSync(reclaim, { force: true });
  }
}

function install(programRoot, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  // 別の OS 用の ZIP の中身が動いたときは、何も写さずに止める
  if (releasePlatform(path.dirname(path.resolve(programRoot))) !== platform) {
    const [zip, want] = platform === 'darwin' ? ['Windows', 'Mac'] : ['Mac', 'Windows'];
    throw new Error(`このZIPは${zip}用です。\nダウンロードのページから、\n${want}用のZIPをダウンロードしてください。`);
  }
  // 対応外の macOS では、インストール先を作る前に止める(途中まで入れて、次の入れ直しを妨げる残りを作らない)
  // 版は今動いている Mac のもの(Windows の PC で Mac の分岐を試すときは、テストが osRelease で渡す)
  const osRelease = options.osRelease ?? (process.platform === 'darwin' ? os.release() : null);
  if (platform === 'darwin' && osRelease !== null && !macOsSupported(osRelease)) {
    throw new Error(unsupportedMacMessage(osRelease));
  }
  const target = installRoot(env, platform);
  if (!target) throw new Error('インストール先を決められませんでした。');
  assertNoLinks(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const release = acquireLock(target, installBusy(platform));
  try { return installLocked(programRoot, target, env, { ...options, platform }); } finally { release(); }
}

// ZIP の版(医局版か)。印の読み方は lib/rubrics/storagepaths.js の distributionEdition と同じ
function releaseEdition(appDir) {
  return readRelease(appDir).edition === 'ikyoku' ? 'ikyoku' : 'standard';
}

// ZIPを作るときに入れた版番号と作成日(lib/distribution/distribution.js)。読めなければ空にする。
function readRelease(appDir) {
  try { return JSON.parse(fs.readFileSync(path.join(appDir, 'program', 'distribution.json'), 'utf8')) || {}; } catch { return {}; }
}

// 「1.2.3」の形の版番号を比べる。どちらかが読めないときは null(比べずに入れ替える)。
// 各部分は6桁まで(大きすぎる数は Number で同じ値に丸まり、違う版を同じと誤るため。lib/distribution/distribution.js と同じ形)。
function compareVersions(a, b) {
  const parse = (value) => (/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(String(value)) ? String(value).split('.').map(Number) : null);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function installLocked(programRoot, target, env, options) {
  const { platform } = options;
  const appDir = path.dirname(path.resolve(programRoot));
  recoverLeftovers(target);
  if (fs.existsSync(target) && !isOurInstall(target)) {
    throw new Error(`インストール先に、${APP_NAME}が作成したものではないフォルダーがあります。\n${target}\n中身を確認し、移動するか削除してから、もう一度\n${pressInstaller(platform)}`);
  }
  // 古いZIPの <アプリの名前>をインストール.cmd を押して、インストール済みの新しい版を古い版で上書きしないようにする
  // (自動更新のアプリに慣れていると、前にダウンロードしたZIPをもう一度押しがちなため)。
  // 同じ版なら入れ直し、版番号が読めないときは従来どおり入れ替える。
  const order = fs.existsSync(target) ? compareVersions(readRelease(appDir).version, readRelease(target).version) : null;
  if (order === -1) {
    throw new Error(`インストール済みの ver ${readRelease(target).version} より古いZIPです。\nダウンロードのページから、\n最新のZIPをダウンロードして展開し、\n${pressInstaller(platform)}`);
  }
  const suffix = crypto.randomBytes(4).toString('hex');
  const staging = `${target}.new-${suffix}`;
  const previous = `${target}.old-${suffix}`;
  const updated = fs.existsSync(target);
  // Mac は動いている前の版のフォルダーでも名前を変えられてしまうので、前の版が動いていれば(画面を開く前の
  // AI の準備の途中も含む)入れ替えずに止める
  if (updated && platform === 'darwin' && runningPids(path.join(target, 'program')).length) throw inUseError(platform);
  try {
    // 写すのは ZIP に入れたもの(program と上の階の文書)だけ。ZIP をダウンロードなどの既存のフォルダーへ直に展開すると、
    // そのフォルダーのほかのファイル(レポートなど)まで写してしまうため。インストール用のCMD・以前のZIPの予備は写さない
    fs.mkdirSync(staging);
    for (const name of INSTALLED_FROM_ZIP) {
      if (fs.existsSync(path.join(appDir, name))) copyFresh(path.join(appDir, name), path.join(staging, name));
    }
    const layout = runtimeLayout(platform);
    // layout がある OS では runtimePath は null を返さない
    const node = /** @type {string} */ (runtimePath(path.join(staging, 'program'), platform, layout.node));
    if (!fs.readFileSync(/** @type {string} */ (runtimePath(programRoot, platform, layout.node))).equals(fs.readFileSync(node))) {
      throw new Error('コピーしたNode.jsが元のファイルと一致しません。');
    }
    // Mac 用の ZIP には Apple Silicon 用と Intel 用の同梱 Node が両方入っている。入口が選んだ(今動いている)ほうだけを残す
    // 起動用の .app・アンインストールも、残したほうを指す(macNodeRelative)
    if (platform === 'darwin') {
      for (const arch of MAC_ARCHES) {
        const other = runtimeLayout(platform, arch).folder;
        if (other !== layout.folder) fs.rmSync(path.join(staging, 'program', '.runtime', other), { recursive: true, force: true });
      }
    }
    if (updated) carryOverRuntime(path.join(target, 'program', '.runtime'), path.join(staging, 'program', '.runtime'), platform);
    if (platform === 'darwin') {
      writeExecutable(path.join(staging, MAC_UNINSTALLER), uninstallerCommand());
      writeMacApp(path.join(staging, MAC_APP), readRelease(appDir).version);
    } else {
      fs.writeFileSync(path.join(staging, UNINSTALLER), uninstallerCmd());
      // リンク先は入れ替えたあとの場所で書く(作れなければ、起動し直せないのでインストールしない)
      // インストール直後の起動はこれを開く。インストールの案内を読めるよう、窓は通常の大きさで出す
      writeShortcut(path.join(staging, APP_SHORTCUT), { ...appShortcut(target, releaseEdition(appDir)), show: 'normal' });
    }
  } catch (error) {
    removeQuietly(staging);
    throw Object.assign(new Error(error.message), { cause: error });
  }
  // 入れ替えは名前の変更だけで行い、失敗したら前の版に戻す。前の版を開いたままだと名前を変えられない。
  if (updated) {
    try { fs.renameSync(target, previous); } catch (error) {
      removeQuietly(staging);
      throw inUseError(platform, error);
    }
  }
  try { fs.renameSync(staging, target); } catch (error) {
    // 前の版を戻せなくても消さない。次のインストールの最初に recoverLeftovers が戻す。
    if (updated) { try { fs.renameSync(previous, target); } catch { /* 次回に戻す */ } }
    removeQuietly(staging);
    throw Object.assign(new Error(error.message), { cause: error });
  }
  if (updated) removeQuietly(previous);

  const launcher = path.join(target, platform === 'darwin' ? MAC_APP : APP_SHORTCUT);
  const shortcuts = [];
  // Mac はデスクトップ・Dock に置かない(.app はインストール先にあり、Spotlight で見つかる。Dock へは利用者が置ける)
  const dirs = platform === 'darwin' ? {} : (options.shortcutDirs || shortcutDirs)({ env });
  const app = platform === 'darwin' ? null : appShortcut(target, releaseEdition(appDir));
  const marker = Buffer.from(target, 'utf16le');
  if (dirs.desktop && fs.existsSync(dirs.desktop)) {
    try {
      writeShortcut(path.join(dirs.desktop, `${APP_NAME}.lnk`), app);
      shortcuts.push(dirs.desktop);
    } catch { /* ショートカットがなくても、インストール先の中のショートカットから起動できる */ }
  }
  // スタートメニューは「<アプリの名前>」フォルダーにまとめ、起動とアンインストールを入れる(一覧を1行で済ませる。
  // 中の「<アプリの名前>」はスタートの先頭やタスクバーにピン留めできる)。
  // アンインストールの入口はデスクトップには置かない。
  if (dirs.programs && fs.existsSync(dirs.programs)) {
    for (const legacy of [`${APP_NAME}.lnk`, `${UNINSTALL_SHORTCUT}.lnk`]) removeOurShortcut(path.join(dirs.programs, legacy), marker);
    const menu = path.join(dirs.programs, START_MENU_FOLDER);
    try {
      assertNoLinks(menu);
      fs.mkdirSync(menu, { recursive: true });
      writeShortcut(path.join(menu, `${APP_NAME}.lnk`), app);
      shortcuts.push(menu);
      writeShortcut(path.join(menu, `${UNINSTALL_SHORTCUT}.lnk`), { target: path.join(target, UNINSTALLER), name: UNINSTALL_SHORTCUT });
      // 展開したフォルダーを消すと使い方.txt も消えるので、インストール先の使い方をここから開けるようにする
      writeShortcut(path.join(menu, `${GUIDE_SHORTCUT}.lnk`), { target: path.join(target, GUIDE), name: GUIDE_SHORTCUT });
    } catch { /* なくても、デスクトップのショートカットやインストール先から起動・アンインストールできる */ }
  }
  // タスクバーにピン留めしたものは、Windows がショートカットの写しを持ち、同梱 Node の場所(版の入ったフォルダー名)を
  // 指したままになる。版が変わると古い場所を指して起動できないので、このインストール先の起動のショートカットの写し
  // (pinnedLauncher)だけを書き直す。
  if (dirs.taskbar && fs.existsSync(dirs.taskbar)) {
    let names = [];
    try { names = fs.readdirSync(dirs.taskbar).filter((name) => /\.lnk$/i.test(name)); } catch { /* 読めなければ触らない */ }
    for (const name of names) {
      const file = path.join(dirs.taskbar, name);
      try {
        if (fs.lstatSync(file).isFile() && pinnedLauncher(fs.readFileSync(file), target)) writeShortcut(file, app);
      } catch { /* 書き直せなくても、デスクトップとスタートメニューから起動できる */ }
    }
  }
  // 案内に出す版番号と作成日(lib/distribution/distribution.js が ZIP を作るときに入れる)
  let release = {};
  try { release = JSON.parse(fs.readFileSync(path.join(target, 'program', 'distribution.json'), 'utf8')); } catch { /* 出さない */ }
  // 案内は比べた結果に合わせる。版番号が読めず比べられなかった入れ替えを「新しい版」と言わない
  const note = { updated, same: updated && order === 0, newer: updated && order === 1, shortcuts: shortcuts.length > 0, version: release.version || null, built: release.built || null, ...(platform === 'darwin' && { mac: true }) };
  fs.writeFileSync(path.join(target, NOTE_FILE), JSON.stringify(note));
  return { target, launcher, updated, shortcuts };
}

// インストール先から動いているかを確かめる。違う場所では何も消さない(アンインストール.cmd がそこを消すため)。
function isInstalledRoot(programRoot, env = process.env, platform = process.platform) {
  const target = installRoot(env, platform);
  return Boolean(target) && isDistributionRoot(programRoot) && samePath(path.dirname(path.resolve(programRoot)), target, platform);
}

// アンインストールのうち、Node が行う部分。ショートカット(このインストール先を指すものだけ)と、前回の失敗で
// 残った作業フォルダーを消す。インストール先のフォルダーは、Node が終わった後に アンインストール.cmd が消す。
// 追加ルール・設定とログイン情報は removeUserData が消す。
// アンインストール.cmd が消そうとしている場所(cmdDir)が、本物のインストール先そのものかを確かめる。
// 名前の一致だけでなく、途中にジャンクションなどがなく、実体の場所も Node 自身の場所と同じこと。
function assertUninstallDir(programRoot, cmdDir, env = process.env, platform = process.platform) {
  const target = installRoot(env, platform);
  const appDir = path.dirname(path.resolve(programRoot));
  const ok = (() => {
    if (!target || !cmdDir || !samePath(cmdDir, target, platform) || !samePath(appDir, target, platform)) return false;
    try { assertNoLinks(path.resolve(cmdDir)); } catch { return false; }
    try { return samePath(fs.realpathSync.native(cmdDir), fs.realpathSync.native(appDir), platform) && isOurInstall(target); } catch { return false; }
  })();
  if (!ok) throw new Error(`インストールした${APP_NAME}のフォルダーから開いてください。`);
}

// アンインストールの窓が同時に2つ動かないようにする。2つ目の窓の node.exe が
// 確認を待っている間に1つ目がフォルダーを消すと、動いている node.exe のある node フォルダーだけが残るため。
// 確認を聞く前に取り、Node が終わる前に外す。
// アンインストールどうしは名前付きパイプで分ける。パイプはプロセスが終われば OS が外すので、古いロックの
// 取り直しが2つの窓で重なる隙間がない。インストールとはファイルのロックで分ける。
const UNINSTALL_BUSY = 'アンインストールかインストールが、\nほかのウィンドウで進んでいます。\nこのウィンドウを閉じて、\nそちらで続けてください。';
// Mac は名前付きパイプがない(代わりの UNIX ソケットは、落ちたときにファイルが残って次から使えなくなる)ので、
// ファイルのロック(書いたプロセスが動いているかを確かめる)だけで分ける。
async function lockUninstall(env = process.env, platform = process.platform) {
  const target = installRoot(env, platform);
  if (!target) throw new Error('インストール先を決められませんでした。');
  if (platform !== 'win32') return acquireLock(target, UNINSTALL_BUSY);
  const id = crypto.createHash('sha256').update(path.resolve(target).toLowerCase()).digest('hex').slice(0, 16);
  const server = require('node:net').createServer();
  try {
    await new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
      server.once('error', reject);
      server.listen(`\\\\.\\pipe\\${APP_NAME}-uninstall-${id}`, resolve);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error(UNINSTALL_BUSY);
    throw error;
  }
  server.unref();
  let releaseFile;
  try { releaseFile = acquireLock(target, UNINSTALL_BUSY); } catch (error) { server.close(); throw error; }
  return () => { releaseFile(); server.close(); };
}

function uninstall(programRoot, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  if (!isInstalledRoot(programRoot, env, platform)) throw new Error(`インストールした${APP_NAME}のフォルダーから開いてください。`);
  assertUninstallDir(programRoot, options.cmdDir, env, platform);
  const target = installRoot(env, platform);
  if (!target) throw new Error('インストール先を決められませんでした。');
  const marker = Buffer.from(target, 'utf16le');
  const removed = [];
  // Mac はインストール先の外に何も置かないので、ここで消すのは作業フォルダーの残りだけ
  const dirs = platform === 'darwin' ? {} : (options.shortcutDirs || shortcutDirs)({ env });
  const menu = dirs.programs ? path.join(dirs.programs, START_MENU_FOLDER) : null;
  // 以前の版はスタートメニューの直下に置いていたので、そこも見る
  for (const dir of [dirs.desktop, dirs.programs, menu]) {
    if (!dir) continue;
    for (const name of [`${APP_NAME}.lnk`, `${UNINSTALL_SHORTCUT}.lnk`, `${GUIDE_SHORTCUT}.lnk`]) {
      const file = path.join(dir, name);
      if (removeOurShortcut(file, marker)) removed.push(file);
    }
  }
  // スタートメニューのフォルダーは、空になったときだけ消す(利用者が足したものは残す)
  if (menu) { try { fs.rmdirSync(menu); } catch { /* 空でない・ない */ } }
  recoverLeftovers(target);
  return removed;
}

// アンインストールでは、使うのをやめるときにデータを残さないよう、追加ルール・設定とログイン情報も消す
// (更新はアンインストールを通らないので、追加ルールは引き継がれる)。
// ホームのフォルダー(lib/shared/app-name.js の APP_HOME_FOLDER)には、署名の鍵など利用者のデータが置かれていることがあるので、
// このアプリが書くログイン関係のファイルだけを決まった名前で消し、空になったときだけフォルダーも消す。
// 以前の版の保存先(ドキュメントの下。lib/rubrics/storagepaths.js の PREVIOUS_LOCAL_RULES_FOLDER)は消さない。OneDrive の中のことが多く、消すと同期している別の PC や
// クラウドの写しからも消えるため。
const APP_HOME_FILE = /^(?:(?:siwc-credentials|siwc-host|siwc-welcome|codex-verified)\.json(?:\.\d+(?:\.[0-9a-f]{8})?\.tmp)?|\.write-check\.\d+\.[0-9a-f]{8}\.tmp(?:\.\d+\.[0-9a-f]{8}\.tmp)?)$/;

// Windows の「設定」→「アプリ」の一覧に載せる・外す(lib/launch/app-list.js)。
// レジストリを書くので、インストール・アンインストールの本体(テストが実際のフォルダーで動かす)には入れず、
// 入口(scripts/launch.js)から呼ぶ。載せられなくても、スタートメニューから起動・アンインストールできる
/**
 * @param {string} target
 * @param {{ env?: Record<string, string|undefined>, run?: (args: string[]) => void }} [options]
 */
function registerInAppList(target, options = {}) {
  appList.registerApp({
    target,
    uninstaller: path.win32.join(target, UNINSTALLER),
    icon: path.win32.join(target, 'program', ICON),
    version: readRelease(target).version || null,
    env: options.env,
    run: options.run,
  });
}
/** @param {{ env?: Record<string, string|undefined>, run?: (args: string[]) => void }} [options] */
function unregisterFromAppList(options = {}) { return appList.unregisterApp(options); }

// Mac の分岐は、インストール先の決め方(installRoot)と同じ path で比べる
function isInside(child, parent, platform) {
  const paths = platform === 'win32' ? path.win32 : path;
  const relative = paths.relative(paths.resolve(parent), paths.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !paths.isAbsolute(relative));
}

// 消すときは、途中にリンク・ジャンクションがなく、本物のフォルダーであることを確かめる(ほかの場所を消さないため)。
// 結果は 'none'(なかった)・'removed'・'failed'
function realDirectory(dir) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) { return error.code === 'ENOENT' ? 'none' : 'failed'; }
  if (!stat.isDirectory()) return 'failed';
  try { assertNoLinks(dir); } catch { return 'failed'; }
  return 'ok';
}

// 消す前の確かめで止めたとき(リンク・インストール先と重なる形など)は、フォルダーの場所でなく、
// 中にあるこのアプリのファイルの場所だけを示す(フォルダーを示すと、その先やほかのファイルごと手で消されうるため)
const RULES_FILES = ['追加ルール.md', '設定.json'];
const APP_HOME_FILES = ['siwc-credentials.json', 'siwc-host.json', 'siwc-welcome.json', 'codex-verified.json'];
// ないと確かめられたものだけを外す(アクセスを拒否されたなど、確かめられないものは残っているとみなして示す)
function existingFiles(dir, names) {
  return names.map((name) => path.join(dir, name)).filter((file) => {
    try { fs.lstatSync(file); return true; } catch (error) { return error.code !== 'ENOENT' && error.code !== 'ENOTDIR'; }
  });
}

function removeRulesDir(dir, target, platform) {
  if (!dir) return { state: 'none', failed: [] };
  // 保存先がインストール先と重なる形(環境変数の取り違えなど)では、インストール先を消さない
  const overlaps = target && (isInside(dir, target, platform) || isInside(target, dir, platform));
  const state = overlaps ? 'failed' : realDirectory(dir);
  if (state === 'failed') return { state, failed: existingFiles(dir, RULES_FILES) };
  if (state !== 'ok') return { state, failed: [] };
  // このフォルダーはこのアプリだけのものなので、消し残したときはフォルダーの場所を示す
  try { fs.rmSync(dir, { recursive: true, maxRetries: 3 }); return { state: 'removed', failed: [] }; } catch { return { state: 'failed', failed: [dir] }; }
}

// 決まった名前のファイルだけを1つずつ消す(1つ消せなくても残りは試す)。空になったときだけフォルダーも消す。
// 消せなかったときはファイルの場所を返す(フォルダーの場所を示すと、利用者のほかのファイルごと消されうるため)
function removeNamedFiles(dir, matches, target, platform) {
  if (!dir) return { state: 'none', failed: [] };
  const overlaps = target && (isInside(dir, target, platform) || isInside(target, dir, platform));
  const state = overlaps ? 'failed' : realDirectory(dir);
  if (state === 'failed') return { state, failed: existingFiles(dir, APP_HOME_FILES) };
  if (state !== 'ok') return { state, failed: [] };
  let names;
  try { names = fs.readdirSync(dir); } catch { return { state: 'failed', failed: existingFiles(dir, APP_HOME_FILES) }; }
  let removed = false;
  /** @type {string[]} */
  const failed = [];
  for (const name of names) {
    if (!matches(name)) continue;
    try { fs.rmSync(path.join(dir, name), { force: true }); removed = true; } catch { failed.push(path.join(dir, name)); }
  }
  try { fs.rmdirSync(dir); } catch { /* ほかのファイルが残っている */ }
  if (failed.length) return { state: 'failed', failed };
  return { state: removed ? 'removed' : 'none', failed };
}

// 消せなかった場所を返す(アンインストールは続け、場所を示して手で消してもらう)
function removeUserData(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const target = installRoot(env, platform);
  let rulesDir = options.rulesDir;
  if (rulesDir === undefined) {
    try { rulesDir = distributionLocalRulesDir({ env, platform, ...(options.home && { home: options.home }) }); } catch { rulesDir = null; }
  }
  const appHome = resolveAppHome(options);
  const rules = removeRulesDir(rulesDir, target, platform);
  const home = removeNamedFiles(appHome, (name) => APP_HOME_FILE.test(name), target, platform);
  return { removed: rules.state === 'removed' || home.state === 'removed', failed: [...rules.failed, ...home.failed] };
}

function resolveAppHome(options) {
  if (options.appHome !== undefined) return options.appHome;
  // OS のアカウントの情報を読めないときも、ホームの決まった場所を試す
  try { return require('./apphome').defaultAppHomeDir(); } catch { return path.join(os.homedir(), require('./apphome').APP_HOME_FOLDER); }
}

// ログアウトもホームのフォルダー(APP_HOME_FOLDER)のファイルを消し・書くので、removeUserData と同じ確かめ
// (リンク・ジャンクションがない、インストール先と重ならない)に通るときだけ行う。フォルダーがないときも行ってよい
function appHomeRemovable(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const appHome = resolveAppHome(options);
  if (!appHome) return false;
  const target = installRoot(env, platform);
  if (target && (isInside(appHome, target, platform) || isInside(target, appHome, platform))) return false;
  return realDirectory(appHome) !== 'failed';
}

// このインストール先を指すショートカットだけを消す(ほかのアプリの同じ名前のショートカットには触れない)。
// ショートカット(の写し)が、このインストール先の起動のショートカットか。リンク先は保存の仕方で形が変わる
// (自前のものは UTF-16 の絶対パス、Windows が保存し直したものは ANSI の絶対パスか、相対パスと階層ごとの名前だけ)ので、
// どの形でも UTF-16 で入る作業フォルダー(<インストール先>\program)と引数(launch.js)の両方で見分ける。
// アンインストールなどのピン留めは作業フォルダーが違い、名前の続く別のフォルダー(…<アプリの名前>2)は作業フォルダーが一致しない。
function pinnedLauncher(bytes, target) {
  return bytes.includes(Buffer.from(path.win32.join(target, 'program'), 'utf16le'))
    && bytes.includes(Buffer.from(appShortcut(target).args, 'utf16le'));
}

function removeOurShortcut(file, marker) {
  try {
    if (fs.readFileSync(file).includes(marker)) { fs.rmSync(file, { force: true }); return true; }
  } catch { /* ないものは飛ばす */ }
  return false;
}

// インストール先の中のショートカット(<アプリの名前>.lnk)を、ダブルクリックと同じくエクスプローラー経由で開き、新しい窓で起動する。
// Mac はインストール先の <アプリの名前>.app を open で開く(ダブルクリックと同じ。新しいターミナルの窓で起動する)。
function relaunch(launcher, options = {}) {
  const opener = (options.platform || process.platform) === 'darwin'
    ? '/usr/bin/open' : path.join(process.env.SystemRoot || String.raw`C:\Windows`, 'explorer.exe');
  const child = (options.spawn || spawn)(opener, [launcher], { detached: true, stdio: 'ignore', shell: false });
  child.unref?.();
}

// インストール直後の起動で一度だけ出す案内。読んだら消す。
function takeInstallNote(programRoot) {
  if (!isDistributionRoot(programRoot)) return null;
  const file = path.join(path.dirname(path.resolve(programRoot)), NOTE_FILE);
  try {
    const note = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file, { force: true });
    return note;
  } catch { return null; }
}

// ---- Mac 版 ----

// 動いている間の印。Mac のインストール先から起動したときだけ、program に .running-<pid> を置き、終わるときに消す
// (scripts/launch.js)。インストール・アンインストールは、動いているプロセスの印があれば止める。落ちて残った印は、
// その pid のプロセスがもう動いていなければ無視する。
const RUNNING_MARK = /^\.running-(\d+)$/;
function markRunning(programRoot, pid = process.pid) {
  const file = path.join(programRoot, `.running-${pid}`);
  fs.writeFileSync(file, '');
  return () => { try { fs.rmSync(file, { force: true }); } catch { /* もうない */ } };
}

// 印を置くのも確かめるのも同じ利用者のプロセスなので、合図を送る権限のないプロセス(EPERM。別の利用者・OS のもの)は
// このアプリではない(窓ごと強制終了・電源断で消えずに残った印の pid が、再起動の後に OS のプロセスに
// 使い回されると、以前は EPERM を「動いている」と見なしていたため、入れ直し・アンインストールが止まり続けうる形だった。
// インストールのロック(acquireLock)は前から EPERM を「動いていない」と見ている)
function runningPids(programRoot, { exclude = process.pid } = {}) {
  let names = [];
  try { names = fs.readdirSync(programRoot); } catch { return []; }
  return names.map((name) => RUNNING_MARK.exec(name)).filter(Boolean).map((match) => Number(/** @type {RegExpExecArray} */ (match)[1]))
    .filter((pid) => {
      if (pid === exclude) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
}

function writeExecutable(file, text) {
  fs.writeFileSync(file, text, { flag: 'wx', mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

// sh に埋め込む同梱 Node の場所。こちらで決めた値だけを使い、引用を崩す文字がないことを確かめる
function macNodeRelative() {
  const layout = runtimeLayout('darwin');
  const value = `.runtime/${layout.folder}/${layout.node}`;
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) throw new Error('起動用のファイルを作成できませんでした。');
  return value;
}

// インストール先のアンインストール(Windows の アンインストール.cmd にあたる)。Node が確認と、消す場所が本物の
// インストール先かの確認を終えて 0 で終わったときだけ、このフォルダーを消す。自分の場所は pwd -P で実体の場所にして渡す
// (途中にリンクがあれば Node 側の確認が通らず、何も消さない)。改行は LF だけにする(CRLF では sh が動かない)。
function uninstallerCommand() {
  const node = macNodeRelative();
  return [
    '#!/bin/sh',
    `# ${APP_NAME} のアンインストール(macOS)。消すのは Node の確認が 0 で終わったときだけ。`,
    'dir="$(cd "$(dirname "$0")" && pwd -P)" || exit 1',
    'cd "$dir/program" 2>/dev/null || exit 1',
    `[ -x "./${node}" ] || exit 1`,
    `SHITEI_LAUNCHED_BY=cmd "./${node}" "scripts/launch.js" --uninstall "$dir"`,
    '[ "$?" -eq 0 ] || exit 1',
    'cd / || exit 1',
    'rm -rf "$dir"',
    'if [ -e "$dir" ]; then',
    '  echo ""',
    '  echo "  一部のファイルを削除できませんでした。"',
    '  echo "  このウィンドウを閉じてから、"',
    '  echo "  次のフォルダーを削除してください。"',
    '  echo "  $dir"',
    '  exit 1',
    'fi',
    `echo "  ${APP_NAME}をアンインストールしました。"`,
    'echo "  このウィンドウは閉じてかまいません。"',
    '',
  ].join('\n');
}

// <アプリ名>.app の中で、ターミナルに開かせる起動用の .command(Windows のショートカットにあたる)
function macLauncherCommand() {
  return [
    '#!/bin/sh',
    `# ${APP_NAME} の起動(macOS)。${MAC_APP} から開かれる。`,
    'cd "$(dirname "$0")/../../../program" 2>/dev/null || exit 1',
    `SHITEI_LAUNCHED_BY=cmd exec "./${macNodeRelative()}" "scripts/launch.js"`,
    '',
  ].join('\n');
}

// .app の本体。本体はターミナルの窓で動かすので、ターミナルで起動用の .command を開くだけにする
// (open -a は Apple Event を使わないので、「ターミナルを操作する許可」の確認は出ない)
function macAppStub() {
  return ['#!/bin/sh', `exec /usr/bin/open -a Terminal "$(dirname "$0")/../Resources/${MAC_LAUNCHER}"`, ''].join('\n');
}

function macInfoPlist(version) {
  const plain = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(String(version)) ? String(version) : '0.0.0';
  const entries = [
    ['CFBundleExecutable', APP_NAME], ['CFBundleIconFile', APP_NAME], ['CFBundleIdentifier', MAC_BUNDLE_ID],
    ['CFBundleName', APP_NAME], ['CFBundleDisplayName', APP_NAME], ['CFBundlePackageType', 'APPL'],
    ['CFBundleShortVersionString', plain], ['CFBundleVersion', plain], ['LSMinimumSystemVersion', `${MAC_MIN_MAJOR}.0`],
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...entries.flatMap(([key, value]) => [`  <key>${key}</key>`, `  <string>${value}</string>`]),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// staging の中に <アプリの名前>.app を作る。アイコンは配布物の版の ICNS(lib/shared/brand.js。なければ付けない)
function writeMacApp(appDir, version) {
  const contents = path.join(appDir, 'Contents');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(contents, 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), macInfoPlist(version), { flag: 'wx' });
  writeExecutable(path.join(contents, 'MacOS', APP_NAME), macAppStub());
  writeExecutable(path.join(contents, 'Resources', MAC_LAUNCHER), macLauncherCommand());
  const icon = path.join(path.dirname(appDir), 'program', ...MAC_ICON);
  if (fs.existsSync(icon)) fs.writeFileSync(path.join(contents, 'Resources', `${APP_NAME}.icns`), fs.readFileSync(icon), { flag: 'wx' });
}

module.exports = {
  MAC_APP, MAC_INSTALLER, MAC_UNINSTALLER, acquireLock, inUseError, inUseMessage, installerName, markRunning, reclaimStaleLock, restartHint, runningPids, macAppStub, macInfoPlist, macLauncherCommand, uninstallerCommand,
  INSTALLED_FROM_ZIP, INSTALLER_CMD, NODE_FOLDER, UNINSTALLER, appShortcut, assertUninstallDir, carryOver, carryOverRuntime, copyFresh, pinnedLauncher, install, installRoot, isInstalledRoot,
  compareVersions, isOurInstall, lockUninstall, registerInAppList, unregisterFromAppList, macOsMajor, macOsSupported, appHomeRemovable, relaunch, removeUserData, shouldInstall, takeInstallNote, uninstall, uninstallerCmd,
};
