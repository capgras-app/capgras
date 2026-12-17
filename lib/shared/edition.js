'use strict';

// 配布の印(program フォルダーの distribution.json)から、配布の経路と版を読む。
// アプリの名前(lib/shared/app-name.js)・保存の場所(lib/rubrics/storagepaths.js)・起動の番号(lib/launch/identity.js)が
// 同じ読み方を使うよう、ここだけで読む。名前の部品から読むので、ほかの部品を読み込まない(読み込みの輪を作らない)
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
// 配布ZIPの program フォルダーにだけ入る印(lib/distribution/distribution.js が生成する)。
const DISTRIBUTION_MARKER = 'distribution.json';

function isDistributionRoot(root = ROOT) {
  return fs.existsSync(path.join(root, DISTRIBUTION_MARKER));
}

/** @param {string} root */
function readMarker(root) {
  return JSON.parse(fs.readFileSync(path.join(root, DISTRIBUTION_MARKER), 'utf8'));
}

// 配布の経路。印がなければ開発フォルダー('dev')、印の channel が 'store' なら
// Store 版('store')、それ以外の印は ZIP 版('zip')。印があって読めないときは、従来どおり ZIP 版として扱う。
// Store 版はインストール・更新・アンインストールを Store が行い、本体フォルダー(WindowsApps)は読み取り専用。
const CHANNELS = Object.freeze(['dev', 'zip', 'store']);
function distributionChannel(root = ROOT) {
  if (!isDistributionRoot(root)) return 'dev';
  try { return readMarker(root)?.channel === 'store' ? 'store' : 'zip'; } catch { return 'zip'; }
}

// 配布の版。印の edition が 'ikyoku' なら医局版(AI 添削は Codex CLI の方式。ChatGPT の無料プランでも使えるため)、
// それ以外(印がない・読めない・ほかの値)は標準の版(Sign in with ChatGPT)。開発フォルダーと Store 版も標準の版
const EDITIONS = Object.freeze(['standard', 'ikyoku']);
function distributionEdition(root = ROOT) {
  if (!isDistributionRoot(root)) return 'standard';
  try { return readMarker(root)?.edition === 'ikyoku' ? 'ikyoku' : 'standard'; } catch { return 'standard'; }
}

module.exports = { CHANNELS, DISTRIBUTION_MARKER, EDITIONS, distributionChannel, distributionEdition, isDistributionRoot };
