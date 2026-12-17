'use strict';

// 実行時の関所。このアプリが PC の外へつなぐ前と、利用者のブラウザーでページを開く前に、送り先が台帳(lib/net/destinations.js)に
// あるかを確かめ、なければつながずに断る。見張り(tools/netcheck/check.js)をすり抜けた書き方があっても、ここで止めるため。
// user は、つなごうとしているモジュールの名前(台帳の users と照らす)。
// - この PC の中(127.0.0.1・[::1])へは、LOOPBACK_USERS のモジュールだけがつなげる
// - 院内のネットワークの住所(10.・172.16〜31.・192.168. の IP アドレス)へは、PRIVATE_NETWORK_USERS のモジュールだけがつなげる。
//   名前(ai.hospital.local など)は、名前の解決で外の場所を指しうるので、ここでは数えない(使うなら台帳に足す)
// - それ以外は HTTPS で、台帳の connect の先のうち users にそのモジュールがあるものだけ

const { DESTINATIONS, LOOPBACK_HOSTS, matches } = require('./destinations');

const LOOPBACK_USERS = Object.freeze(['local', 'endpoint']);
const PRIVATE_NETWORK_USERS = Object.freeze(['endpoint']);

function blocked(reason) {
  return Object.assign(new Error('OUTBOUND_BLOCKED'), {
    code: 'OUTBOUND_BLOCKED',
    reason,
    publicMessage: '決められた送り先の外へはつなぎません。',
  });
}

/** @param {string | URL} value */
function parse(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw blocked('invalid_url'); }
  // URL に利用者名・パスワードを入れさせない(送り先の見た目と実際の先を食い違わせない)
  if (url.username || url.password) throw blocked('credentials_in_url');
  return url;
}

// 院内のネットワークの IPv4 の住所か(URL が正規化した書き方で見る。10.1 のような省略や16進も、URL が10進の4つ組に直す)
/** @param {string} hostname */
function isPrivateIpv4(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  if (match.slice(1).some((part) => Number(part) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * つないでよい先か。よければ URL を返し、だめなら OUTBOUND_BLOCKED を投げる
 * @param {string | URL} value
 * @param {string} user
 * @returns {URL}
 */
function checkConnect(value, user) {
  const url = parse(value);
  const hostname = url.hostname.toLowerCase();
  const web = url.protocol === 'https:' || url.protocol === 'http:';
  if (LOOPBACK_HOSTS.includes(hostname)) {
    if (web && LOOPBACK_USERS.includes(user)) return url;
    throw blocked('loopback');
  }
  if (isPrivateIpv4(hostname)) {
    if (web && PRIVATE_NETWORK_USERS.includes(user)) return url;
    throw blocked('private_network');
  }
  if (url.protocol !== 'https:') throw blocked('not_https');
  const listed = DESTINATIONS.some((entry) => entry.kind === 'connect' && (entry.users || []).includes(user) && matches(entry, hostname));
  if (!listed) throw blocked('not_listed');
  return url;
}

/**
 * 利用者のブラウザーで開いてよいページか(台帳の browser の先だけ。HTTPS)
 * @param {string | URL} value
 * @returns {URL}
 */
function checkBrowser(value) {
  const url = parse(value);
  if (url.protocol !== 'https:') throw blocked('not_https');
  const hostname = url.hostname.toLowerCase();
  if (!DESTINATIONS.some((entry) => entry.kind === 'browser' && matches(entry, hostname))) throw blocked('not_listed');
  return url;
}

/** 台帳の connect の先のうち、そのモジュールがつないでよい外の先か(この PC の中・院内は含まない) @param {string} hostname @param {string} user */
function isListedRemote(hostname, user) {
  const name = String(hostname || '').toLowerCase();
  return DESTINATIONS.some((entry) => entry.kind === 'connect' && (entry.users || []).includes(user) && matches(entry, name));
}

module.exports = { checkConnect, checkBrowser, isListedRemote, isPrivateIpv4, LOOPBACK_USERS, PRIVATE_NETWORK_USERS };
