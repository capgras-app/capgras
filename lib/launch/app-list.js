'use strict';

// Windows の「設定」→「アプリ」→「インストールされているアプリ」に載せる・外す。
// アプリを消したい人はまずそこを開くので、スタートメニューの中のアンインストールを知らなくても消せるようにする。
// 書くのは利用者ごとの場所(HKCU)なので、管理者の権限は要らない。PowerShell を使わず、Windows に入っている
// reg.exe をフルパスで、シェルを通さず引数の配列で起こす。
// 一覧の「アンインストール」は、スタートメニューのものと同じアンインストール.cmd を、一覧からの印(/applist)を付けて開く。
// 「設定」は消す前に自分で確かめを出し、開いた窓は前に出られず後ろに隠れることがあるので、その窓では聞き直さない。
// 同じ値を使うコントロールパネルの「プログラムと機能」や winget は確かめを出さないが、どれも利用者がアンインストールを
// 選んだ操作なので、聞かずに進めてよいとする。
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { APP_NAME } = require('../shared/app-name');

const KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}`;
// 一覧から開いたことをアンインストール.cmd に伝える印(lib/launch/install.js の uninstallerCmd)
const FROM_APP_LIST = '/applist';

/**
 * @param {Record<string, string|undefined>} env
 * @returns {string}
 */
function regExe(env) {
  return path.win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', 'reg.exe');
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {(args: string[]) => void}
 */
function defaultRun(env) {
  return (args) => { execFileSync(regExe(env), args, { stdio: 'ignore', windowsHide: true, shell: false, timeout: 15000 }); };
}

/**
 * 一覧に載せる値。target はインストール先、uninstaller はその中のアンインストール.cmd
 * @param {{ target: string, uninstaller: string, icon: string, version?: string|null, env?: Record<string, string|undefined> }} options
 * @returns {Array<[string, 'REG_SZ'|'REG_DWORD', string]>}
 */
function entryValues({ target, uninstaller, icon, version, env = process.env }) {
  const cmd = path.win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', 'cmd.exe');
  /** @type {Array<[string, 'REG_SZ'|'REG_DWORD', string]>} */
  const values = [
    ['DisplayIcon', 'REG_SZ', icon],
    ['InstallLocation', 'REG_SZ', target],
    // .cmd は直に開けない呼び出し方もあるので、cmd.exe に渡す。外側の引用符は /c の決まり(先頭と末尾の " を外す)のため
    ['UninstallString', 'REG_SZ', `"${cmd}" /c ""${uninstaller}" ${FROM_APP_LIST}"`],
    // 変更・修復はないので、一覧にそのボタンを出さない
    ['NoModify', 'REG_DWORD', '1'],
    ['NoRepair', 'REG_DWORD', '1'],
  ];
  if (version) values.push(['DisplayVersion', 'REG_SZ', String(version)]);
  // 名前は最後に書く。一覧は名前のない項目を出さないので、途中で書けなくなっても、押しても動かない項目を見せない
  values.push(['DisplayName', 'REG_SZ', APP_NAME]);
  return values;
}

/**
 * 一覧に載せる(同じ名前の項目があれば書き直す)。載せられなくてもインストールは続けるので、呼ぶ側で例外を捨てる
 * @param {{ target: string, uninstaller: string, icon: string, version?: string|null, env?: Record<string, string|undefined>, run?: (args: string[]) => void }} options
 */
function registerApp(options) {
  // cmd.exe は引用符の中でも %…% を環境変数として読み替え、" で引用が切れる。そういう場所では一覧から開いても
  // 別の場所を探して動かないので、載せない(スタートメニューのアンインストールからは消せる)
  if (/[%"\r\n]/.test(options.uninstaller)) throw new Error('アンインストールの項目を、Windowsのアプリの一覧に登録できませんでした。');
  const env = options.env || process.env;
  const run = options.run || defaultRun(env);
  // 前の版の項目に、今の版にない値(版番号など)を残さない
  unregisterApp({ env, run });
  for (const [name, type, data] of entryValues({ ...options, env })) {
    run(['add', KEY, '/v', name, '/t', type, '/d', data, '/f']);
  }
}

/**
 * 一覧から外す。項目がなければ何もしない
 * @param {{ env?: Record<string, string|undefined>, run?: (args: string[]) => void }} [options]
 * @returns {boolean} 外したか(なかったときも false)
 */
function unregisterApp(options = {}) {
  const env = options.env || process.env;
  const run = options.run || defaultRun(env);
  try { run(['delete', KEY, '/f']); return true; } catch { return false; }
}

module.exports = { FROM_APP_LIST, KEY, entryValues, regExe, registerApp, unregisterApp };
