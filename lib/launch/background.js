'use strict';

// Microsoft Store 版で、使っている間コンソールの窓をタスクバーに残さないための部品。
// node.exe はコンソールのプログラムなので、パッケージの入口から開くと必ずコンソールが付き、窓を隠す指定もできない。
// そこで役を2つのプロセスに分ける(署名のない実行ファイルを足さないよう、どちらも同梱の node.exe で動かす):
// - 表(コンソールのあるプロセス): パッケージの入口。案内・エラーを出し、画面を開き、画面がつながったら閉じる
// - 裏(コンソールのないプロセス): サーバー。画面を閉じるまで動く
// 表を画面がつながるまで残すのは、起動の失敗・使用中・画面が開かないときの案内を、いつものコンソールに出せるように。
// 画面を開くのも表が行う。前面にあるコンソールのプロセスから開かないと、画面がほかの窓の後ろに出ることがあるため。
// 画面のURL(トークンを含む)は、2つのプロセスの間のパイプだけで渡し、引数・環境変数・ファイルに入れない。
const { spawn } = require('node:child_process');

const BACKGROUND_ARG = '--background';

/**
 * 表の側。裏を起こし、裏からの頼みに応じる。結果はどれか1つを1度だけ呼ぶ。
 * @param {{
 *   script: string,
 *   writeLine: (text: string, color?: string) => void,
 *   openBrowser: (url: string) => Promise<'app' | 'default'>,
 *   onConnected: () => void,
 *   onFailed: (failure: { title?: string, message: string, hint?: string } | null) => void,
 *   onSpawnError: (error: unknown) => void,
 *   spawn?: typeof spawn,
 *   execPath?: string,
 * }} options
 */
function runFront(options) {
  let started = false;
  let settled = false;
  /** @param {() => void} action */
  const settle = (action) => {
    if (settled) return;
    settled = true;
    action();
  };
  /** @type {import('node:child_process').ChildProcess} */
  let child;
  try {
    // detached は、表が終わっても裏が動き続けるように(付けないと、Node が終わるときに子も終わらせる)。
    // 標準出力をパイプにすると、表が終わったあとの書き込みが失敗するので捨てる
    child = (options.spawn || spawn)(options.execPath || process.execPath, [options.script, BACKGROUND_ARG], {
      detached: true, windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
  } catch (error) {
    settle(() => options.onSpawnError(error));
    return;
  }
  /** @param {object} message */
  const reply = (message) => {
    if (child.connected) child.send(message, () => { /* 裏がもういなければ、下の disconnect で気づく */ });
  };
  child.once('spawn', () => { started = true; });
  child.on('error', (error) => { if (!started) settle(() => options.onSpawnError(error)); });
  child.on('message', (/** @type {any} */ message) => {
    if (settled) return;
    if (message?.type === 'line') options.writeLine(String(message.text), message.color);
    else if (message?.type === 'open') {
      Promise.resolve().then(() => options.openBrowser(message.url)).then(
        (opened) => reply({ type: 'opened', opened }),
        () => reply({ type: 'opened', failed: true }),
      );
    } else if (message?.type === 'connected') {
      settle(() => {
        if (child.connected) child.disconnect();
        child.unref();
        options.onConnected();
      });
    } else if (message?.type === 'failed') settle(() => options.onFailed(message.failure));
  });
  // 裏が理由を言わずに終わったとき。exit は残りの知らせを読み切る前に来ることがあるので、読み切ったあとに来る disconnect で見る
  child.once('disconnect', () => settle(() => options.onFailed(null)));
}

/**
 * 裏の側。lib/launch/node-launch.js の launch に渡す差し替えと、失敗を表へ渡す関数を返す。
 * 画面がつながる前に表がいなくなったら(コンソールの窓を閉じたときなど)、onLost を呼ぶ。案内にも「このウィンドウを
 * 閉じると終了します」と出しており、画面もコンソールもないまま動き続けるプロセスを残さないため。
 * @param {{ link?: any, onLost: () => void }} options
 */
function connectToFront({ link = process, onLost }) {
  let screenConnected = false;
  /** @type {{ resolve: (opened: any) => void, reject: (error: Error) => void } | null} */
  let opening = null;
  // 表がいなくなったあとは何もしない(送ろうとすると例外になり、動いているアプリを止めてしまうため)
  /** @param {object} message @returns {Promise<void>} */
  const send = (message) => new Promise((resolve) => {
    if (!link.connected) { resolve(); return; }
    try { link.send(message, () => resolve()); } catch { resolve(); }
  });
  link.on('message', (/** @type {any} */ message) => {
    if (message?.type !== 'opened' || !opening) return;
    const { resolve, reject } = opening;
    opening = null;
    if (message.failed) reject(new Error('ブラウザーを自動で開けませんでした。'));
    else resolve(message.opened);
  });
  link.once('disconnect', () => {
    opening?.resolve(null);
    opening = null;
    if (!screenConnected) onLost();
  });
  return {
    launchOptions: {
      write: (/** @type {string} */ text, /** @type {string} */ color) => { send({ type: 'line', text, color }); },
      openBrowser: (/** @type {string} */ url) => new Promise((resolve, reject) => {
        if (!link.connected) { resolve(null); return; }
        opening = { resolve, reject };
        send({ type: 'open', url });
      }),
      serverOptions: {
        onScreenConnected: () => { screenConnected = true; send({ type: 'connected' }); },
      },
    },
    // 例外そのものは渡さず、コンソールに出す文だけを渡す。送り終わるまで待てるよう Promise を返す
    /** @param {any} error */
    fail: (error) => send({ type: 'failed', failure: {
      title: error?.reportTitle, message: String(error?.publicMessage || error?.message || error), hint: error?.reportHint,
    } }),
  };
}

module.exports = { BACKGROUND_ARG, connectToFront, runFront };
