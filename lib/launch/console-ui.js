'use strict';

// 起動用コンソールの見た目。配色は docs/画面/コンソール.md「コンソールの表示」(第9節のダークの色)。
// PowerShell を使わず、ANSI の色指定(24bit)で出す。Windows 10 以降の標準コンソールと macOS 26 以降のターミナルが解釈する。
// 色に対応しない出力先(リダイレクト・テスト)では、色の指定を付けず文字だけを出す。
const { APP_NAME } = require('../shared/app-name');

const COLORS = Object.freeze({
  canvas: [0x0d, 0x14, 0x16],  // 背景
  ink: [0xdc, 0xe4, 0xe6],     // 本文
  muted: [0xb7, 0xca, 0xcf],   // 補足・罫線
  primary: [0x74, 0xd4, 0xec], // 見出し
  danger: [0xff, 0xb4, 0xab],  // エラー(止まるとき)
  warning: [0xf9, 0xba, 0x78], // 注意(動いているが、利用者に手を動かしてほしいとき。画面のダークの琥珀と同じ)
});
const RULE_WIDTH = 54;
const RULE = `  ${'-'.repeat(RULE_WIDTH)}`;
// 囲みの文の幅。文は罫線より1文字深く字下げするので、右端が罫線の右端を越えないようにする。
const NOTICE_WIDTH = RULE_WIDTH - 2;

// 画面での幅。日本語(全角)は半角2文字分。
function charWidth(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
    || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60)
    || (c >= 0xffe0 && c <= 0xffe6) ? 2 : 1;
}
function textWidth(text) {
  let width = 0;
  for (const ch of String(text)) width += charWidth(ch);
  return width;
}

// 囲みの文を罫線の幅に収まるよう折り返す(罫線を延ばすとタイトルの罫線とずれるため)。
// 決まった案内文は呼ぶ側で読みやすい所で区切っておき、長さの決まらないエラーの文だけがここで折り返される。
// できるだけ「、」「。」・空白の後か「「」の前で区切り、なければ助詞の後で区切る(語の途中で切らない)。
function wrapText(text, width = NOTICE_WIDTH) {
  const lines = [];
  let chars = [...String(text)];
  while (textWidth(chars.join('')) > width) {
    let used = 0;
    let cut = 0;
    let soft = 0;
    let particle = 0;
    for (let index = 0; index < chars.length; index += 1) {
      used += charWidth(chars[index]);
      if (used > width) break;
      cut = index + 1;
      if (/[、。,\s]/.test(chars[index]) || chars[index + 1] === '「') soft = index + 1;
      if (/[をのにはでがとへも]/.test(chars[index])) particle = index + 1;
    }
    const at = soft * 2 > cut ? soft : (particle * 2 > cut ? particle : cut);
    lines.push(chars.slice(0, at).join('').trimEnd());
    chars = [...chars.slice(at).join('').trimStart()];
  }
  lines.push(chars.join(''));
  return lines;
}

// Mac のターミナル.app が24bit色に対応したのは macOS 26(Darwin 25)から。それより前の版では
// 24bit の指定を正しく解釈しないので、近い256色で出す。
function supportsTrueColor({ env = process.env, platform = process.platform, release = require('node:os').release() } = {}) {
  if (platform !== 'darwin' || env.TERM_PROGRAM !== 'Apple_Terminal') return true;
  return Number(String(release).split('.')[0]) >= 25;
}

// 24bit の色を xterm の256色(6×6×6 の色と24段の灰色)のうち近いものにする
function nearest256([r, g, b]) {
  const steps = [0, 95, 135, 175, 215, 255];
  const level = (value) => steps.reduce((best, step, index) => (Math.abs(step - value) < Math.abs(steps[best] - value) ? index : best), 0);
  const [cr, cg, cb] = [r, g, b].map(level);
  const cube = [steps[cr], steps[cg], steps[cb]];
  const grayIndex = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const gray = 8 + grayIndex * 10;
  const distance = (color) => (color[0] - r) ** 2 + (color[1] - g) ** 2 + (color[2] - b) ** 2;
  return distance([gray, gray, gray]) < distance(cube) ? 232 + grayIndex : 16 + 36 * cr + 6 * cg + cb;
}

function createConsoleUi(stream = process.stdout, env = process.env, options = {}) {
  const enabled = Boolean(stream.isTTY) && !env.NO_COLOR;
  const trueColor = supportsTrueColor({ env, ...options });
  const code = (layer, rgb) => (trueColor ? `\x1b[${layer};2;${rgb.join(';')}m` : `\x1b[${layer};5;${nearest256(rgb)}m`);
  const fg = (name) => (enabled ? code(38, COLORS[name]) : '');
  // 色を戻すときも既定色(39)ではなく本文の色を指定する。既定色に戻すと背景との組み合わせが崩れるため。
  const line = (text = '', color = 'ink') => {
    stream.write(`${fg(color)}${text}${color === 'ink' ? '' : fg('ink')}\n`);
  };
  return {
    enabled,
    line,
    // 画面全体を背景色で塗り直す。AIの準備のやり取りやエラーを後から消さないよう、起動の冒頭だけで呼ぶ。
    init() {
      if (enabled) stream.write(`${code(48, COLORS.canvas)}${fg('ink')}\x1b[2J\x1b[3J\x1b[H`);
    },
    header() {
      line();
      line(RULE, 'muted');
      line();
      line(`    ◆ ${APP_NAME} ◆`, 'primary');
      line();
      line(RULE, 'muted');
      line();
    },
    // お知らせ・エラーの囲み。罫線はタイトルと同じ長さにそろえ、文は罫線の幅で折り返す。
    // 行は文字列(囲みの色で出す)か { text, color }(その行だけ色を変える)。
    notice(lines, color = 'ink') {
      line();
      line(RULE, color);
      for (const item of lines) {
        const { text, color: lineColor = color } = typeof item === 'string' ? { text: item } : item;
        for (const wrapped of wrapText(text)) line(`   ${wrapped}`, lineColor);
      }
      line(RULE, color);
      line();
    },
  };
}

module.exports = { COLORS, NOTICE_WIDTH, RULE, createConsoleUi, nearest256, supportsTrueColor, textWidth, wrapText };
