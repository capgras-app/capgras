'use strict';

// 利用者のホームに置くこのアプリのフォルダー(ChatGPT のログイン情報・Codex の確かめた版の記録)。
// 医局版は、以前の版の名前(LEGACY_APP_HOME_FOLDER)から今の名前へ移した(名前は版ごと。lib/shared/app-name.js)。
// 以前の版で作ったフォルダーは、最初に使うときに新しい名前へ移す(ログインし直さなくて済むように)。
// 移すのは以前の版の場所を読む版だけ(lib/launch/identity.js。標準の版は医局版の以前の版の場所を読まない)。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { APP_HOME_FOLDER } = require('../shared/app-name');
const { currentIdentity } = require('./identity');

const LEGACY_APP_HOME_FOLDER = '.shitei-report-checker';

// フォルダーか、フォルダーを指すリンク(利用者がほかの場所へ移してリンクを置いた場合)。
// リンクは名前だけ付け替わり、指す先は変わらない。ファイルや、ファイルを指すリンクは移さない
function isMovable(target, lstat, stat) {
  try {
    const own = lstat(target);
    if (own.isDirectory()) return true;
    return own.isSymbolicLink() && stat(target).isDirectory();
  } catch { return false; }
}

function exists(target, lstat) {
  try { lstat(target); return true; } catch { return false; }
}

// home は呼ぶ側が決める(siwc は OS のアカウントの情報から取る。環境変数で変えさせないため)。
// 旧フォルダー(またはそれを指すリンク)は、新しい名前のものがまだないときだけ移す。
// 移せなかったとき(ほかのプロセスが同時に移した・ファイルを開いている など)は、新しい名前ができていればそれを、
// なければ旧フォルダーをそのまま使う(ログイン情報を見失わないように)。
function appHomeDir(home, options = {}) {
  const { lstat = fs.lstatSync, stat = fs.statSync, rename = fs.renameSync, readsPreviousPlaces = true } = options;
  const current = path.join(home, APP_HOME_FOLDER);
  if (!readsPreviousPlaces) return current;
  const legacy = path.join(home, LEGACY_APP_HOME_FOLDER);
  if (exists(current, lstat) || !isMovable(legacy, lstat, stat)) return current;
  try {
    rename(legacy, current);
    return current;
  } catch {
    return exists(current, lstat) ? current : legacy;
  }
}

// 本番で使う保存先。ホームは HOME・USERPROFILE の環境変数でなく OS のアカウントの情報から取る
// (環境変数でほかの場所を指させ、そこのフォルダーを移させないため)。
// 決めた保存先はプロセスの間変えない(旧名で始めたログインの途中に移し替えが成功すると、
// ログイン中の状態とトークンの書き先が旧名・新名に分かれて見失うため)
/** @type {string|null} */
let decided = null;
/** @returns {string} */
function defaultAppHomeDir() {
  if (!decided) decided = appHomeDir(os.userInfo().homedir, { readsPreviousPlaces: currentIdentity().readsPreviousPlaces });
  return decided;
}

module.exports = { APP_HOME_FOLDER, LEGACY_APP_HOME_FOLDER, appHomeDir, defaultAppHomeDir };
