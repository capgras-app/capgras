'use strict';

// 評価基準と追加ルールの置き場所。開発版の追記は本体フォルダーの rubrics に置き、
// 配布版は %LOCALAPPDATA%\<アプリの名前>(Mac は ~/Library/Application Support/<アプリの名前>)に置く
// (新しい版へ差し替えても引き継ぐため。docs/DISTRIBUTION.md)。
// テストでは、明示した評価基準フォルダーを優先する。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { LOCAL_RUBRIC_NAME } = require('./localrules');
const { APP_NAME, STORE_DATA_FOLDER } = require('../shared/app-name');
const { CHANNELS, DISTRIBUTION_MARKER, EDITIONS, distributionChannel, distributionEdition, isDistributionRoot } = require('../shared/edition');

const ROOT = path.join(__dirname, '..', '..');
const MAX_LOCAL_RULE_BYTES = 512 * 1024;
const LOCAL_RULES_FOLDER = APP_NAME;
// 以前の版がドキュメントに置いた追加ルールのフォルダー。写す元を探すときだけ使い、アプリの名前とは別に持つ
const PREVIOUS_LOCAL_RULES_FOLDER = 'ShiteiNote';
// Microsoft Store 版の追加ルール・設定の保存先。パッケージのアプリは %LOCALAPPDATA% の既存のファイルを読めてしまうので、
// ZIP 版(LOCAL_RULES_FOLDER)のものを読まないよう、別の名前にする(書くと Windows がパッケージ専用の場所へ振り替える)。
const STORE_LOCAL_RULES_FOLDER = STORE_DATA_FOLDER;
// Store 版で、上の保存先の下に置く ChatGPT のログインの控え。
// アンインストールで Store が消すのはアプリ専用の保存場所だけなので、ホーム(~/.<小文字の名前>)に残さない
const STORE_LOGIN_FOLDER = 'login';
const SHELL_FOLDERS_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`;

function storageError() {
  return Object.assign(new Error('LOCAL_RULES_UNAVAILABLE'), {
    code: 'LOCAL_RULES_UNAVAILABLE', status: 503,
    publicMessage: `追加ルールのファイルを読み書きできません。保存場所とアクセス権を確認して、${APP_NAME}を起動し直してください。`,
  });
}

// ジャンクションも含め、既存の親から対象までリンクをたどらない。
// ただし Mac・Linux で root(OS)が持つリンクは通す。Mac は /var・/tmp が /private の下を指すリンクで、
// 一時フォルダーなどがその下にある。利用者や利用者の権限で動くものが作るリンクは、その利用者の持ち物になる
// OS のリンクを通すときは、その先と残りの道筋を同じ決まりで頭から確かめ直す
// (OS のリンクの先に利用者のリンクがあれば、それも拒む)。
const MAX_SYSTEM_LINKS = 8;
function assertNoLinks(target, options = {}) {
  const { platform = process.platform, lstat = fs.lstatSync, readlink = fs.readlinkSync, depth = 0 } = options;
  const absolute = path.resolve(target);
  const { root } = path.parse(absolute);
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = lstat(current); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!stat.isSymbolicLink()) continue;
    if (platform === 'win32' || stat.uid !== 0 || depth >= MAX_SYSTEM_LINKS) throw storageError();
    // 先に「..」があると、確かめる前に消えた途中のリンクを OS はたどるので、そういう OS のリンクは通さない
    // (Mac の /var → private/var などには「..」はない)
    const to = readlink(current);
    if (String(to).split(/[\\/]/).includes('..')) throw storageError();
    const next = path.resolve(path.dirname(current), to, ...parts.slice(index + 1));
    return assertNoLinks(next, { ...options, depth: depth + 1 });
  }
}

function resolveStoragePaths(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const rubricsDir = path.resolve(options.rubricsDir || path.join(root, 'rubrics'));
  return { rubricsDir, localRulesDir: path.resolve(options.localRulesDir || rubricsDir) };
}

// 配布の印の読み方は lib/shared/edition.js(名前の部品と同じ読み方にするため)。ここからも同じものを渡す
// 「ドキュメント」は OneDrive などへ移されていることがあるので、%USERPROFILE%\Documents と決めつけない。
// reg query の出力は画面の文字コードで日本語のフォルダー名が化けるため、UTF-16 で書き出す reg export を使う。
// 書き出すのはフォルダーの場所だけで、患者情報は含まない。
function exportShellFolders() {
  const file = path.join(os.tmpdir(), `shell-folders-${crypto.randomUUID()}.reg`);
  try {
    const result = spawnSync(path.join(process.env.SystemRoot || String.raw`C:\Windows`, 'System32', 'reg.exe'),
      ['export', SHELL_FOLDERS_KEY, file, '/y'], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 10000 });
    if (result.error || result.status !== 0) return '';
    return fs.readFileSync(file).toString('utf16le').replace(/^\uFEFF/, '');
  } catch { return ''; }
  finally { fs.rmSync(file, { force: true }); }
}

// .reg の値(ドキュメントは "Personal"、デスクトップは "Desktop"、スタートメニューは "Programs")を読む。
// REG_EXPAND_SZ は hex(2): の UTF-16LE のバイト列で、行末の \ で折り返される。
function parseShellFolderValue(regText, valueName) {
  const joined = String(regText || '').replace(/\\\r?\n[ \t]*/g, '');
  const line = joined.split(/\r?\n/).find((item) => item.toLowerCase().startsWith(`"${valueName.toLowerCase()}"=`));
  if (!line) return null;
  const value = line.slice(line.indexOf('=') + 1).trim();
  if (/^hex\(2\):/i.test(value)) {
    const bytes = value.slice(value.indexOf(':') + 1).split(',').filter(Boolean).map((hex) => parseInt(hex, 16));
    if (bytes.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) return null;
    return Buffer.from(bytes).toString('utf16le').replace(/\0+$/, '');
  }
  const quoted = value.match(/^"((?:[^"\\]|\\.)*)"$/);
  return quoted ? quoted[1].replace(/\\(.)/g, '$1') : null;
}

function parseDocumentsValue(regText) { return parseShellFolderValue(regText, 'Personal'); }

// 展開しきれない値や相対パスは使わず、標準の場所(fallback)にする。
function resolveShellFolder(regText, valueName, env, fallback) {
  const raw = parseShellFolderValue(regText, valueName);
  const expanded = raw && raw.replace(/%([^%]+)%/g, (match, name) => env[name] ?? match);
  if (expanded && !expanded.includes('%') && /^(?:[A-Za-z]:\\|\\\\[^\\])/.test(expanded)) return path.win32.normalize(expanded);
  return fallback;
}

function documentsDir({ env = process.env, readShellFolders = exportShellFolders, platform = process.platform } = {}) {
  if (platform !== 'win32') return path.join(os.homedir(), 'Documents');
  const dir = resolveShellFolder(readShellFolders(), 'Personal', env, env.USERPROFILE && path.win32.join(env.USERPROFILE, 'Documents'));
  if (dir) return dir;
  throw storageError();
}

// インストールでショートカットを置く場所。読めないときは null(ショートカットを作らない)。
function shortcutDirs({ env = process.env, readShellFolders = exportShellFolders } = {}) {
  const text = readShellFolders();
  return {
    desktop: resolveShellFolder(text, 'Desktop', env, env.USERPROFILE ? path.win32.join(env.USERPROFILE, 'Desktop') : null),
    programs: resolveShellFolder(text, 'Programs', env,
      env.APPDATA ? path.win32.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null),
    // タスクバーにピン留めしたショートカットの写しの置き場所(User Shell Folders には無く、場所は決まっている)
    taskbar: env.APPDATA ? path.win32.join(env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar') : null,
  };
}

// 配布版の追加ルールは %LOCALAPPDATA%\<アプリの名前> に置く(Mac は下の分岐)。
// 「ドキュメント」は OneDrive へ移されていることがあり、同期の競合やオンライン専用で読めなくなるのを避ける。
// インストール先(%LOCALAPPDATA%\Programs\<アプリの名前>)とは別なので、更新では消えない(アンインストールでは
// lib/launch/install.js の removeUserData が消す)。
// Mac は ~/Library/Application Support/<アプリの名前>(Mac の慣習。インストール先の ~/Applications/<アプリの名前> とは別)。
// Microsoft Store 版(channel 'store'。Windows だけ)は STORE_LOCAL_RULES_FOLDER を使い、場所を環境変数でなく
// OS のアカウントの情報(accountHome)から決める。ChatGPT のログイン情報も下に置くので、環境変数で共有のフォルダーを
// 指させて、ほかの利用者に読まれないようにするため(%LOCALAPPDATA% の既定の場所。パッケージ専用の場所へ振り替わる)。
/** @param {{env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string, accountHome?: string, channel?: string}} [options] */
function distributionLocalRulesDir({ env = process.env, platform = process.platform, home = os.homedir(), accountHome, channel } = {}) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', LOCAL_RULES_FOLDER);
  if (platform !== 'win32') return path.join(home, '.local', 'share', LOCAL_RULES_FOLDER);
  if (channel === 'store') {
    const account = accountHome ?? os.userInfo().homedir;
    if (typeof account === 'string' && /^(?:[A-Za-z]:\\|\\\\[^\\])/.test(account)) {
      return path.win32.join(account, 'AppData', 'Local', STORE_LOCAL_RULES_FOLDER);
    }
    throw storageError();
  }
  const base = env.LOCALAPPDATA || (env.USERPROFILE && path.win32.join(env.USERPROFILE, 'AppData', 'Local'));
  // ドライブ付きか UNC の完全なパスだけ(\Local のようにドライブを省いた形は、今のドライブで変わるので使わない)
  if (base && /^(?:[A-Za-z]:\\|\\\\[^\\])/.test(base)) return path.win32.join(base, LOCAL_RULES_FOLDER);
  throw storageError();
}

// 以前の版の保存先(ドキュメントの下の PREVIOUS_LOCAL_RULES_FOLDER)の候補。新しい保存先へ写す元にだけ使う。
// レジストリを読めないと標準の Documents しか分からず、OneDrive の中のものを見落として空で始めてしまうので、
// OneDrive のよくある場所も候補に入れる(最初に追加ルールが見つかった所から写す)。
// Mac 版はドキュメントに置いた版がないので候補を持たない(ドキュメントを読みに行くと、ファイルを読む許可の確認が出るため)。
function previousLocalRulesDirs({ env = process.env, readShellFolders = exportShellFolders, platform = process.platform } = {}) {
  if (platform === 'darwin') return [];
  const dirs = [];
  try { dirs.push(documentsDir({ env, readShellFolders, platform })); } catch { /* 下の候補だけで探す */ }
  if (platform === 'win32') {
    if (env.USERPROFILE) dirs.push(path.win32.join(env.USERPROFILE, 'Documents'));
    for (const name of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
      if (env[name]) dirs.push(path.win32.join(env[name], 'ドキュメント'), path.win32.join(env[name], 'Documents'));
    }
  }
  const seen = new Set();
  // Windows のパスは、ほかの OS の上のテストでも Windows の区切りでつなぐ
  const join = platform === 'win32' ? path.win32.join : path.join;
  return dirs.map((dir) => join(dir, PREVIOUS_LOCAL_RULES_FOLDER)).filter((dir) => {
    const key = dir.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 配布版の保存先では、利用者に意味のない層の番号を付けず「追加ルール.md」にする
// (旧名「施設ルール」から「追加ルール」へ改名)。その名前のファイルがある場所では
// それを、ない場所(開発用の rubrics など)では従来の名前(04_施設ルール_追記.md)を使う。
// 以前の名前(施設ルール.md)は、保存先の用意(rubricstore の prepareLocalRulesDir)で新しい名前へ変える。
// 以前の版の保存先(PREVIOUS_LOCAL_RULES_FOLDER)から写すときは、その名前のまま読む。
const USER_LOCAL_RULES_NAME = '追加ルール.md';
const PREVIOUS_USER_LOCAL_RULES_NAMES = Object.freeze(['施設ルール.md']);
// 本体の rubrics(00_層と優先順位.md がある場所。開発版)では、追加ルール.md などが置かれていても番号付きの名前を使う
// (配布版の控えを写して置いたとき、控えのほうを読み書きして本来の追記が AI に送られなくなるため)
function localRulesFileName(dir) {
  const root = path.resolve(dir);
  if (isProgramRubricsDir(root)) return LOCAL_RUBRIC_NAME;
  return [USER_LOCAL_RULES_NAME, ...PREVIOUS_USER_LOCAL_RULES_NAMES].find((name) => fs.existsSync(path.join(root, name)))
    || LOCAL_RUBRIC_NAME;
}

function isProgramRubricsDir(dir) {
  return fs.existsSync(path.join(path.resolve(dir), '00_層と優先順位.md'));
}

function readLocalRulesText(dir) {
  return readLocalRulesFile(path.join(path.resolve(dir), localRulesFileName(dir)));
}

// 追加ルールのファイルを1つ、通常の読み込みと同じ確かめ方(ファイルであること・大きさ・UTF-8・NUL)で読む。
// 旧名のファイルの取り込み(rubricstore の migrateLegacyLocalRules)も、これで読めたものだけを取り込む
function readLocalRulesFile(file) {
  let fd;
  try {
    assertNoLinks(file);
    // FIFO などで開くのを待たないよう、POSIX では待たずに開く(Windows には O_NONBLOCK がないので 0)。
    // 旧名のファイルの取り込みで、書き手のいない FIFO を開いたまま起動が止まらないようにする
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_LOCAL_RULE_BYTES) throw storageError();
    // 読込中に増えても上限を超えて確保しない。
    const buffer = Buffer.alloc(MAX_LOCAL_RULE_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!count) break;
      bytes += count;
    }
    if (bytes > MAX_LOCAL_RULE_BYTES) throw storageError();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes));
    if (text.includes('\0')) throw storageError();
    return text;
  } catch { throw storageError(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

module.exports = {
  CHANNELS, DISTRIBUTION_MARKER, EDITIONS, LOCAL_RULES_FOLDER, MAX_LOCAL_RULE_BYTES, STORE_LOCAL_RULES_FOLDER, STORE_LOGIN_FOLDER, assertNoLinks, distributionChannel, distributionEdition, distributionLocalRulesDir,
  PREVIOUS_USER_LOCAL_RULES_NAMES, USER_LOCAL_RULES_NAME, documentsDir, readLocalRulesFile, isDistributionRoot, isProgramRubricsDir, localRulesFileName, parseDocumentsValue, previousLocalRulesDirs,
  readLocalRulesText, resolveStoragePaths, shortcutDirs, storageError,
};
