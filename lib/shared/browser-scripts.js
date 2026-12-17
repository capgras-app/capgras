'use strict';

// 画面とサーバーが同じファイルを使う部品のうち、画面へ配るもの(URL の名前 → ファイル)。
// サーバーはこの表にあるものだけを lib/shared/ から配る(利用者の URL からほかのファイルの道を作らない)

const path = require('node:path');

const SHARED_BROWSER_SCRIPTS = Object.freeze(new Map([
  ['app-name.js', path.join(__dirname, 'app-name.js')],
  ['text-match.js', path.join(__dirname, 'text-match.js')],
  ['finding-merge.js', path.join(__dirname, 'finding-merge.js')],
]));

module.exports = { SHARED_BROWSER_SCRIPTS };
