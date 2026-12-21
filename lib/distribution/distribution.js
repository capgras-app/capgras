'use strict';

// 同僚へ渡す配布ZIPの構築。
//
// リポジトリ全体をコピーしてから不要物を消す方式は採らない。examples/ には患者関連情報が、
// .runtime 内には開発機で取得した Codex CLI が入り得るため、消し忘れが直ちに情報漏えい・
// 再配布条件の問題になる。ここでは配布に必要なものだけを allowlist から収集する。

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const JSZip = require('jszip');
const SOURCE_FILES = Object.freeze(require('../../scripts/distribution-files.json'));
const SOURCE_FILE_SET = new Set(SOURCE_FILES);
const { DISTRIBUTION_MARKER, assertNoLinks } = require('../rubrics/storagepaths');
const { LEGACY_LOCAL_RUBRIC_NAMES, LOCAL_RUBRIC_NAME, serializeLocalRules } = require('../rubrics/localrules');
const { MAC_ARCHES, MAC_MIN_MAJOR, runtimeLayout } = require('../launch/runtime');
const { APP_NAMES, namesFor } = require('../shared/app-name');
const { EDITIONS } = require('../shared/edition');
const { otherEditionIconFiles } = require('../shared/brand');

// ZIPの名前に版番号を入れる。ダウンロードしたフォルダーに古いZIPと新しいZIPが並んでも見分けられ、
// 「すべて展開」でできるフォルダーの名前にも版が付く。
// Mac 用は <アプリ名>-<版>-mac.zip(Windows 用の名前は変えない)。アプリの名前は配布の版ごと(lib/shared/app-name.js)
function distributionArchiveName(version, platform = 'win32', edition = 'standard') {
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(String(version))) throw new Error(`package.json の版番号が正しくありません: ${version}`);
  return `${namesFor(edition).APP_NAME}-${version}${platform === 'darwin' ? '-mac' : ''}.zip`;
}
// 展開したフォルダーを開いたとき、見えるのは起動用のCMD・説明書・program だけにする。
// 「すべて展開」はZIPと同じ名前のフォルダーを作るので、ZIPの中に親フォルダーは作らない。
const PROGRAM_FOLDER = 'program';
const GUIDE_FILE = '使い方.txt';
// Mac 用の ZIP には、開発フォルダーの 使い方_Mac.txt を 使い方.txt の名前で入れる
const MAC_GUIDE_SOURCE = '使い方_Mac.txt';
// 利用規約(無保証・結果は参考・本体のライセンスの案内など)と、Capgrasに入っている他者のソフトウェアのライセンスの一覧。
const TERMS_FILE = 'ライセンスと利用規約.txt';
// 配布の版(EDITIONS。読み方は lib/shared/edition.js)。医局版は AI 添削を Codex CLI の方式で行い、名前も別にする
// 使い方と利用規約の中で、版や OS によって違う段落の印。印だけの行から「【ここまで】」の行までを、当たるときだけ残す(印の行は消す)
// OS の印は、ZIP に入る場所の書き方(区切りの「\」と「/」・同梱 Node のフォルダー)が OS で違うため。
// OS を渡さないとき(公開するソース・サイトへ写す文)は、どちらの OS の段落も残す
// Store の印は、Store の束に入らないもの(program フォルダー・同梱 Node の npm など)を指す文を、Store の束で除くため。
// 経路を渡さないとき(ZIP・公開するソース・サイトへ写す文)は、ZIP の文を残す
/** @type {Readonly<Record<string, (edition: string, platform?: string, channel?: string) => boolean>>} */
const EDITION_BLOCKS = Object.freeze({
  '【医局版】': (edition) => edition === 'ikyoku',
  '【医局版以外】': (edition) => edition !== 'ikyoku',
  '【Windows版】': (_edition, platform) => !platform || platform === 'win32',
  '【Windows版のZIP】': (_edition, platform, channel) => (!platform || platform === 'win32') && channel !== 'store',
  '【Mac版】': (_edition, platform) => !platform || platform === 'darwin',
  '【Store版】': (_edition, _platform, channel) => channel === 'store',
  '【Store版以外】': (_edition, _platform, channel) => channel !== 'store',
});
const EDITION_BLOCK_END = '【ここまで】';
// 版の段落とアプリの名前を版に合わせて書き出す文(editionText)。NOTICE は段落の印を使わず、名前だけが変わる
const EDITION_TEXT_FILES = new Set([GUIDE_FILE, TERMS_FILE, 'NOTICE']);
const NODE_FOLDER = runtimeLayout('win32').folder;
// Mac 用の ZIP には Apple Silicon 用と Intel 用の両方を入れる
const MAC_NODE_FOLDERS = Object.freeze(MAC_ARCHES.map((arch) => runtimeLayout('darwin', arch).folder));
const MAC_NODES = Object.freeze(MAC_ARCHES.map((arch) => `.runtime/${runtimeLayout('darwin', arch).folder}/${runtimeLayout('darwin', arch).node}`));
// 上の版の Node 公式の node.exe の SHA-256(https://nodejs.org/dist/v24.24.0/SHASUMS256.txt の win-x64/node.exe。
// 一覧の署名と公式 ZIP の中身を照合して確かめた)。配布物を作るときに同梱の node.exe と照合する
// (scripts/package_distribution.js)。NODE_FOLDER の版を上げたら、この値も公式の一覧から写し直す。
const OFFICIAL_NODE_EXE_SHA256 = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e';
// Mac 用。公式の一覧にあるのは tarball(node-v24.24.0-darwin-<CPU>.tar.gz)の
// ハッシュだけなので、tarball は一覧の値と照合して取得し(scripts/fetch_mac_runtime.js)、中の bin/node はその tarball から
// 取り出したものの SHA-256 を持つ。版を上げたら両方を写し直す。
const OFFICIAL_MAC_NODE_SHA256S = Object.freeze({
  arm64: Object.freeze({
    tarball: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
    node: '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37',
  }),
  x64: Object.freeze({
    tarball: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
    node: '2e7ddcf69ddc3c213d7bf1e9d01cfa979e8b2d55473968f74c3f2f8d7de987b1',
  }),
});
const REQUIRED_FILES = Object.freeze([
  '.node-version',
  'package.json',
  'package-lock.json',
  GUIDE_FILE,
  TERMS_FILE,
  // 本体のライセンス(Apache-2.0)と、厚生労働省の資料の扱い(1.0.8 から。program フォルダーへ入る)
  'LICENSE',
  'NOTICE',
]);
// 同梱 Node を置くフォルダー(中の場所は lib/launch/runtime.js の runtimeLayout)
const RUNTIME_DIR = '.runtime';
const REQUIRED_DIRS = Object.freeze([
  RUNTIME_DIR,
  'node_modules',
  'app',
  'lib',
  'prompts',
  'rubrics',
  'templates',
  'assets',
  'scripts',
  'bin',
]);
// 起動・インストール用のCMD。PowerShellを通さず、同梱のnode.exeで scripts/launch.js を動かすだけにする。
// cmd.exe はバッチを画面の文字コードで読むので、日本語を書かずASCIIだけにする。
// programDir は CMD から見た本体フォルダーの場所(ZIPの一番上の インストール用CMD では program、開発フォルダーの 起動.cmd では空)。
function launcherCmd({ programDir = '', install = false, edition = 'standard' } = {}) {
  const { APP_NAME } = namesFor(edition);
  const node = `.runtime\\${NODE_FOLDER}\\node.exe`;
  return [
    '@echo off',
    `rem ${APP_NAME} ${install ? 'installer' : 'launcher'}. Keep this file ASCII-only (cmd.exe reads it in the console code page).`,
    `title ${APP_NAME}`,
    // CMD から起動したことを launch.js に伝える(止まったときは、launch.js ではなくこのCMDがキーを待つ)。
    'set "SHITEI_LAUNCHED_BY=cmd"',
    // 移動に失敗したまま続けると、その時いた場所の別のアプリを起動しかねないので止める。
    `cd /d "%~dp0${programDir}" 2>nul || goto missing`,
    `if not exist "${node}" goto missing`,
    `"${node}" "scripts\\launch.js"${install ? ' --install' : ''}`,
    // 9 は launch.js が理由を表示済み。それ以外の異常終了も、窓が消えて理由を読めなくならないよう止める。
    'if "%errorlevel%"=="9" (pause >nul) else if not "%errorlevel%"=="0" pause',
    'exit /b',
    ':missing',
    // ZIPを展開せず中から押したときに来る。日本語を書けないので、操作名だけを英語で示す。
    'echo.',
    `echo   ${APP_NAME}: the "program" folder was not found.`,
    `echo   Right-click the ${APP_NAME} ZIP file, choose "Extract All", and run the cmd file in the extracted folder.`,
    'echo.',
    'pause',
    '',
  ].join('\r\n');
}
// インストールの入口。以前は署名のない起動用EXEを入口にしていたが、
// Windows 11 26H2 で、確認済みのEXEがスマートアプリコントロールに止められるようになったため、CMD にした。
// ダウンロードしたCMDには「ネットから来た印」が付き、スマートアプリコントロールがオンのPCでは止められるので、
// そのPCでは、このファイルのプロパティで「許可する」にしてから押す(使い方.txt)。インストールで作るショートカットは、
// 署名のある同梱 node.exe を直接指す(lib/launch/install.js)。名前は lib/shared/app-name.js の INSTALLER_CMD(版ごと)。
/** @param {string} edition */
function launchersFor(edition) {
  return Object.freeze({ [namesFor(edition).INSTALLER_CMD]: launcherCmd({ programDir: PROGRAM_FOLDER, install: true, edition }) });
}

// Mac 用の入口。Mac では ZIP をダウンロードすると中のすべてに「ダウンロードした」印が付き、
// 署名のない .command は一度止められるので、「システム設定」→「プライバシーとセキュリティ」→「このまま開く」で
// 1回許可してから開く(使い方.txt)。同梱の node は Node 公式の署名・公証があるので、印が付いていても通る。
// 改行は LF だけにする(CRLF では sh が動かない)。名前は lib/shared/app-name.js の MAC_INSTALLER(版ごと)。
// 同梱の node は、その Mac の CPU に合うほうを選ぶ。Apple Silicon では hw.optional.arm64 が 1
// (ターミナルを Rosetta で開いていても 1)。Intel ではこの項目がない。インストールは選んだ node の CPU に合うほうだけを写す。
// 対応外の macOS(MAC_MIN_MAJOR より前)では、node を動かす前に止める(古い macOS では同梱の node が
// 起動できないことがあり、動いても途中で止まって、OS を上げた後の入れ直しを妨げる残りを作ったため)。
// SYSTEM_VERSION_COMPAT=0 は、古い互換の表示(10.16)にさせないため。版が読めないときは止めず、Node 側
// (lib/launch/install.js の macOsSupported)にも確かめさせる。
function launcherCommand(edition = 'standard') {
  const { APP_NAME } = namesFor(edition);
  const [arm, intel] = MAC_NODES;
  return [
    '#!/bin/sh',
    `# ${APP_NAME} のインストール(macOS)。その Mac に合う同梱の node で scripts/launch.js --install を動かすだけにする。`,
    'ver="$(SYSTEM_VERSION_COMPAT=0 /usr/bin/sw_vers -productVersion 2>/dev/null)"',
    'major="${ver%%.*}"',
    'case "$major" in',
    "  ''|*[!0-9]*) ;;",
    `  *) if [ "$major" -lt ${MAC_MIN_MAJOR} ]; then`,
    '    echo ""',
    `    echo "  このMacのmacOS \${ver}では使用できません。"`,
    `    echo "  ${APP_NAME}はmacOS ${MAC_MIN_MAJOR}以降に対応しています。"`,
    '    echo "  macOSをアップデートしてから、もう一度このファイルを開いてください。"',
    '    exit 1',
    '  fi ;;',
    'esac',
    'if [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then',
    `  node="./${arm}"`,
    'else',
    `  node="./${intel}"`,
    'fi',
    `if ! cd "$(dirname "$0")/${PROGRAM_FOLDER}" 2>/dev/null || [ ! -x "$node" ]; then`,
    '  echo ""',
    '  echo "  programフォルダーが見つかりません。"',
    '  echo "  ZIPを展開したフォルダーの中で、このファイルを開いてください。"',
    '  exit 1',
    'fi',
    'SHITEI_LAUNCHED_BY=cmd exec "$node" "scripts/launch.js" --install',
    '',
  ].join('\n');
}
/** @param {string} edition */
function macLaunchersFor(edition) {
  return Object.freeze({ [namesFor(edition).MAC_INSTALLER]: launcherCommand(edition) });
}
// 標準の版の入口(開発フォルダーの 起動.cmd と比べるテストなどが使う)
const { INSTALLER_CMD, MAC_INSTALLER } = namesFor('standard');
const LAUNCHERS = launchersFor('standard');
const MAC_LAUNCHERS = macLaunchersFor('standard');

// OS ごとの入口と同梱 Node(既定は Windows 用。Mac 用は platform: 'darwin' で作る)。入口の名前は版ごと
function targetFor(platform = 'win32', edition = 'standard') {
  const layout = runtimeLayout(/** @type {NodeJS.Platform} */ (platform));
  if (!layout) throw distributionError('DISTRIBUTION_PLATFORM_INVALID', `配布物を作れない OS です: ${platform}`);
  const mac = platform === 'darwin';
  // folders・nodes は ZIP に入れる同梱 Node のフォルダーと node の場所(Mac は CPU ごとに2つ)
  return {
    platform, os: layout.os, launchers: mac ? macLaunchersFor(edition) : launchersFor(edition),
    folders: mac ? MAC_NODE_FOLDERS : [layout.folder],
    nodes: mac ? MAC_NODES : [`.runtime/${layout.folder}/${layout.node}`],
  };
}
// program フォルダーに入れる印。起動時にこれを見て、追加ルールを本体の外(%LOCALAPPDATA%\<アプリの名前>。Mac は ~/Library/Application Support/<アプリの名前>)に置く。
// 中身(版番号・作成日)は ZIP を作るときに決める(collectDistributionEntries)。
const GENERATED_FILES = Object.freeze({ [DISTRIBUTION_MARKER]: true });

function localDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function topLevelFiles(platform = 'win32', edition = 'standard') {
  return new Set([GUIDE_FILE, TERMS_FILE, ...Object.keys(targetFor(platform, edition).launchers)]);
}
function allowedRoots(platform = 'win32', edition = 'standard') {
  return new Set([...REQUIRED_FILES, ...REQUIRED_DIRS, ...Object.keys(targetFor(platform, edition).launchers), ...Object.keys(GENERATED_FILES)]);
}
const ALLOWED_ROOTS = allowedRoots('win32');
const RUNTIME_FILES = new Set([
  'node.exe', 'npm', 'npm.cmd', 'npm.ps1', 'npx', 'npx.cmd', 'npx.ps1', 'corepack', 'corepack.cmd',
  'nodevars.bat', 'install_tools.bat', 'LICENSE', 'README.md', 'CHANGELOG.md',
]);
const RUNTIME_MODULES = new Set(['npm', 'corepack']);
// Microsoft Store 版の同梱 Node に入れるもの(npm は Codex の取得にしか使わず、Store 版は取得しない)
const STORE_RUNTIME_FILES = new Set(['node.exe', 'LICENSE']);
// Mac 用の同梱 Node(公式の darwin-arm64)で入れるもの。bin/ の npm・npx・corepack はシンボリックリンクで、
// このアプリは npm を npm-cli.js で直接起こすので入れない。include/(ヘッダー)・share/(説明書)も入れない。
const MAC_RUNTIME_FILES = new Set(['bin', 'lib', 'LICENSE', 'README.md', 'CHANGELOG.md']);
const EMPTY_LOCAL_RULES = serializeLocalRules([]);

// 清浄ビルドでnpmを動かす前に、lockからローカルパスや別レジストリへ逸脱しないことを確認する。
function validateReleaseLock(lock) {
  if (lock?.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== 'object') {
    throw distributionError('DISTRIBUTION_LOCK_INVALID', '配布用のlockファイルを読み取れません。');
  }
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!name) continue;
    if (!name.startsWith('node_modules/') || !name.split('/').every((part) => part && part !== '.' && part !== '..')
      || /[\\:\x00-\x1f]/.test(name) || entry.link
      || !/^https:\/\/registry\.npmjs\.org\/[^?#]+\.tgz$/.test(entry.resolved || '')
      || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity || '')) {
      throw distributionError('DISTRIBUTION_LOCK_INVALID', `配布用の依存取得条件が正しくありません: ${name}`);
    }
  }
  return lock;
}

function archivePath(relativePath) {
  return String(relativePath || '').split(path.sep).join('/');
}

function isCodexRuntimeArtifact(relativePath) {
  const parts = archivePath(relativePath).split('/').filter(Boolean);
  if (parts[0]?.toLowerCase() !== '.runtime') return false;
  const lower = parts.map((part) => part.toLowerCase());
  for (let index = 0; index < lower.length - 2; index += 1) {
    if (lower[index] === 'node_modules'
      && lower[index + 1] === '@openai'
      && lower[index + 2].startsWith('codex')) return true;
  }
  const basename = lower.at(-1) || '';
  return /^codex(?:\.(?:cmd|ps1|exe))?$/.test(basename)
    || /^codex-.+\.exe$/.test(basename);
}

function isAllowedDistributionPath(relativePath, platform = 'win32', edition = 'standard') {
  const normalized = archivePath(relativePath);
  if (!normalized || normalized.startsWith('/') || /[:\x00-\x1f]/.test(normalized)
    || normalized.split('/').some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))) return false;
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length || parts.includes('..') || !allowedRoots(platform, edition).has(parts[0])) return false;
  if (parts.length === 1 && REQUIRED_DIRS.includes(parts[0])) return true;
  if (REQUIRED_FILES.includes(parts[0]) || Object.hasOwn(targetFor(platform, edition).launchers, parts[0]) || Object.hasOwn(GENERATED_FILES, parts[0])) {
    return parts.length === 1;
  }
  if (isCodexRuntimeArtifact(normalized)) return false;
  if (parts[0] === '.runtime') return isAllowedRuntimePath(parts, platform);
  // npm の内部ファイル(.bin のシム・.package-lock.json)はアプリの実行に不要
  if (parts[0] === 'node_modules' && parts[1]?.startsWith('.')) return false;
  if (parts[0] === 'node_modules') return true;
  // 旧名の施設追記は配布先の起動時に取り込まれるため、開発機の追加ルールを持ち出さないよう収録しない
  if (parts[0] === 'rubrics' && LEGACY_LOCAL_RUBRIC_NAMES.includes(parts[1])) return false;
  // アイコンは、その版のものだけを入れる(ほかの版の絵を持ち出さない)
  if (otherEditionIconFiles(edition).has(normalized)) return false;
  return SOURCE_FILE_SET.has(normalized) || SOURCE_FILES.some((file) => file.startsWith(`${normalized}/`));
}

// 同梱 Node(.runtime/node-v…/)は公式配布物の構成だけを収録する。開発機で後から入れた
// CLI(codex・claude 等)やグローバルパッケージは、ファイル名を問わず含めない。
// 入れるのはその OS の同梱 Node のフォルダーだけ(開発機の .runtime に Windows 用と Mac 用が並んでいても、
// もう一方を混ぜない)。Mac は Apple Silicon 用と Intel 用の両方。
function isAllowedRuntimePath(parts, platform = 'win32') {
  if (!targetFor(platform).folders.includes(parts[1])) return false;
  if (parts.length === 2) return true;
  if (platform === 'darwin') {
    if (parts.length === 3) return MAC_RUNTIME_FILES.has(parts[2]);
    if (parts[2] === 'bin') return parts.length === 4 && parts[3] === 'node';
    if (parts[2] !== 'lib' || parts[3] !== 'node_modules') return false;
    return parts.length === 4 || RUNTIME_MODULES.has(parts[4]);
  }
  if (parts.length === 3) return RUNTIME_FILES.has(parts[2]) || parts[2] === 'node_modules';
  return parts[2] === 'node_modules' && RUNTIME_MODULES.has(parts[3]);
}

// package-lock.json に載っている依存パッケージの場所(例 node_modules/jszip、
// node_modules/a/node_modules/b)。node_modules はこれに限って収録する(開発中に試しに入れた
// パッケージや、依存の中へ紛れ込んだパッケージを持ち出さない)。lock を読めないときは空集合(fail-closed)。
async function lockedPackageNames(root) {
  try {
    const lock = JSON.parse(await fsp.readFile(path.join(root, 'package-lock.json'), 'utf8'));
    return new Set(Object.keys(lock.packages || {}).filter((key) => key.startsWith('node_modules/')));
  } catch {
    return new Set();
  }
}

// パスに含まれる各階層のパッケージ(node_modules/<名前> または node_modules/@scope/<名前>)が
// すべて lock に載っていること。スコープのフォルダー自体は、配下に lock 済みのものがあれば許す。
function isLockedPackagePath(relativePath, packages) {
  const parts = archivePath(relativePath).split('/').filter(Boolean);
  if (parts[0] !== 'node_modules') return true;
  const prefix = [];
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== 'node_modules') { prefix.push(parts[index]); continue; }
    const scoped = parts[index + 1]?.startsWith('@');
    const nameParts = parts.slice(index + 1, index + (scoped ? 3 : 2));
    if (!nameParts.length) return true; // node_modules フォルダー自体
    prefix.push('node_modules', ...nameParts);
    const key = prefix.join('/');
    if (scoped && nameParts.length === 1) return [...packages].some((name) => name.startsWith(`${key}/`));
    if (!packages.has(key)) return false;
    index += nameParts.length;
  }
  return true;
}

// 配布物に入れてはならない文書形式(患者資料・検証用レポートの持ち出し防止)。
// 空の様式(templates/*.docx)だけは配布に必要なので許可する。
function isDocumentFile(relativePath) {
  const name = archivePath(relativePath);
  if (name === 'templates/blank_reiwa7-02.docx' || name === 'templates/blank_reiwa7-02_old.docx') return false;
  return /\.(?:docx?|xlsx?|pptx?|pdf|csv|rtf|odt|jsonl)$|\.masked\.json$/i.test(name);
}

async function requireDistributionInputs(root) {
  assertNoLinks(root);
  for (const name of REQUIRED_FILES) {
    assertNoLinks(path.join(root, name));
    const stat = await fsp.stat(path.join(root, name)).catch(() => null);
    if (!stat?.isFile()) throw distributionError('DISTRIBUTION_INPUT_MISSING', `配布に必要なファイルがありません: ${name}`);
  }
  for (const name of REQUIRED_DIRS) {
    assertNoLinks(path.join(root, name));
    const stat = await fsp.stat(path.join(root, name)).catch(() => null);
    if (!stat?.isDirectory()) throw distributionError('DISTRIBUTION_INPUT_MISSING', `配布に必要なフォルダーがありません: ${name}`);
  }
}

// 版(と、渡したときは OS)によって違う段落を、その版の文にし、アプリの名前をその版の名前にする。
// 印の対応が崩れていたら(入れ子・閉じ忘れ・開きのない閉じ)作らずに止める
/**
 * @param {string} text
 * @param {string} edition
 * @param {string} [platform]
 * @param {string} [channel] Store の束のときだけ 'store'
 */
function editionText(text, edition, platform, channel) {
  if (platform !== undefined && !['win32', 'darwin'].includes(platform)) {
    throw distributionError('DISTRIBUTION_PLATFORM_INVALID', `配布物を作れない OS です: ${platform}`);
  }
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const kept = [];
  /** @type {string | null} */
  let block = null;
  for (const line of String(text).split(/\r\n|\r|\n/)) {
    const mark = line.trim();
    if (Object.hasOwn(EDITION_BLOCKS, mark)) {
      if (block) throw distributionError('DISTRIBUTION_EDITION_TEXT', `版の段落の印が入れ子になっています: ${mark}`);
      block = mark;
    } else if (mark === EDITION_BLOCK_END) {
      if (!block) throw distributionError('DISTRIBUTION_EDITION_TEXT', `${EDITION_BLOCK_END} の前に版の段落の印がありません。`);
      block = null;
    } else if (!block || EDITION_BLOCKS[block](edition, platform, channel)) {
      kept.push(line);
    }
  }
  if (block) throw distributionError('DISTRIBUTION_EDITION_TEXT', `版の段落の印 ${block} が閉じていません。`);
  // 配布物の文は標準の版の名前で書いておき、ほかの版ではその版の名前に差し替える。
  // 小文字はホームのフォルダー(「.capgras」)だけを差し替え、メールアドレス・URL の中の名前には触れない
  const name = namesFor(edition).APP_NAME;
  const lower = APP_NAMES.standard.toLowerCase();
  return kept.join(eol).replaceAll(APP_NAMES.standard, name)
    .replace(new RegExp(`(?<![\\w.@/-])\\.${lower}(?![\\w.@/-])`, 'g'), `.${name.toLowerCase()}`);
}

// 利用規約の他者のソフトウェアの一覧が案内するライセンス文の場所('/' 区切り)。字下げした行の頭の場所だけを読み、
// 後ろの注記(「（Appleシリコン用）」)は外す。'/' で終わるものはフォルダー
function licensePlaces(termsText) {
  const places = [];
  for (const line of String(termsText).split(/\r?\n/)) {
    const match = /^ {4}　*((?:\.runtime|node_modules|app)[\\/][^\s（]*)/.exec(line);
    if (match) places.push(match[1].replaceAll('\\', '/'));
  }
  return places;
}

// 同梱するソフトウェアのライセンス文は一緒に配る決まりがある。同梱 Node は開発機の .runtime から集めるので、
// 公式の配布物から欠けていても集める所では気づけない。そこで、同梱 Node の LICENSE と、利用規約が案内する場所が
// すべて入っているかを見る。同梱 Node の部品のフォルダーは、部品(npm・corepack)ごとに見る。
// Store 版は同梱 Node の部品を入れず、利用規約のその1行だけが中身と合わないので、その行だけは見ない
function assertLicensesIncluded(entries, folders, store) {
  const terms = entries.find((entry) => entry.relativePath === TERMS_FILE)?.content || '';
  const required = [...folders.map((folder) => `${RUNTIME_DIR}/${folder}/LICENSE`)];
  for (const place of licensePlaces(terms)) {
    // 部品のフォルダーは Windows 用では <フォルダー>/node_modules/、Mac 用では <フォルダー>/lib/node_modules/
    const runtimeModules = folders.some((folder) => [`${RUNTIME_DIR}/${folder}/node_modules/`, `${RUNTIME_DIR}/${folder}/lib/node_modules/`].includes(place));
    if (runtimeModules) {
      if (!store) required.push(...[...RUNTIME_MODULES].map((name) => `${place}${name}/`));
    } else {
      required.push(place);
    }
  }
  for (const place of required) {
    const found = place.endsWith('/')
      ? entries.some((entry) => entry.relativePath.startsWith(place))
      : entries.some((entry) => entry.relativePath === place);
    if (!found) throw distributionError('DISTRIBUTION_INPUT_MISSING', `ライセンス文が配布物にありません: ${place}`);
  }
}

async function collectDistributionEntries(rootDir, options = {}) {
  const root = path.resolve(rootDir);
  const edition = options.edition || 'standard';
  if (!EDITIONS.includes(edition)) throw distributionError('DISTRIBUTION_EDITION_INVALID', `配布の版が正しくありません: ${edition}`);
  const { platform, os, launchers, nodes, folders } = targetFor(options.platform, edition);
  // Microsoft Store 版は Windows 用の program の中身と同じものを集め、入口の CMD を入れず、
  // 印に channel: 'store' を書く(lib/rubrics/storagepaths.js の distributionChannel)。束の組み立ては lib/distribution/store.js
  const store = options.channel === 'store';
  if (options.channel && !['zip', 'store'].includes(options.channel)) {
    throw distributionError('DISTRIBUTION_CHANNEL_INVALID', `配布の経路が正しくありません: ${options.channel}`);
  }
  if (store && platform !== 'win32') throw distributionError('DISTRIBUTION_PLATFORM_INVALID', 'Microsoft Store 版は Windows 用だけです。');
  // Store 版は ChatGPT のプランだけで AI 添削し、Codex CLI を取得しない(医局版は Codex CLI の方式なので、組み合わせられない)
  if (store && edition !== 'standard') throw distributionError('DISTRIBUTION_EDITION_INVALID', 'Microsoft Store 版は医局版にできません。');
  await requireDistributionInputs(root);
  const entries = [];

  for (const name of REQUIRED_FILES) {
    // Store 版には 使い方.txt を入れない。中身が ZIP のインストール・更新の手順で、Store 版ではインストール先を開けず
    // スタートメニューにも使い方を置かないので、入れても利用者はたどり着けないため(使い方は配布サイトに置く)
    if (store && name === GUIDE_FILE) continue;
    const source = platform === 'darwin' && name === GUIDE_FILE ? MAC_GUIDE_SOURCE : name;
    const entry = await fileEntry(root, source);
    if (EDITION_TEXT_FILES.has(name)) {
      const content = editionText(await fsp.readFile(path.join(root, source), 'utf8'), edition, platform, store ? 'store' : undefined);
      entries.push({ relativePath: name, sourcePath: null, bytes: Buffer.byteLength(content), content });
    } else {
      entries.push({ ...entry, relativePath: name });
    }
  }
  const packages = await lockedPackageNames(root);
  for (const name of REQUIRED_DIRS) {
    await walkAllowed(root, name, entries, packages, platform, edition);
  }
  // Store 版は Codex を取得しないので、同梱 Node の npm・corepack(とそのシム)は使わない。node.exe とライセンス文だけを入れる
  if (store) {
    const kept = entries.filter((entry) => {
      const parts = entry.relativePath.split('/');
      return parts[0] !== '.runtime' || (parts.length === 3 && STORE_RUNTIME_FILES.has(parts[2]));
    });
    entries.splice(0, entries.length, ...kept);
  }
  for (const node of nodes) {
    if (!entries.some((entry) => entry.relativePath === node)) {
      throw distributionError('DISTRIBUTION_INPUT_MISSING', `入口(CMD・.command)が使う同梱Nodeがありません: ${node}`);
    }
  }
  // 印には版番号と作成日も入れ、インストール・更新の案内に出す(版番号は上げ忘れても
  // 作成日で見分けられる)。OS も入れ、別の OS 用の ZIP をインストールしようとしたときに止める(lib/launch/install.js)
  const { version } = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'));
  const marker = `${JSON.stringify({
    localRules: 'documents', os, version, built: options.builtOn || localDate(new Date()), ...(store && { channel: 'store' }),
    ...(edition === 'ikyoku' && { edition }),
  }, null, 2)}\n`;
  for (const [name, content] of [...Object.entries(store ? {} : launchers), [DISTRIBUTION_MARKER, marker]]) {
    entries.push({ relativePath: name, sourcePath: null, bytes: Buffer.byteLength(content), content });
  }
  for (const name of packages) {
    if (!entries.some((entry) => entry.relativePath === `${name}/package.json`)) {
      throw distributionError('DISTRIBUTION_DEPENDENCY_MISSING', `依存パッケージがありません。npm ci を打ってください: ${name}`);
    }
  }
  assertLicensesIncluded(entries, folders, store);

  entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath, 'en'));
  assertSafeDistributionEntries(entries, platform, edition);
  return entries;
}

async function walkAllowed(root, relativeDir, entries, packages = new Set(), platform = 'win32', edition = 'standard') {
  const absoluteDir = path.join(root, relativeDir);
  const children = await fsp.readdir(absoluteDir, { withFileTypes: true });
  for (const child of children) {
    const relativePath = path.join(relativeDir, child.name);
    if (!isAllowedDistributionPath(relativePath, platform, edition) || !isLockedPackagePath(relativePath, packages)) continue;
    if (child.isSymbolicLink()) {
      throw distributionError('DISTRIBUTION_SYMLINK_FORBIDDEN', `配布対象にシンボリックリンクを含められません: ${archivePath(relativePath)}`);
    }
    if (child.isDirectory()) {
      await walkAllowed(root, relativePath, entries, packages, platform, edition);
    } else if (child.isFile()) {
      entries.push(await fileEntry(root, relativePath));
    }
  }
}

async function fileEntry(root, relativePath) {
  const normalized = archivePath(relativePath);
  const sourcePath = path.join(root, relativePath);
  if (normalized === `rubrics/${LOCAL_RUBRIC_NAME}`) {
    return { relativePath: normalized, sourcePath: null, bytes: Buffer.byteLength(EMPTY_LOCAL_RULES), content: EMPTY_LOCAL_RULES };
  }
  assertNoLinks(sourcePath);
  const stat = await fsp.stat(sourcePath);
  return {
    relativePath: normalized,
    sourcePath,
    bytes: stat.size,
    // 開発機で追加ルールを試していても、配布先へ持ち出さない。
    content: normalized === `rubrics/${LOCAL_RUBRIC_NAME}` ? EMPTY_LOCAL_RULES : null,
  };
}

function assertSafeDistributionEntries(entries, platform = 'win32', edition = 'standard') {
  const names = new Set();
  for (const entry of entries) {
    const name = archivePath(entry?.relativePath);
    if (names.has(name.toLowerCase())) throw distributionError('DISTRIBUTION_ENTRY_FORBIDDEN', `配布対象のパスが重複しています: ${name}`);
    names.add(name.toLowerCase());
    if (!isAllowedDistributionPath(name, platform, edition)) {
      throw distributionError('DISTRIBUTION_ENTRY_FORBIDDEN', `配布禁止の項目が含まれています: ${name}`);
    }
    if (/^(?:examples|tests|spike|docs|\.git|\.claude)(?:\/|$)/i.test(name)
      || /\.lnk$/i.test(name)
      || isDocumentFile(name)
      || isCodexRuntimeArtifact(name)) {
      throw distributionError('DISTRIBUTION_ENTRY_FORBIDDEN', `配布禁止の項目が含まれています: ${name}`);
    }
  }
  return entries;
}

async function buildDistributionArchive(rootDir, outputPath, options = {}) {
  const root = path.resolve(rootDir);
  const target = path.resolve(outputPath);
  assertSafeDistributionOutput(root, target);
  const entries = await collectDistributionEntries(root, options);
  const mac = options.platform === 'darwin';
  await fsp.mkdir(path.dirname(target), { recursive: true });
  if (await exists(target)) {
    throw distributionError('DISTRIBUTION_OUTPUT_EXISTS', `出力先がすでに存在します。削除または名前を変更してください: ${target}`);
  }

  // Mac 用は各項目に Unix の権限を書く(Windows のファイルには実行権限がないので、書かないと展開した
  // 入口の .command と同梱の node が実行できない)。実行するのはこの2つ(node は CPU ごと)だけで、ほかは 0644。
  const executables = new Set([...Object.keys(macLaunchersFor(options.edition || 'standard')), ...MAC_NODES]);
  const zip = new JSZip();
  for (const entry of entries) {
    const name = zipEntryName(entry.relativePath, options.platform, options.edition);
    const content = entry.content ?? await fsp.readFile(entry.sourcePath);
    zip.file(name, content, {
      binary: Buffer.isBuffer(content),
      createFolders: true,
      ...(mac && { unixPermissions: executables.has(entry.relativePath) ? 0o100755 : 0o100644 }),
    });
  }
  // 自動で作られるフォルダーにも権限を書く(書かないと 0775 になる)
  if (mac) zip.forEach((name, file) => { if (file.dir) file.unixPermissions = 0o40755; });

  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await pipeline(
      zip.generateNodeStream({
        streamFiles: true,
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
        platform: mac ? 'UNIX' : 'DOS',
      }),
      fs.createWriteStream(temporary, { flags: 'wx' }),
    );
    await fsp.rename(temporary, target);
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return { outputPath: target, entries: entries.map((entry) => entry.relativePath) };
}

// 説明書とインストール用CMDだけをZIPの一番上に置き、残りは program フォルダーへまとめる。
function zipEntryName(relativePath, platform = 'win32', edition = 'standard') {
  return topLevelFiles(platform, edition).has(relativePath) ? relativePath : `${PROGRAM_FOLDER}/${relativePath}`;
}

function assertSafeDistributionOutput(root, target) {
  const relativeTarget = path.relative(root, target);
  if (relativeTarget && !relativeTarget.startsWith('..') && !path.isAbsolute(relativeTarget)) {
    const first = archivePath(relativeTarget).split('/')[0];
    if (first.toLowerCase() !== 'dist') {
      throw distributionError('DISTRIBUTION_OUTPUT_UNSAFE', '出力先をプロジェクト内にする場合は dist フォルダーを指定してください。');
    }
  }
}

function distributionError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function exists(filePath) {
  try { await fsp.access(filePath); return true; } catch { return false; }
}

module.exports = {
  EDITIONS,
  SOURCE_FILES,
  editionText,
  validateReleaseLock,
  ALLOWED_ROOTS,
  distributionArchiveName,
  INSTALLER_CMD,
  LAUNCHERS,
  MAC_INSTALLER,
  MAC_LAUNCHERS,
  MAC_NODE_FOLDERS,
  MAC_NODES,
  NODE_FOLDER,
  OFFICIAL_MAC_NODE_SHA256S,
  OFFICIAL_NODE_EXE_SHA256,
  launcherCommand,
  launchersFor,
  macLaunchersFor,
  PROGRAM_FOLDER,
  EMPTY_LOCAL_RULES,
  REQUIRED_DIRS,
  REQUIRED_FILES,
  TERMS_FILE,
  GUIDE_FILE,
  MAC_GUIDE_SOURCE,
  assertSafeDistributionEntries,
  buildDistributionArchive,
  collectDistributionEntries,
  licensePlaces,
  isAllowedDistributionPath,
  isCodexRuntimeArtifact,
  launcherCmd,
  topLevelFiles,
  zipEntryName,
};
