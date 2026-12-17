'use strict';

// Windows で、Edge の専用の窓(--app)のタスクバーの絵を鮮明にする。
// Edge は専用の窓の絵にページのファビコンを 16px 相当で取り込み、タスクバーの大きさへ引き延ばすため粗く見える。
// ファビコンを大きくしても使われないので、窓が開いたあと、ショートカットと同じ ICO の絵を窓に設定し直す。
// Node だけでは窓の絵を変えられないので、OS の Windows PowerShell に、固定の台本を標準入力で渡して任せる。
// 絵の場所と見張る相手(この Node)は環境変数で渡し、台本の文に差し込まない。
// 動かせない・失敗したときは粗い絵のままで、画面の起動には響かせない。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { APP_NAME } = require('../shared/app-name');
const { iconFilesFor } = require('../shared/brand');

const ICON = path.join(__dirname, '..', '..', ...iconFilesFor().tile.split('/'));

// powershell.exe は標準入力を画面の文字コードで読むので、台本は英数字だけで書く(題名の全角の縦線は C# の \uFF5C で書く)。
// -Command - は1行ずつ読み、複数行の文(here-string)は後ろに空の行が来るまで実行しない(来ないと残りの行も
// 読み流される)。そのため here-string の直後にだけ空の行を置き、ほかには置かない。
// 見張る相手(この Node)は、型の組み立て(数秒かかりうる)より前につかむ。つかんだ Process で終わりを見るので、
// 同じ番号が別のプロセスに回っても取り違えない。相手がもういなければ、何もせずに終わる。
// 標準入力を開けたままなので、見張りを終えたら(-Command - が次の行を待ち続けないよう)同じ行の exit で終わる。
// 絵を付けるのは、題名がアプリの名前か「…｜アプリの名前」で、Edge(msedge)の持つ見えている窓だけ(IsTarget)。
// 普段の Edge の窓は題名の後ろにブラウザーの名前が付くので当たらない。Edge はページを読み込み直すと絵を戻すので、
// 0.5 秒ごとに見て、違っていれば付け直す。止まった窓で待ち続けないよう、窓への送信は時間を区切る。
// 時間切れで絵を読めなかった窓は、控えを空で上書きしないよう、その回は何もしない。
// 付けた絵はこの PowerShell が持ち、終わると消える。起動の窓だけを閉じて画面が残ったときなどに、消えた絵を窓に
// 残さないよう、終わる前に Edge の絵へ戻す(付ける前に、窓ごとに Edge の絵を控えておく。Edge が付け直したら
// 控えも新しいものにする。今も自分の絵が付いている窓だけを戻し、Edge が付け直した絵には触らない)。Node は自分が終わるとき子を強制で
// 終わらせる(detached にすると PowerShell が台本を動かせない)ので、Node が終わる前に標準入力を閉じて知らせる。
// 台本は標準入力の終わりに気づくと絵を外して終わる。見張る相手が先に終わったときも同じにする。
const WINDOW_ICON_SCRIPT_TEMPLATE = String.raw`$ErrorActionPreference = 'Stop'
try { $parent = [System.Diagnostics.Process]::GetProcessById([int]$env:SHITEI_WINDOW_ICON_PARENT) } catch { exit }
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class ShiteiWindowIcon {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, int m, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr LoadImage(IntPtr hi, string name, uint type, int cx, int cy, uint load);
  const int WM_GETICON = 0x7F, WM_SETICON = 0x80;
  const uint SMTO_ABORTIFHUNG = 2, IMAGE_ICON = 1, LR_LOADFROMFILE = 0x10;
  static readonly Dictionary<int, IntPtr> icons = new Dictionary<int, IntPtr>();
  static readonly Dictionary<IntPtr, IntPtr[]> original = new Dictionary<IntPtr, IntPtr[]>();
  static volatile bool closed;
  public static bool IsTarget(bool visible, string className, string title, string processName) {
    if (!visible || className != "Chrome_WidgetWin_1" || title == null) return false;
    if (title != "__APP_NAME__" && !title.EndsWith("\uFF5C__APP_NAME__", StringComparison.Ordinal)) return false;
    return string.Equals(processName, "msedge", StringComparison.OrdinalIgnoreCase);
  }
  static IntPtr Icon(string file, int size) {
    IntPtr h;
    if (!icons.TryGetValue(size, out h)) { h = LoadImage(IntPtr.Zero, file, IMAGE_ICON, size, size, LR_LOADFROMFILE); icons[size] = h; }
    return h;
  }
  static string ProcessNameOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    try { using (Process p = Process.GetProcessById((int)pid)) return p.ProcessName; }
    catch { return null; }
  }
  static IntPtr Send(IntPtr h, int m, IntPtr w, IntPtr l) {
    IntPtr result;
    SendMessageTimeout(h, m, w, l, SMTO_ABORTIFHUNG, 1000, out result);
    return result;
  }
  static bool TryIconOf(IntPtr h, int kind, out IntPtr icon) {
    return SendMessageTimeout(h, WM_GETICON, (IntPtr)kind, IntPtr.Zero, SMTO_ABORTIFHUNG, 1000, out icon) != IntPtr.Zero;
  }
  public static IntPtr IconOf(IntPtr h, int kind) { IntPtr icon; TryIconOf(h, kind, out icon); return icon; }
  static bool IsMine(IntPtr icon) { return icon != IntPtr.Zero && icons.ContainsValue(icon); }
  public static bool SetIcon(IntPtr h, string file) {
    uint dpi = GetDpiForWindow(h);
    if (dpi == 0) dpi = 96;
    IntPtr big = Icon(file, (int)Math.Round(32 * dpi / 96.0));
    IntPtr small = Icon(file, (int)Math.Round(16 * dpi / 96.0));
    if (big == IntPtr.Zero || small == IntPtr.Zero) return false;
    IntPtr currentBig, currentSmall;
    if (!TryIconOf(h, 1, out currentBig) || currentBig == big) return false;
    if (!TryIconOf(h, 0, out currentSmall)) return false;
    IntPtr[] before;
    if (!original.TryGetValue(h, out before)) { before = new IntPtr[2]; original[h] = before; }
    if (!IsMine(currentBig)) before[0] = currentBig;
    if (!IsMine(currentSmall)) before[1] = currentSmall;
    Send(h, WM_SETICON, (IntPtr)1, big);
    Send(h, WM_SETICON, (IntPtr)0, small);
    return true;
  }
  static void Apply(IntPtr h, string file) {
    StringBuilder c = new StringBuilder(64);
    GetClassName(h, c, 64);
    StringBuilder t = new StringBuilder(256);
    GetWindowText(h, t, 256);
    if (!IsTarget(IsWindowVisible(h), c.ToString(), t.ToString(), c.ToString() == "Chrome_WidgetWin_1" ? ProcessNameOf(h) : null)) return;
    SetIcon(h, file);
  }
  public static void Release() {
    foreach (KeyValuePair<IntPtr, IntPtr[]> item in original) {
      if (!IsWindow(item.Key)) continue;
      IntPtr current;
      if (TryIconOf(item.Key, 1, out current) && IsMine(current)) Send(item.Key, WM_SETICON, (IntPtr)1, item.Value[0]);
      if (TryIconOf(item.Key, 0, out current) && IsMine(current)) Send(item.Key, WM_SETICON, (IntPtr)0, item.Value[1]);
    }
  }
  public static void Run(string file, Process parent) {
    Thread reader = new Thread(delegate () { try { while (Console.In.Read() != -1) { } } catch { } closed = true; });
    reader.IsBackground = true;
    reader.Start();
    while (!closed && !parent.HasExited) {
      try { EnumWindows(delegate (IntPtr h, IntPtr l) { Apply(h, file); return true; }, IntPtr.Zero); } catch { }
      Thread.Sleep(500);
    }
    Release();
  }
}
'@

[ShiteiWindowIcon]::Run($env:SHITEI_WINDOW_ICON, $parent); exit
`;

// 台本の題名の所にアプリの名前を入れる。名前は英字だけと決めてあり(lib/shared/app-name.js)、それ以外なら台本を作らない
// (台本は英数字だけで書き、文字列を閉じる記号などを差し込ませないため)
if (!/^[A-Za-z]+$/.test(APP_NAME)) throw new Error('アプリの名前は英字だけにしてください。');
const WINDOW_ICON_SCRIPT = WINDOW_ICON_SCRIPT_TEMPLATE.replaceAll('__APP_NAME__', APP_NAME);

// 終わらせ方を返す(動かさないときは null)。画面の起動を待たせないよう、終わるのを待たない。
// 標準入力は台本を書いたあとも開けておき、stop で閉じる(台本はそれを合図に絵を外して終わる)。
// stop は絵の係が終わるまで(長くても STOP_WAIT_MS)Node を残す
const STOP_WAIT_MS = 3000;
function startWindowIcon(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return null;
  const env = options.env || process.env;
  const systemRoot = env.SystemRoot;
  // %SystemRoot% がドライブ名から始まるときだけ使う(今いるドライブで別の物を指す形を避ける)
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\/.test(systemRoot)) return null;
  const icon = options.icon || ICON;
  if (!(options.exists || fs.existsSync)(icon)) return null;
  const executable = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const child = (options.spawn || spawn)(executable, ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...env, SHITEI_WINDOW_ICON: icon, SHITEI_WINDOW_ICON_PARENT: String(options.parentPid ?? process.pid) },
    });
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.on('error', () => { exited = true; });
    child.stdin?.on('error', () => {});
    child.stdin?.write(WINDOW_ICON_SCRIPT);
    // 開けておく標準入力と子は、Node が終わるのを引き止めない
    child.stdin?.unref?.();
    child.unref?.();
    let stopped = false;
    return {
      child,
      stop() {
        if (stopped) return;
        stopped = true;
        try { child.stdin?.end(); } catch { /* もう閉じている */ }
        if (exited) return;
        child.ref?.();
        const timer = setTimeout(() => child.unref?.(), options.stopWaitMs ?? STOP_WAIT_MS);
        child.once('exit', () => { clearTimeout(timer); child.unref?.(); });
      },
    };
  } catch {
    return null;
  }
}

module.exports = { startWindowIcon, WINDOW_ICON_SCRIPT };
