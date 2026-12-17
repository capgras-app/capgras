'use strict';

// 版ごとの、起動の番号・起動中かを確かめる ID・以前の版の場所を読むか。
// 医局版と標準の版は別のアプリとして扱う。同じ PC で両方を入れて同時に起動しても、互いを「すでに起動しています」と
// 見誤らないよう番号と ID を分け、画面の保存(ブラウザーの保存は番号ごとに分かれる)も混ざらないようにする。
// 以前の版の場所(lib/launch/apphome.js の LEGACY_APP_HOME_FOLDER・lib/rubrics/storagepaths.js の PREVIOUS_LOCAL_RULES_FOLDER)は
// 医局版の以前の版が使った所なので、
// 医局版だけが写す元として読む。標準の版は読まない
const { distributionEdition } = require('../shared/edition');

const IDENTITIES = Object.freeze({
  ikyoku: Object.freeze({ port: 3711, appId: 'shiteinote', readsPreviousPlaces: true }),
  standard: Object.freeze({ port: 3741, appId: 'capgras', readsPreviousPlaces: false }),
});

/** @param {string} edition */
function editionIdentity(edition) {
  return edition === 'ikyoku' ? IDENTITIES.ikyoku : IDENTITIES.standard;
}

// 動いているプログラムの版(配布の印から読む。開発フォルダーは標準の版)
/** @param {string} [root] */
function currentIdentity(root) {
  return editionIdentity(distributionEdition(root));
}

module.exports = { IDENTITIES, editionIdentity, currentIdentity };
