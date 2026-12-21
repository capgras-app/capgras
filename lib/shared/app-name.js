'use strict';

// アプリの名前と、名前から決まるフォルダー・ファイルの名前。名前を変えるときはこのファイルだけを直す。
// 医局版(配布の印の edition が 'ikyoku')と標準の版(開発フォルダー・Store 版を含む)は別のアプリなので、名前も版で分ける。
// サーバー・起動・配布の部品と画面(サーバーが /app-name.js として配り、画面は window.AppName を使う)の両方が、このファイルだけを使う。
// Node の部品には動いているプログラムの版の名前を渡し、版を選んで作る所(配布物を作る道具)は namesFor で版を指す。
// 画面へは、サーバーが配るときに APP_EDITION_PLACEHOLDER を動いている版に置き換える(置き換えていなければ標準の版)。
// 画面の HTML の名前は、サーバーが配るときに APP_NAME_PLACEHOLDER をその版の名前に置き換える。
// 名前は英字だけにする(インストール・アンインストールの cmd と PowerShell の台本は英数字だけで書くため)。
// DOM に触れない値だけを置く

(function attach(root) {
  // 画面・コンソール・窓の題名・Word のコメントの作成者・ChatGPT への登録の名前。
  // インストール先・追加ルール・スタートメニュー・Mac の .app のフォルダーやファイルの名前にも使う
  const APP_NAMES = Object.freeze({ standard: 'Capgras', ikyoku: 'ShiteiNote' });
  const APP_NAME_PLACEHOLDER = '__APP_NAME__';
  // サーバーが画面へ配るときに、この文字列の印(ファイルの中でここ1か所だけ)を版に置き換える。
  // Node では置き換えないので、印そのものになる
  const SERVED_EDITION = '__APP_EDITION__';
  // 配布の経路(dev・zip・store。lib/shared/edition.js)。版と同じく、サーバーが配るときに置き換える
  // (置き換えていなければ Store 版でないものとして扱う)
  const SERVED_CHANNEL = '__APP_CHANNEL__';

  /** @param {string} [edition] */
  function namesFor(edition) {
    const APP_NAME = edition === 'ikyoku' ? APP_NAMES.ikyoku : APP_NAMES.standard;
    // ホームのフォルダーと Mac の識別子は小文字で書く慣わしなので、名前を小文字にして作る
    const lowerName = APP_NAME.toLowerCase();
    return Object.freeze({
      APP_NAME,
      // ホームに置くフォルダー(ChatGPT のログイン・PC ごとの ID・Codex CLI の確かめた版の記録)
      APP_HOME_FOLDER: `.${lowerName}`,
      // Mac のインストールで作る .app の識別子
      MAC_BUNDLE_ID: `local.${lowerName}.launcher`,
      // 展開したフォルダーに置くインストールの入口
      INSTALLER_CMD: `${APP_NAME}をインストール.cmd`,
      MAC_INSTALLER: `${APP_NAME}をインストール.command`,
      // Store 版の追加ルールとログインの控えの置き場所(ZIP 版の場所と分ける)
      STORE_DATA_FOLDER: `${APP_NAME}-Store`,
    });
  }

  // 起動し直すときに開く入口の言い方(「もう一度開いてください。」の前。読点や「を」まで含めて返す)。サーバーの知らせと画面の帯が同じ言い方になるよう、ここだけで決める。
  // Mac にはデスクトップ・スタートメニューの入口がないので Spotlight で探す。Store 版はデスクトップのショートカットを作らない
  /** @param {{ appName: string, mac: boolean, channel?: string }} where */
  function relaunchFrom({ appName, mac, channel }) {
    if (mac) return `Spotlightで${appName}と入力して、`;
    return `${channel === 'store' ? 'スタートメニュー' : 'デスクトップかスタートメニュー'}から、${appName}を`;
  }

  const shared = { APP_NAMES, APP_NAME_PLACEHOLDER, namesFor, relaunchFrom };
  if (typeof module === 'object' && module.exports) {
    // 動いているプログラムの版(配布の印から読む)
    const { distributionChannel, distributionEdition } = require('./edition');
    const edition = distributionEdition();
    module.exports = Object.freeze({ ...namesFor(edition), EDITION: edition, CHANNEL: distributionChannel(),
      APP_EDITION_PLACEHOLDER: SERVED_EDITION, APP_CHANNEL_PLACEHOLDER: SERVED_CHANNEL, ...shared });
  } else {
    root.AppName = Object.freeze({ ...namesFor(SERVED_EDITION), CHANNEL: SERVED_CHANNEL, ...shared });
  }
}(typeof window === 'undefined' ? globalThis : window));
