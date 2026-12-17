'use strict';

// Windows のインストール先から動いているアプリに、外から終わってもらうための窓口。
// 「設定」→「アプリ」の一覧からのアンインストールは窓が後ろに隠れるので、アプリが動いていても止まらずに済むよう、
// 動いているアプリへ終わるよう頼む(scripts/launch.js の uninstall)。
// 動いているアプリは名前付きパイプで待ち、パイプの名前と合言葉をインストール先の印のファイル(.stop-<pid>)に書く。
// 名前付きパイプの名前は誰でも一覧で見られるので、名前でなく合言葉で頼む人を確かめる。印のファイルは利用者ごとの
// インストール先にあり、ほかの利用者は合言葉を読めない。合言葉が合わないつなぎは、何もせずに切る。
// 頼む側はパイプにつなぐだけで、プロセスを強制で止めない(pid が別のプロセスに使い回されていても、それを止めない)。
// 頼まれたアプリは、画面を閉じたときと同じ手順(AI の中断・一時領域の片付け)で終わる。
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { APP_NAME } = require('../shared/app-name');

const MARK = /^\.stop-(\d+)$/;
const HEX = /^[0-9a-f]{32}$/;
const TOKEN_LENGTH = 32;
// 合言葉を送り終えるまでの期限(つないだときから)
const AUTH_TIMEOUT_MS = 3000;
// 受け付けたことを頼んだ側に返す1文字
const ACCEPTED = 'y';

/** @param {string} name */
function pipeName(name) {
  return `\\\\.\\pipe\\${APP_NAME}-stop-${name}`;
}

/**
 * 終わるよう頼まれたら onStop を呼ぶ窓口を開く。Windows 以外と、開けなかったときは null(起動は続ける)。
 * 窓口はアプリが終わるのを引き止めない。返す関数で閉じ、印を消す
 * @param {string} programRoot
 * @param {() => void} onStop
 * @param {{ platform?: string, pid?: number, pipes?: typeof net }} [options]
 * @returns {Promise<(() => void) | null>}
 */
async function listenForStop(programRoot, onStop, options = {}) {
  if ((options.platform || process.platform) !== 'win32') return null;
  const pid = options.pid ?? process.pid;
  // 窓を閉じて打ち切られた・強制で終わったときに残った印を消す(もう動いていないプロセスのものだけ)
  for (const mark of readStopMarks(programRoot)) {
    if (mark.pid !== pid && !isAlive(mark.pid)) { try { fs.rmSync(path.join(programRoot, `.stop-${mark.pid}`), { force: true }); } catch { /* 残しても害はない */ } }
  }
  const name = crypto.randomBytes(16).toString('hex');
  const token = Buffer.from(crypto.randomBytes(16).toString('hex'));
  const server = (options.pipes || net).createServer((socket) => {
    socket.on('error', () => {});
    // 合言葉を送らずにつなぎ続ける相手を残さない。少しずつ送り続けても延びないよう、つないだときからの期限で切る。
    // つないでいる相手がアプリの終わりを引き止めないようにする
    socket.unref();
    const deadline = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS);
    deadline.unref();
    socket.once('close', () => clearTimeout(deadline));
    /** @type {Buffer[]} */
    const chunks = [];
    let length = 0;
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length < TOKEN_LENGTH) return;
      // 最初の合言葉の長さだけを比べる(後ろに続いた分は見ない)。一度比べたら、それ以上は受け取らない
      socket.removeAllListeners('data');
      clearTimeout(deadline);
      const received = Buffer.concat(chunks).subarray(0, TOKEN_LENGTH);
      if (!crypto.timingSafeEqual(received, token)) { socket.destroy(); return; }
      // 受け付けたことが頼んだ側に届いてから終わり始める(すぐ終わるときに、届かないまま切れないように)
      socket.end(ACCEPTED, () => {
        try { onStop(); } catch { /* 終われなければ、頼んだ側が時間切れで知らせる */ }
      });
    });
  });
  try {
    await new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
      server.once('error', reject);
      server.listen(pipeName(name), resolve);
    });
  } catch {
    return null;
  }
  server.on('error', () => {});
  server.unref();
  const file = path.join(programRoot, `.stop-${pid}`);
  try { fs.writeFileSync(file, `${name}\n${token.toString()}`, { flag: 'w' }); } catch { server.close(); return null; }
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try { fs.rmSync(file, { force: true }); } catch { /* もうない */ }
    server.close();
  };
}

// 合図を送る権限のないプロセス(EPERM。別の利用者・OS のもの)は、この利用者が動かしているこのアプリではない
/** @param {number} pid */
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * インストール先の印から、窓口の名前と合言葉を読む(読めないもの・形の違うものは飛ばす)
 * @param {string} programRoot
 * @returns {Array<{ pid: number, name: string, token: string }>}
 */
function readStopMarks(programRoot) {
  let names = [];
  try { names = fs.readdirSync(programRoot); } catch { return []; }
  /** @type {Array<{ pid: number, name: string, token: string }>} */
  const marks = [];
  for (const file of names) {
    const match = MARK.exec(file);
    if (!match) continue;
    let lines = [];
    try { lines = fs.readFileSync(path.join(programRoot, file), 'utf8').split('\n').map((line) => line.trim()); } catch { continue; }
    if (lines.length === 2 && HEX.test(lines[0]) && HEX.test(lines[1])) marks.push({ pid: Number(match[1]), name: lines[0], token: lines[1] });
  }
  return marks;
}

/**
 * 印のある窓口のすべてに、終わるよう頼む。受け付けたアプリの pid を返す(印がない・どの窓口も受け付けないときは空)
 * @param {string} programRoot
 * @param {{ platform?: string, pipes?: typeof net, timeoutMs?: number }} [options]
 * @returns {Promise<number[]>}
 */
async function requestStop(programRoot, options = {}) {
  if ((options.platform || process.platform) !== 'win32') return [];
  const pipes = options.pipes || net;
  const marks = readStopMarks(programRoot);
  const results = await Promise.all(marks.map(({ name, token }) => new Promise((resolve) => {
    const socket = pipes.connect(pipeName(name));
    let reply = '';
    let settled = false;
    const done = (/** @type {boolean} */ ok) => { if (settled) return; settled = true; socket.destroy(); resolve(ok); };
    socket.once('connect', () => socket.write(token));
    socket.on('data', (chunk) => { reply += chunk.toString(); });
    socket.once('end', () => done(reply === ACCEPTED));
    socket.once('close', () => done(reply === ACCEPTED));
    socket.once('error', () => done(false));
    socket.setTimeout(options.timeoutMs ?? 3000, () => done(false));
  })));
  return marks.filter((_, index) => results[index]).map((mark) => mark.pid);
}

/**
 * 頼んだアプリが終わるまで待つ。待ち受けが閉じても後片付け(受け付け中の要求・AI の中断)は続くので、プロセスが
 * 終わったこと(終わるときに消す印がない、かプロセスがもうない)で見る。waitMs のうちに終われば true
 * @param {string} programRoot
 * @param {number[]} pids
 * @param {{ waitMs?: number, intervalMs?: number, alive?: (pid: number) => boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function waitForStopped(programRoot, pids, options = {}) {
  const alive = options.alive || isAlive;
  const deadline = Date.now() + (options.waitMs ?? 20000);
  const running = () => pids.filter((pid) => fs.existsSync(path.join(programRoot, `.stop-${pid}`)) && alive(pid));
  while (running().length) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 250));
  }
  return true;
}

module.exports = { listenForStop, pipeName, readStopMarks, requestStop, waitForStopped };
