#!/usr/bin/env node
'use strict';

// package.json のスクリプトから呼ぶ。同梱の Node 24(.runtime)があればそれで、なければこの node で引数を実行する。
// PATH の Node が 22 系でも同梱で動かす。git の worktree には .runtime が無いので、本体のフォルダーの同梱を使う
// (.runtime を worktree へリンクでつなぐと、リンクを拒む配布・Store 版の検査とそのテストに掛かるため、場所だけを借りる)。
// どちらも無い clone では PATH の Node(24.24.0 以上の 24 系が要る)で動かす。開発用の道具で、配布物には入らない。

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { bundledNodePath } = require('../lib/launch/runtime');

const ROOT = path.join(__dirname, '..');

/**
 * git の worktree なら本体のフォルダーの場所を返す。worktree では .git がフォルダーでなく、
 * 本体の .git/worktrees/<名前> を指すファイル(gitdir: …)で、その中の commondir が本体の .git を指す。
 * git を起動せずにファイルだけで決める(テストのたびに子プロセスを増やさないため)
 * @param {string} root
 * @returns {string | null}
 */
function worktreeMainRoot(root) {
  try {
    const dotGit = path.join(root, '.git');
    if (!fs.lstatSync(dotGit).isFile()) return null;
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match) return null;
    const gitDir = path.resolve(root, match[1]);
    const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    // 本体の .git でなければ(--separate-git-dir などの形)、本体のフォルダーが決まらないので使わない
    if (path.basename(commonDir) !== '.git') return null;
    const main = path.dirname(commonDir);
    // 名前だけでは --separate-git-dir の置き場所(…/x/.git)と見分けられないので、Claude の worktree の置き場所
    // (本体の .claude/worktrees/ の下)にあり、本体の .git がフォルダーのときだけ本体と認める
    const rel = path.relative(path.join(main, '.claude', 'worktrees'), root);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.lstatSync(path.join(main, '.git')).isDirectory()) return null;
    return main;
  } catch {
    return null;
  }
}

/** @param {string} [root] */
function candidates(root = ROOT) {
  const main = worktreeMainRoot(root);
  return [bundledNodePath(root), main ? bundledNodePath(main) : null];
}

/** @param {Array<string | null> | string | null} [bundled] @param {string} [current] */
function chooseNode(bundled = candidates(), current = process.execPath) {
  const list = Array.isArray(bundled) ? bundled : [bundled];
  return list.find((p) => p && fs.existsSync(p)) ?? current;
}

function main(argv = process.argv.slice(2)) {
  const result = spawnSync(chooseNode(), argv, { stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`Node を起動できませんでした: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { BUNDLED_NODE: bundledNodePath(ROOT), candidates, chooseNode, worktreeMainRoot };
