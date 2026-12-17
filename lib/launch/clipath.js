'use strict';

// Codex CLIの実行ファイルを、明示指定・同梱Nodeへの導入・PATHの順で解決する。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const RUNTIME_DIR = path.join(ROOT, '.runtime');
const IS_WINDOWS = process.platform === 'win32';

function existingFile(candidate) {
  try { return candidate && fs.statSync(candidate).isFile() ? candidate : null; }
  catch { return null; }
}

function listDirectories(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch { return []; }
}

// 配布物の同梱 Node へグローバルインストールした CLI。
// 同梱 npm の prefix は同梱 Node のフォルダ自身なので、シムはそこに作られる。
// Windows はフォルダーの直下に <名前>.cmd、Mac は bin/<名前>(npm が作るリンク)。
function bundledRuntimeBin(command, runtimeDir = RUNTIME_DIR, platform = process.platform) {
  const shim = platform === 'win32' ? `${command}.cmd` : path.join('bin', command);
  for (const name of listDirectories(runtimeDir)) {
    const found = existingFile(path.join(runtimeDir, name, shim));
    if (found) return found;
  }
  return null;
}

function resolveCodexBin() {
  return process.env.SHITEI_CODEX_BIN
    || bundledRuntimeBin('codex')
    || (IS_WINDOWS ? 'codex.cmd' : 'codex');
}

module.exports = { RUNTIME_DIR, bundledRuntimeBin, resolveCodexBin };
