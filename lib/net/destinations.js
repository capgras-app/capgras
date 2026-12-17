'use strict';

// 通信先の台帳。このアプリが PC の外とやりとりしうる先を、ここにすべて並べる。
// - 台帳にない先へは、実行時の関所(lib/net/outbound.js)がつなぐ前に断る
// - 配布するコードに台帳にないホスト名や、決まった場所の外で通信を始める書き方があれば、見張り(tools/netcheck/check.js)が
//   テストと commit 前の検査で止める
// 先を足すのは作成者が了承したときだけ。足すときは、運営する会社とデータの扱い(保存・学習への利用・処理する国)を確かめ、
// 「いつ・何を送るか」を書く。
//
// kind:
//   connect   このアプリ(サーバー)が直接つなぐ。users に、つないでよいモジュールの名前を書く
//   browser   利用者の既定のブラウザーで開く(このアプリは送らない。開くページのアドレスだけを渡す)
//   program   ほかのプログラムに引数で渡す(そのプログラムがつなぐ)
//   link      画面・文書の中の、利用者が押したときだけ開くリンク
//   reference コードの注釈の中の出典だけ(つながない)

/**
 * @typedef {object} Destination
 * @property {string} id
 * @property {'connect' | 'browser' | 'program' | 'link' | 'reference'} kind
 * @property {string} [host] 名前が決まった先
 * @property {RegExp} [pattern] 名前の形で決まる先(地域ごとの窓口など)。^…$ で全体を照らす
 * @property {string[]} [users] connect のとき、つないでよいモジュール(lib/net/outbound.js の user)
 * @property {string} when いつ
 * @property {string} sends 何を送るか
 */

/** @type {Destination[]} */
const ENTRIES = [
  {
    id: 'openai-api', kind: 'connect', host: 'api.openai.com', users: ['siwc', 'endpoint'],
    when: 'AI 添削を実行したとき・使えるモデルを調べるとき(ChatGPT のプラン)。OpenAI と同じ形の窓口の方式で、送り先にこの窓口を指定して AI 添削をしたとき',
    sends: 'マスキング済みの指示文とレポート。ChatGPT のプランではログインで受け取ったアクセストークン、窓口の方式では SHITEI_AI_ENDPOINT_KEY の API キー',
  },
  {
    id: 'openai-auth', kind: 'connect', host: 'auth.openai.com', users: ['siwc'],
    when: 'ChatGPT のプランにログイン・ログアウトするとき、ログインを更新するとき(医局版の起動で、標準の版から残ったログインを取り消すときも)',
    sends: 'ログインの手続きの値(患者情報は送らない)',
  },
  {
    id: 'openai-authorize', kind: 'browser', host: 'auth.openai.com',
    when: 'ChatGPT のプランのログインを始めたとき', sends: 'なし(ログインのページを開くだけ)',
  },
  {
    id: 'chatgpt-usage', kind: 'browser', host: 'chatgpt.com',
    when: '「使用量を見る」を押したとき', sends: 'なし(使用量のページを開くだけ)',
  },
  {
    id: 'sakura-ai', kind: 'connect', pattern: /^api\.ai\.sakura\.ad\.jp$/, users: ['local'],
    when: '開発する人がオープンウェイトのモデルを測るとき(環境変数を付けたときだけ。利用者の画面からは使えない)',
    sends: 'マスキング済みの指示文(合成データ)',
  },
  {
    id: 'npm-registry', kind: 'program', host: 'registry.npmjs.org',
    when: 'Codex CLI を入れるとき(医局版と、標準の版の予備の方式。npm に取得元として渡す)', sends: 'なし(部品を取得するだけ)',
  },
  {
    id: 'mhlw', kind: 'link', host: 'www.mhlw.go.jp',
    when: '評価基準の画面で出典のリンクを押したとき', sends: 'なし',
  },
  {
    id: 'distribution-page', kind: 'link', host: 'app.capgras.workers.dev',
    when: '使い方.txt に書いた配布のページ(利用者が開いたときだけ)', sends: 'なし',
  },
  {
    id: 'license-apache', kind: 'link', host: 'www.apache.org',
    when: 'LICENSE の本文の中のリンク', sends: 'なし',
  },
  {
    id: 'license-font', kind: 'link', host: 'scripts.sil.org',
    when: '同梱の字形の使用許諾(OFL)の本文の中のリンク', sends: 'なし',
  },
  {
    id: 'license-font-source', kind: 'link', host: 'github.com',
    when: '同梱の字形の使用許諾の本文の中の、字形の出どころのリンク', sends: 'なし',
  },
  {
    id: 'nodejs-dist', kind: 'reference', host: 'nodejs.org',
    when: '同梱 Node の指紋の出典の注釈だけ', sends: 'なし',
  },
];

/** @type {ReadonlyArray<Readonly<Destination>>} */
const DESTINATIONS = Object.freeze(ENTRIES.map((entry) => Object.freeze(entry)));

// XML の名前空間・文書型の識別子。文字列として書くだけで、つながない
const NAMESPACE_HOSTS = Object.freeze(['schemas.openxmlformats.org', 'purl.oclc.org', 'www.w3.org', 'www.apple.com']);

// この PC の中。localhost は名前の解決で別の場所を指しうるので数えない
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', '[::1]']);

/** @param {Destination} entry @param {string} hostname */
function matches(entry, hostname) {
  const name = String(hostname || '').toLowerCase();
  if (entry.host) return entry.host === name;
  return Boolean(entry.pattern && entry.pattern.test(name));
}

/** 台帳のどれかに当たるか(kind を問わない。見張りが使う) @param {string} hostname */
function isListedHost(hostname) {
  const name = String(hostname || '').toLowerCase();
  return DESTINATIONS.some((entry) => matches(entry, name)) || NAMESPACE_HOSTS.includes(name) || LOOPBACK_HOSTS.includes(name);
}

module.exports = { DESTINATIONS, NAMESPACE_HOSTS, LOOPBACK_HOSTS, matches, isListedHost };
