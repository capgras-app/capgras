'use strict';

const path = require('node:path');

const REQUIRED_NODE = Object.freeze({ major: 24, minor: 24, patch: 0 });

function nodeVersionSupported(version = process.versions.node) {
  const match = String(version || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  if (major !== REQUIRED_NODE.major) return false;
  if (minor !== REQUIRED_NODE.minor) return minor > REQUIRED_NODE.minor;
  return patch >= REQUIRED_NODE.patch;
}

function nodeVersionMessage(version = process.versions.node) {
  return `Node.js ${REQUIRED_NODE.major}.${REQUIRED_NODE.minor}.${REQUIRED_NODE.patch}以上の${REQUIRED_NODE.major}系が必要です（現在：${version}）。Node.jsをアップデートしてから、もう一度起動してください。`;
}

// 同梱 Node(.runtime の中)の置き場所を OS ごとに決める。
// 起動・配布物の作成・インストール・AIの準備は、フォルダー名や中の場所をここからだけ取る。
// Mac は Apple Silicon(Node 公式の darwin-arm64)と Intel(darwin-x64)で、中は bin/・lib/ に分かれている。
// Mac 用の ZIP には両方を入れ、入口の .command がその Mac に合うほうの node で動かし、インストールでは合うほうだけを写す。
// 版を上げるときは、lib/distribution/distribution.js の公式の SHA-256 も写し直す。
const NODE_VERSION = 'v24.24.0';
const macLayout = (arch) => Object.freeze({
  os: 'mac', arch, folder: `node-${NODE_VERSION}-darwin-${arch}`, node: 'bin/node',
  npmCli: 'lib/node_modules/npm/bin/npm-cli.js', codex: 'bin/codex',
});
// Mac 用の ZIP に入れる同梱 Node の CPU(先頭が、CPU を指定しないときに使うもの)
const MAC_ARCHES = Object.freeze(['arm64', 'x64']);
// 対応する macOS の一番古い版(docs/DISTRIBUTION.md「Mac 版」)。インストールの入口の .command・インストール
// (lib/launch/install.js の macOsSupported)・起動用の .app の LSMinimumSystemVersion がここから取る
// (対応外の macOS 13 で途中まで進んで止まり、OS を上げても入れ直せなくなったため)
const MAC_MIN_MAJOR = 15;
const RUNTIME_LAYOUTS = Object.freeze({
  win32: Object.freeze({
    os: 'windows', arch: 'x64', folder: `node-${NODE_VERSION}-win-x64`, node: 'node.exe',
    npmCli: 'node_modules/npm/bin/npm-cli.js', codex: 'codex.cmd',
  }),
  darwin: Object.freeze(Object.fromEntries(MAC_ARCHES.map((arch) => [arch, macLayout(arch)]))),
});

// CPU を指定しないときに使う CPU。今動いている OS なら今の node の CPU(入口がその Mac に合う node で動かすので、
// インストール・AI の準備・起動用のファイルはそれに合う)。別の OS(Windows の PC で Mac 用を作る・試す)なら先頭のもの
function defaultArch(platform) {
  return platform === process.platform ? process.arch : MAC_ARCHES[0];
}

// 対応していない OS・CPU では null(同梱 Node を使わず、今動いている node を使う)。
// Windows は x64 だけ(ARM の Windows でも x64 の node.exe が動く)なので CPU を見ない。
function runtimeLayout(platform = process.platform, arch = defaultArch(platform)) {
  if (platform === 'darwin') return RUNTIME_LAYOUTS.darwin[arch] || null;
  return RUNTIME_LAYOUTS[platform] || null;
}

// root/.runtime/<フォルダー>/ の中の、'/' 区切りで書いた場所を、今の OS のパスにする
function runtimePath(root, platform, relative = '', arch = defaultArch(platform)) {
  const layout = runtimeLayout(platform, arch);
  if (!layout) return null;
  return path.join(root, '.runtime', layout.folder, ...relative.split('/').filter(Boolean));
}

function bundledNodePath(root, platform = process.platform, arch = defaultArch(platform)) {
  const layout = runtimeLayout(platform, arch);
  return layout ? runtimePath(root, platform, layout.node, arch) : null;
}

module.exports = {
  MAC_ARCHES, MAC_MIN_MAJOR, NODE_VERSION, REQUIRED_NODE, RUNTIME_LAYOUTS, bundledNodePath, nodeVersionMessage, nodeVersionSupported, runtimeLayout, runtimePath,
};
