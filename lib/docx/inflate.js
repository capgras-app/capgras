'use strict';

const zlib = require('node:zlib');

// ZIP の部品(raw deflate)を展開する。展開した大きさが limit を超えたら、展開の途中で
// code 'ERR_BUFFER_TOO_LARGE' のエラーで止める(ZIP 爆弾を全部展開してから測らないため)。
// ブラウザで動かす記載チェックは、同じ約束の別の実装(web/check/shims/inflate.js)に差し替える。
async function inflateRaw(compressed, limit) {
  return zlib.inflateRawSync(compressed, { maxOutputLength: limit });
}

module.exports = { inflateRaw };
