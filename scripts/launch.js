'use strict';

// インストールしたショートカット(同梱の node.exe を直接指す)、<アプリの名前>をインストール.cmd(--install)、
// 開発フォルダーの 起動.cmd が、同梱のnode.exeでこのファイルを実行する。PowerShell は経由しない。
// Mac 版は、<アプリの名前>をインストール.command(--install)、インストールで作る <アプリの名前>.app の中の
// <アプリの名前>.command、アンインストール.command(--uninstall)が、同梱の bin/node でこのファイルを実行する。
// ショートカットから開いたときは間に CMD がなく、ここで落ちると理由を読む前に窓が閉じる。表示の部品が
// 読めなくても理由を出してキーを待てるよう、読み込みの失敗は覚えておき、下の起動の処理で知らせる
// ほかの部品(lib/launch/node-launch など)は main の中で読む。
let loadError = null;
const ui = (() => {
  try { return require('../lib/launch/console-ui').createConsoleUi(); } catch (error) {
    loadError = error;
    const write = (text = '') => process.stdout.write(`${text}\n`);
    return { init() {}, header() { write(appName()); }, line: write, notice: (lines) => { write(); lines.forEach((item) => write(`  ${typeof item === 'string' ? item : item.text}`)); write(); } };
  }
})();

// 表示の部品が読めないときも名前を出せるよう、名前の部品だけを別に読む(それも読めないほど壊れていれば「このアプリ」と呼ぶ)
function appName() {
  try { return require('../lib/shared/app-name').APP_NAME; } catch { return 'このアプリ'; }
}

async function main(args = process.argv.slice(2), dependencies = {}) {
  const { nodeVersionSupported, nodeVersionMessage } = require('../lib/launch/runtime');
  if (!nodeVersionSupported()) throw new Error(nodeVersionMessage());
  // --uninstall の後ろには、アンインストール.cmd が消そうとしている自分の場所が付き、Windows の「設定」→「アプリ」の
  // 一覧から開いたときは、さらに --from-app-list が付く(lib/launch/install.js の uninstallerCmd)
  const uninstalling = args[0] === '--uninstall';
  const fromAppList = uninstalling && args.length === 3 && args[2] === '--from-app-list';
  const valid = uninstalling ? (args.length <= 2 || fromAppList) : (args.length === 0 || (args.length === 1 && ['--prepare-ai', '--install'].includes(args[0])));
  if (!valid) throw new Error('起動のしかたが正しくありません。');
  // Microsoft Store 版はインストール・アンインストールを Store が行う。本体フォルダーは読み取り専用なので、
  // ZIP 版の入れ替え・アンインストールの処理を通さない
  const channel = dependencies.channel || require('../lib/rubrics/storagepaths').distributionChannel(require('node:path').join(__dirname, '..'));
  if (channel === 'store' && (uninstalling || args[0] === '--install')) {
    throw new Error(uninstalling ? 'Microsoft Store版は、Windowsの設定のアプリから\nアンインストールしてください。' : 'Microsoft Store版は、Microsoft Storeから\nインストールしてください。');
  }
  // Store 版は ChatGPT のプランだけで AI 添削し、Codex CLI を同梱しない。予備の方式への切り替え(SHITEI_USE_CODEX_CLI)と
  // その準備(--prepare-ai)は受け付けない(同じプロセスで動くサーバーも、この環境変数で方式を決める)
  if (channel === 'store') {
    if (args[0] === '--prepare-ai') throw new Error('起動のしかたが正しくありません。');
    delete (dependencies.env || process.env).SHITEI_USE_CODEX_CLI;
    delete (dependencies.env || process.env).SHITEI_EDITION;
  }
  // 医局版は Codex CLI の方式で AI 添削する(ChatGPT の無料プランでも使えるため)。切り替えは Store 版と同じく環境変数で行う。
  // 版も環境変数で伝え、Codex CLI の方式は医局版のときだけ13歳未満の症例を送らない(lib/ai/providers/index.js)。
  // 方式の切り替えと同じ読み取りから決めるので、医局版で Codex CLI を使うのに止めがない、ということが起きない
  // 版は配布の印から読む(テストは readEdition で印の読み方を差し替える)
  const edition = (dependencies.readEdition || require('../lib/rubrics/storagepaths').distributionEdition)(require('node:path').join(__dirname, '..'));
  if (channel === 'zip' && edition === 'ikyoku') Object.assign(dependencies.env || process.env, { SHITEI_USE_CODEX_CLI: '1', SHITEI_EDITION: 'ikyoku' });
  if (!dependencies.launch) {
    ui.init();
    ui.header();
  }
  const requested = args.includes('--prepare-ai');
  const programRoot = require('node:path').join(__dirname, '..');
  const mac = (dependencies.platform || process.platform) === 'darwin';
  // Mac の npm の codex は先頭が #!/usr/bin/env node なので、Node を入れていない Mac でも動くよう、
  // 同梱の node の場所を PATH の先頭に置く(この窓で起こす子プロセスだけに効く)
  if (mac) process.env.PATH = withNodeOnPath(process.env.PATH, process.execPath);
  const installer = dependencies.installer || require('../lib/launch/install');
  if (uninstalling) {
    // アンインストールで止まったときは、起動の失敗と同じ見出しにしない(インストールと同じく、元の例外は包む)
    try { return await uninstall(programRoot, installer, { ...dependencies, mac, edition, fromAppList }, args[1]); } catch (error) {
      throw Object.assign(new Error(String(error?.publicMessage || error?.message || error)), { cause: error, reportTitle: UNINSTALL_FAILED, reportHint: error?.reportHint });
    }
  }
  // 展開したフォルダーの <アプリの名前>をインストール.cmd(--install)から呼ばれたら、インストール(旧版の置き換え・
  // ショートカット作成)をして、インストール先から起動し直す(lib/launch/install.js)。この窓はそのまま閉じる。
  if (args[0] === '--install') {
    if (!installer.shouldInstall(programRoot)) {
      throw Object.assign(new Error('ZIPを展開したフォルダーから開いてください。'), { reportTitle: INSTALL_FAILED });
    }
    // Mac は動いている前の版のフォルダーでも名前を変えられてしまう(Windows は変えられずに止まる)ので、
    // 起動中なら入れ替える前に止める
    if (mac) {
      const { DEFAULT_PORT } = require('../app/server');
      if (await (dependencies.portOccupied || require('../lib/launch/node-launch').portOccupied)(DEFAULT_PORT)) {
        throw Object.assign(require('../lib/launch/install').inUseError('darwin'), { reportTitle: INSTALL_FAILED });
      }
    }
    // 色は何が起きているかの見出しだけにし、お願いの文は本文の色にする(囲みと同じ考え方)
    ui.line(`  ${appName()}をインストールしています。`, 'primary');
    ui.line('  しばらくお待ちください…');
    let result;
    // インストールで止まったときは、起動の失敗と同じ見出しにしない
    // 元の例外には手を加えず包む(凍結された例外などでも、元の理由と見出しを失わないように)
    try { result = installer.install(programRoot); } catch (error) {
      throw Object.assign(new Error(String(error?.publicMessage || error?.message || error)), { cause: error, reportTitle: INSTALL_FAILED, reportHint: error?.reportHint });
    }
    // Windows の「設定」→「アプリ」に載せる。載せられなくても、スタートメニューから起動・削除できるので続ける
    if (!mac) { try { installer.registerInAppList?.(result.target); } catch { /* 載せずに進める */ } }
    installer.relaunch(result.launcher);
    return { installed: result };
  }
  // Mac のインストール先から動いている間は印を置く。画面を開く前(AI の準備の途中)でも、更新・アンインストールが
  // このフォルダーを入れ替え・削除しないようにする(lib/launch/install.js の runningPids)
  if (mac && installer.isInstalledRoot?.(programRoot)) {
    const unmark = installer.markRunning(programRoot);
    process.once('exit', unmark);
  }
  // Windows のインストール先から動いている間は、「設定」の一覧からのアンインストールに頼まれたら終わる窓口を開く
  // (lib/launch/stop-request.js)。画面を閉じたときと同じ止め方で終わる。サーバーが動き出す前(AI の準備の途中など)に
  // 頼まれたときは、止めるものがないので、窓を閉じたときと同じくその場で終わる
  /** @type {{ stop: () => Promise<void> } | null} */
  let running = null;
  if (!mac && channel === 'zip' && installer.isInstalledRoot?.(programRoot)) {
    try {
      const close = await (dependencies.listenForStop || require('../lib/launch/stop-request').listenForStop)(programRoot, () => {
        if (!running) { (dependencies.exit || process.exit)(0); return; }
        running.stop().catch(() => { /* 終われなければ、頼んだ側が時間切れで知らせる */ });
      });
      if (close) process.once('exit', close);
    } catch { /* 窓口なしで起動を続ける */ }
  }
  // 医局版は ChatGPT のプランの方式を使わないので、標準の版から更新したときに残ったログインを取り消して消す
  // (使わない資格情報を PC に残さない)。起動は待たせない
  if (channel === 'zip' && edition === 'ikyoku') dropUnusedSiwcLogin(installer, dependencies);
  const note = installer.takeInstallNote(programRoot);
  if (note) {
    // 囲みの罫線の幅に収まるよう、読みやすい所で行を分ける(docs/画面/コンソール.md「コンソールの表示」)。
    // 全角のかぎ括弧はコンソールで半分が空白に見えるので使わない。版は「ver 1.0.0（2026-10-23）」の形で出す。
    const release = note.version ? ` ver ${note.version}${note.built ? `（${note.built}）` : ''}` : '';
    // 色は見出し(何が起きたか)だけを見出しの色にし、版は補足の灰色、続きの案内は本文の色にする
    const heading = (text) => ({ text, color: 'primary' });
    ui.notice([
      // インストールの文は版を入れると罫線の幅を越えるので、版は次の行に出す(同じバージョンのときも)
      // 同じバージョンのZIPをもう一度押したときは「アップデート」と言わない
      ...(note.same ? [heading('同じバージョンをインストールし直しました。'), ...(release ? [{ text: release.trim(), color: 'muted' }] : [])]
        : note.newer ? [heading(release ? `${release.trim()}にアップデートしました。` : `${appName()}をアップデートしました。`)]
        // 版番号が読めず比べられなかった入れ替え
        : note.updated ? [heading(release ? `${release.trim()}に入れ替えました。` : `${appName()}を入れ替えました。`)]
        : [heading(`${appName()}をインストールしました。`), ...(release ? [{ text: release.trim(), color: 'muted' }] : [])]),
      // Mac はデスクトップ・スタートメニューの代わりに Spotlight で探す(インストール先の <アプリの名前>.app が見つかる)
      ...(note.mac ? [`次回からは、Spotlightで${appName()}と入力して`, '開いてください。']
        : note.shortcuts ? ['次回からは、デスクトップかスタートメニューの', `${appName()} を開いてください。`]
        : [`次回からは、次の場所の ${appName()} を開いてください。`, require('node:path').dirname(programRoot)]),
      'ダウンロードしたZIPと展開したフォルダーは、', '削除してかまいません。',
      ...(note.mac ? ['使い方とアンインストール用のファイルは、', '次の場所にあります。', require('node:path').dirname(programRoot)]
        : note.shortcuts ? [`使い方は、スタートメニューの ${appName()}`, 'フォルダーにある', `${appName()}の使い方 から開けます。`] : []),
    ].map((item) => (typeof item === 'string' ? { text: item, color: 'ink' } : item)), 'primary');
  }
  // --prepare-ai(開発フォルダーで明示して準備するとき)は明示の準備。通常の起動でも、AI添削の準備がまだなら準備するかを聞く。
  // AI 添削は ChatGPT のプラン(画面からログイン)が既定なので、Codex CLI の方式に戻したとき(SHITEI_USE_CODEX_CLI=1)だけ聞く
  const codexMode = require('../lib/ai/providers/siwc').useCodexCli(dependencies.env || process.env);
  const offered = !requested && codexMode && await (dependencies.aiSetupNeeded || require('../lib/launch/node-ai-setup').aiSetupNeeded)();
  if (requested || offered) {
    if (offered) ui.line('  AI添削で使用するCodexの準備ができていません。', 'primary');
    const readline = require('node:readline/promises');
    const input = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      // 準備中の案内も起動の案内と同じ字下げにそろえる(docs/画面/コンソール.md「コンソールの表示」)。
      await (dependencies.prepareAi || require('../lib/launch/node-ai-setup').prepareAi)({
        root: require('node:path').join(__dirname, '..'),
        ask: text => input.question(`  ${text}`),
        // 複数行の案内は、行ごとに同じ字下げを付ける
        write: text => String(text).split('\n').forEach((part) => ui.line(`  ${part}`)),
      });
      ui.line();
    } catch (error) {
      if (requested) throw error;
      // 聞いて始めた準備の失敗では起動を止めない。理由を出し、記載チェックは使えるようにする。
      // 赤は罫線と見出しだけ(起動の失敗の囲みと同じ)
      ui.notice([{ text: 'AI添削の準備ができませんでした。', color: 'danger' },
        ...[...String(error?.publicMessage || error?.message || error).split('\n'),
          '記載チェックは使用できます。', 'AI添削は、次に起動したときに準備し直せます。'].map((text) => ({ text, color: 'ink' }))], 'danger');
    } finally { input.close(); }
  }
  // 動き始めたサーバーを知らせてもらい、起動後の思わぬ例外のときに止められるようにする
  return (dependencies.launch || require('../lib/launch/node-launch').launch)({
    onStarted: (started) => { running = started; dependencies.onStarted?.(started); },
  });
}

// 動いているアプリに終わるよう頼んだあと、プロセスが終わるまで待つ長さ。AI 添削の中断と受け付け中の要求の完了を待って
// から終わるので、長めにとる
const STOP_WAIT_MS = 20 * 1000;

// アンインストール.cmd(--uninstall)から呼ばれる。確認してショートカットを消し、0 で終わると
// アンインストール.cmd がインストール先のフォルダーを消す。断ったときは 1 で終わり、何も消さない。
// 「設定」→「アプリ」の一覧から開いたとき(fromAppList)は、「設定」が消す前に確かめを出しており、この窓は前に出られず
// 後ろに隠れることがあるので、聞き直さずに進め、最後のキーも待たない(消せなかった所があるときだけ待つ)。
// 同じ入口を使う「プログラムと機能」・winget も、利用者がアンインストールを選んだ操作なので同じに扱う(lib/launch/app-list.js)。
async function uninstall(programRoot, installer, dependencies, cmdDir) {
  if (!cmdDir) throw new Error('アンインストール用のファイルが古いバージョンです。\n新しいZIPでアップデートしてから、\nもう一度アンインストールしてください。');
  if (!installer.isInstalledRoot(programRoot)) throw new Error(`インストールした${appName()}のフォルダーから開いてください。`);
  // 消す場所(CMDの場所)の確認は、聞く前に済ませる
  installer.assertUninstallDir(programRoot, cmdDir);
  // アンインストールを2つ同時に開いたら、2つ目は聞かずに止める(lib/launch/install.js の lockUninstall)
  const release = await installer.lockUninstall();
  // 確認を最後まで済ませたときだけ 0 で終わる。答えずに入力を閉じる(Ctrl+D など)と、質問が終わらないまま
  // Node が終わることがあり、そのとき 0 だとフォルダーが消える。
  process.exitCode = 1;
  let input;
  try {
    const { DEFAULT_PORT } = require('../app/server');
    // Mac は画面を開く前(AI の準備の途中)のこのアプリも、動いている間の印で見分ける
    const portOccupied = dependencies.portOccupied || require('../lib/launch/node-launch').portOccupied;
    // 「設定」の一覧から開いたときは窓が後ろに隠れていて、止まっても気づかれないので、動いているアプリに終わるよう頼み、
    // 終わるのを待ってから進める(lib/launch/stop-request.js。画面で作業中の内容は失われる)。待ち受けを開く前のアプリも
    // 窓口は開いているので、待ち受けが空いていても頼む。終わらなければ、動いているものとして止める
    let stillRunning = false;
    if (dependencies.fromAppList && !dependencies.mac) {
      const stopRequest = dependencies.stopRequest || require('../lib/launch/stop-request');
      const pids = await stopRequest.requestStop(programRoot);
      if (pids.length) {
        ui.line(`  動いている${appName()}を終了しています…`, 'muted');
        stillRunning = !await stopRequest.waitForStopped(programRoot, pids, { waitMs: dependencies.stopWaitMs ?? STOP_WAIT_MS });
      }
    }
    if (stillRunning || await portOccupied(DEFAULT_PORT)
      || (dependencies.mac && installer.runningPids?.(programRoot).length)) {
      // 画面を閉じればアプリも終わるので、閉じるものは画面だけを示す(見出しにアプリ名があるので文では繰り返さない)
      throw Object.assign(new Error(`${appName()}が動いています。\n開いている画面を閉じてから、\nもう一度アンインストールしてください。`),
        { reportHint: installer.restartHint?.(dependencies.mac ? 'darwin' : 'win32') });
    }
    const readline = require('node:readline/promises');
    input = dependencies.input || readline.createInterface({ input: process.stdin, output: process.stdout });
    // 使うのをやめるときにデータを残さないよう、追加ルール・設定とログイン情報も消す(lib/launch/install.js の removeUserData)。
    // 戻せないので、聞く前に伝える
    ui.line(`  ${appName()}をアンインストールします。`);
    // 医局版の ChatGPT のログインは Codex が持ち(~/.codex)、アプリの外なので消さない。消えると読める文にしない
    const ikyoku = dependencies.edition === 'ikyoku';
    ui.line(ikyoku ? '  追加ルールとAI添削の設定も削除します。' : '  追加ルールとAI添削の設定、ログイン情報も削除します。');
    if (ikyoku) ui.line('  ChatGPTのログイン情報は削除しません。', 'muted');
    if (!dependencies.fromAppList && !/^y$/i.test((await input.question('  アンインストールしますか？ [y/N] ')).trim())) {
      ui.line('  アンインストールを中止しました。');
      // Mac のターミナルは処理が終わっても窓を閉じないので、キーを待たず、閉じてよいことだけを出す
      if (dependencies.mac) ui.line('  このウィンドウは閉じてかまいません。', 'muted');
      else await input.question('  Enterキーを押すと閉じます。');
      process.exitCode = 1;
      return { uninstalled: false };
    }
    const removed = installer.uninstall(programRoot, { cmdDir });
    // 「設定」→「アプリ」の一覧からも外す(一覧から始めたときも、ここを通る)。外せなくても削除は続ける
    if (!dependencies.mac) { try { installer.unregisterFromAppList?.(); } catch { /* 残っても、押すと Windows が外すか聞く */ } }
    // どの行も罫線の幅に収める
    if (removed.length) ui.line('  デスクトップとスタートメニューから削除しました。');
    // ログイン情報を消す前に、OpenAI 側の更新トークンも取り消す(通信できなくても消す)
    // ここから先で止まると、ショートカットだけが消えて本体が残るので、どれが失敗してもアンインストールは続ける
    // 取り消しの通信は最大1分かかることがあるので、取り消すものがあるときは待っていることを出す
    /** @type {{ savedLogin: () => boolean, logout: () => Promise<unknown> } | null} */
    let siwc = null;
    // ログアウトもホームのフォルダーのファイルを消し・書くので、リンクなどで消すのを止める場所では行わない
    let homeOk = false;
    try { homeOk = installer.appHomeRemovable(); } catch { /* 確かめられなければ行わない */ }
    try { if (homeOk) siwc = dependencies.siwc || require('../lib/ai/providers/siwc'); } catch { /* 取り消せなくても、下でファイルを消す */ }
    try { if (siwc?.savedLogin()) ui.line('  ChatGPTからログアウトしています…', 'muted'); } catch { /* 出さずに進める */ }
    try { await siwc?.logout(); } catch { /* 取り消せなくても、下でファイルを消す */ }
    let data;
    try { data = installer.removeUserData(); } catch { data = null; }
    const what = ikyoku ? '追加ルールとAI添削の設定' : '追加ルールとAI添削の設定、ログイン情報';
    if (!data) (ikyoku ? [`${what}を削除できませんでした。`] : [`${what}を`, '削除できませんでした。']).forEach((text) => ui.line(`  ${text}`, 'warning'));
    // 一部でも残ったときは、消えたと読めないよう、下で残った場所だけを伝える
    else if (data.removed && !data.failed.length) ui.line(`  ${what}を削除しました。`);
    if (data?.failed.length) {
      ui.line('  次の場所を削除できませんでした。', 'warning');
      ui.line('  アンインストールが終わってから、手で削除してください。', 'warning');
      for (const dir of data.failed) ui.line(`  ${dir}`, 'muted');
    }
    // Mac のターミナルは処理が終わっても窓を閉じないので「閉じます」と言わない
    if (!dependencies.fromAppList || !data || data.failed.length) await input.question(dependencies.mac ? '  returnキーを押すと、アプリのファイルを削除します。' : '  Enterキーを押すと、アプリのファイルを削除して閉じます。');
    process.exitCode = 0;
    return { uninstalled: true, removed };
  } finally {
    input?.close();
    release();
  }
}

// 使わなくなった ChatGPT のプランのログインを、アンインストールと同じ手順(更新トークンを取り消してから消す)で片付ける。
// 起動は待たせずに裏で行い、取り消しの通信の期限を短くして、閉じたあとのプロセスの終わりを長く引き止めない
// (取り消せなくても控えは消す。終わる前に閉じられたら次の起動でやり直す)。更新トークンを読めない壊れた控えも消す。
// ホームのフォルダーがリンクなどで消すのを止める場所なら行わない。どこで失敗しても起動は続ける
const UNUSED_LOGIN_REVOKE_TIMEOUT_MS = 10 * 1000;
function dropUnusedSiwcLogin(installer, dependencies) {
  try {
    if (!installer.appHomeRemovable()) return null;
    const siwc = dependencies.siwc || require('../lib/ai/providers/siwc');
    if (!siwc.savedCredentialsFile()) return null;
    return Promise.resolve(siwc.logout({ revokeTimeoutMs: UNUSED_LOGIN_REVOKE_TIMEOUT_MS })).catch(() => null);
  } catch {
    return null;
  }
}

// 同梱の node のフォルダーを PATH の先頭に置く(すでに先頭にあれば足さない)
function withNodeOnPath(pathText, execPath) {
  const dir = require('node:path').dirname(execPath);
  const parts = String(pathText || '').split(':').filter(Boolean);
  return parts[0] === dir ? parts.join(':') : [dir, ...parts].join(':');
}

// 起動できなかった理由を出す。窓を閉じずに読めるよう、CMD(SHITEI_LAUNCHED_BY=cmd)から呼ばれたときは
// CMD が終了コード9を見て止まり、ショートカットから node.exe を直接開いたときは、ここでキーを待つ。
// Mac のターミナルは処理が終わっても窓を閉じないので、キーを待たず、閉じてよいことだけを出す。
const REPORTED_EXIT_CODE = 9;
const INSTALL_FAILED = `${appName()}のインストールを完了できませんでした。`;
const UNINSTALL_FAILED = `${appName()}のアンインストールを完了できませんでした。`;
// 赤は罫線と見出しだけにし、どうすればよいかの文は本文の色で読みやすくする。補足(reportHint)は灰色の1行。
function reportError(error, platform = process.platform) {
  ui.notice([
    { text: error?.reportTitle || `${appName()}を起動できませんでした。`, color: 'danger' },
    ...String(error?.publicMessage || error?.message || error).split('\n').map((text) => ({ text, color: 'ink' })),
    ...(error?.reportHint ? [{ text: error.reportHint, color: 'muted' }] : []),
  ], 'danger');
  ui.line(platform === 'darwin' ? '  このウィンドウは閉じてかまいません。' : '  何かキーを押すと閉じます。', 'muted');
  process.exitCode = REPORTED_EXIT_CODE;
}

// CMD から呼ばれたとき(と入力がキーボードでないとき)は待たない。exit が真なら、待たない場合はすぐ終わる。
function closeAfterKey({ exit = false, input = process.stdin, env = process.env, exitProcess = process.exit } = {}) {
  if (env.SHITEI_LAUNCHED_BY === 'cmd' || !input.isTTY) {
    if (exit) exitProcess(REPORTED_EXIT_CODE);
    return;
  }
  try { input.setRawMode(true); } catch { /* 行の入力のままでも Enter で閉じられる */ }
  input.resume();
  input.once('data', () => exitProcess(REPORTED_EXIT_CODE));
}

// 起動できなかったとき・起動後に思わぬ例外が起きたときの後始末。理由を出し、サーバーが動いていれば
// 受付と実行中の処理(AI添削など)を止めてから、キーを待つ(待つ間に動き続けないように)。
// 例外が続けて起きても、表示と後始末は1回だけにする。止める処理が終わらなくても、3秒で先へ進む。
const STOP_TIMEOUT_MS = 3000;
function createFailureHandler({ report = reportError, close = closeAfterKey, timeoutMs = STOP_TIMEOUT_MS } = {}) {
  /** @type {any} */
  let started = null;
  let failing = false;
  return {
    onStarted(running) { started = running; },
    async fail(error, { exit = false } = {}) {
      if (failing) return;
      failing = true;
      report(error);
      if (started?.stop) {
        let timer;
        await Promise.race([
          Promise.resolve().then(() => started.stop()).catch(() => {}),
          new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
        ]);
        clearTimeout(timer);
      }
      close({ exit: exit || Boolean(started) });
    },
  };
}

// 起動の本体。node で直接このファイルを開いたとき(ショートカット・CMD・.command)に動く。
let running = false;
function run() {
  if (running) return;
  running = true;
  // ショートカットから開いたときも、コンソールの窓の題名をアプリの名前にする(docs/画面/構成と部品.md「ロゴ」)
  process.title = appName();
  const failure = createFailureHandler();
  // 起動後に思わぬ例外で止まった場合も、理由を出してから終わる。
  process.on('uncaughtException', (error) => { failure.fail(error, { exit: true }); });
  if (loadError) failure.fail(loadError);
  else main(undefined, { onStarted: failure.onStarted }).catch((error) => failure.fail(error));
}

// Microsoft Store 版の入口(パッケージの定義が node.exe に -e で渡す1行。lib/distribution/store.js の STORE_ENTRY_SCRIPT)が呼ぶ。
// Store 版のアプリは今いるフォルダーが本体フォルダーになるとは限らないので、ファイルの場所で開けない。
// このプロセスはコンソールの案内だけを受け持ち、アプリは窓のないプロセスで動かす(lib/launch/background.js)。
// 画面がつながったら終わり、コンソールの窓も閉じる。窓のないプロセスを起こせなければ、このプロセスで動かす。
function runStore(dependencies = {}) {
  // 表示の部品が読めないほど壊れているときは、分けずに、いつもの起動の失敗として知らせる
  if (loadError) { run(); return; }
  process.title = appName();
  ui.init();
  ui.header();
  const fail = (error) => {
    (dependencies.reportError || reportError)(error);
    (dependencies.closeAfterKey || closeAfterKey)();
  };
  // このプロセスで起きた思わぬ例外でも、理由を出す前に窓が閉じないように
  process.on('uncaughtException', fail);
  const runHere = () => {
    process.removeListener('uncaughtException', fail);
    (dependencies.run || run)();
  };
  let runFront;
  // 部品が読めないほど壊れているときも、分けずに動かしてみる(ほかも壊れていれば、起動の失敗として理由が出る)
  try { runFront = dependencies.runFront || require('../lib/launch/background').runFront; } catch { runHere(); return; }
  runFront({
    script: __filename,
    writeLine: (text, color) => ui.line(text, color),
    openBrowser: (url) => require('../lib/launch/node-launch').openBrowser(url),
    onConnected: () => (dependencies.exit || process.exit)(0),
    onFailed: (failure) => {
      // 理由を言わずに終わったときは、開き直す案内だけを出す
      const { relaunchFrom } = require('../lib/shared/app-name');
      const message = failure?.message || `${relaunchFrom({ appName: appName(), mac: false, channel: 'store' })}\nもう一度開いてください。`;
      fail({ message, reportTitle: failure?.title, reportHint: failure?.hint });
    },
    onSpawnError: runHere,
  });
}

// 窓のないプロセスの側。案内・画面を開くこと・失敗の知らせを、コンソールのあるプロセス(runStore)に頼む。
function runBackground(dependencies = {}) {
  const exit = dependencies.exit || process.exit;
  const link = dependencies.link || process;
  // 知らせる相手がいないのに動くと、失敗しても誰にも見えないので、runStore から起こされたときだけ動く
  if (!link.connected) { exit(REPORTED_EXIT_CODE); return; }
  process.title = appName();
  /** @type {{ stop: () => Promise<void> } | null} */
  let started = null;
  // サーバーを止めたあと、窓の絵の係(lib/launch/window-icon.js)が Edge の絵に戻し終えるのを待って終わる
  // (すぐに終わると係も強制で終わり、消えた絵が窓に残る)。ほかに残るものがあっても、見えないまま動き続けないよう時間で終わる
  const finish = (code) => {
    if (!started) { exit(code); return; }
    process.exitCode = code;
    setTimeout(() => exit(code), STOP_TIMEOUT_MS).unref();
  };
  const front = require('../lib/launch/background').connectToFront({
    link,
    onLost: () => {
      if (!started) { finish(0); return; }
      // 止める処理が終わらなくても先へ進む
      const timer = setTimeout(() => finish(0), STOP_TIMEOUT_MS);
      started.stop().catch(() => {}).then(() => { clearTimeout(timer); finish(0); });
    },
  });
  let reported = Promise.resolve();
  const failure = createFailureHandler({
    report: (error) => { reported = front.fail(error); },
    close: () => { reported.then(() => finish(REPORTED_EXIT_CODE)); },
  });
  process.on('uncaughtException', (error) => { failure.fail(error, { exit: true }); });
  if (loadError) { failure.fail(loadError); return; }
  const launch = dependencies.launch || ((options) => require('../lib/launch/node-launch').launch(options));
  main([], {
    ...dependencies.main,
    launch: (options) => launch({ ...options, ...front.launchOptions }),
    onStarted: (running) => { started = running; failure.onStarted(running); },
  }).catch((error) => failure.fail(error));
}

// 引数の名前は lib/launch/background.js の BACKGROUND_ARG と同じ
if (require.main === module) {
  if (process.argv[2] === '--background') runBackground();
  else run();
}
module.exports = { closeAfterKey, createFailureHandler, main, reportError, run, runBackground, runStore, withNodeOnPath };
