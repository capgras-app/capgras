'use strict';

// Windows のショートカット(.lnk)を書く。PowerShell や WScript を通さず、公開仕様 [MS-SHLLINK] の
// 最小限の形(LinkInfo でリンク先を示し、名前・作業フォルダー・引数・アイコンを文字列で持つ)を組み立てる。
// 自分のPCの中で作るので、ネットから来た印は付かない(docs/DISTRIBUTION.md)。
const fs = require('node:fs');
const path = require('node:path');

const LINK_CLSID = Buffer.from('0114020000000000c000000000000046', 'hex');
const HAS_LINK_TARGET_ID_LIST = 0x01;
const HAS_LINK_INFO = 0x02;
const HAS_NAME = 0x04;
const HAS_RELATIVE_PATH = 0x08;
const HAS_WORKING_DIR = 0x10;
const HAS_ARGUMENTS = 0x20;
const HAS_ICON_LOCATION = 0x40;
const IS_UNICODE = 0x80;
const FILE_ATTRIBUTE_ARCHIVE = 0x20;
const SW_SHOWNORMAL = 1;
// 最小化して開き、前面にしない(コンソールの窓の代わりに、画面の窓が前に出るように)
const SW_SHOWMINNOACTIVE = 7;
const SHOW_COMMANDS = { normal: SW_SHOWNORMAL, minimized: SW_SHOWMINNOACTIVE };
const DRIVE_FIXED = 3;

function u32(value) { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value >>> 0); return buffer; }
function u16(value) { const buffer = Buffer.alloc(2); buffer.writeUInt16LE(value); return buffer; }
function utf16z(text) { return Buffer.from(`${text}\0`, 'utf16le'); }
// ANSI の欄は古い読み手向け。日本語は Unicode の欄で伝わるので、ASCII 以外は ? にする。
function ansiz(text) { return Buffer.from(`${String(text).replace(/[^\x20-\x7e]/g, '?')}\0`, 'latin1'); }
function stringData(text) { return Buffer.concat([u16(text.length), Buffer.from(text, 'utf16le')]); }

function linkInfo(target) {
  const headerSize = 0x24;
  const volumeId = Buffer.concat([u32(0x11), u32(DRIVE_FIXED), u32(0), u32(0x10), Buffer.from([0])]);
  const localBase = ansiz(target);
  const suffix = Buffer.from([0]);
  const localBaseUnicode = utf16z(target);
  const suffixUnicode = utf16z('');
  const volumeOffset = headerSize;
  const localBaseOffset = volumeOffset + volumeId.length;
  const suffixOffset = localBaseOffset + localBase.length;
  const localBaseUnicodeOffset = suffixOffset + suffix.length;
  const suffixUnicodeOffset = localBaseUnicodeOffset + localBaseUnicode.length;
  const size = suffixUnicodeOffset + suffixUnicode.length;
  return Buffer.concat([
    u32(size), u32(headerSize), u32(1), u32(volumeOffset), u32(localBaseOffset), u32(0), u32(suffixOffset),
    u32(localBaseUnicodeOffset), u32(suffixUnicodeOffset),
    volumeId, localBase, suffix, localBaseUnicode, suffixUnicode,
  ]);
}

// リンク先を示す IDList(PC → ドライブ → フォルダー… → ファイル)。エクスプローラーはこれがないと開かない。
// 各階層は「ファイルの項目」に、長い名前(Unicode)を持つ拡張ブロック(0xBEEF0004、第3版)を付ける。
const MY_COMPUTER = Buffer.from('e04fd020ea3a6910a2d808002b30309d', 'hex');
function withSize(body) { return Buffer.concat([u16(body.length + 2), body]); }
function fileItem(name, isFile) {
  let shortName = ansiz(name);
  if (shortName.length % 2) shortName = Buffer.concat([shortName, Buffer.from([0])]);
  const head = Buffer.concat([Buffer.from([isFile ? 0x32 : 0x31, 0]), u32(0), u32(0), u16(isFile ? 0x20 : 0x10), shortName]);
  const extensionOffset = 2 + head.length;
  const extension = withSize(Buffer.concat([u16(3), u32(0xbeef0004), u32(0), u32(0), u16(0x14), u16(0), utf16z(name), u16(extensionOffset)]));
  return withSize(Buffer.concat([head, extension]));
}
function idList(target) {
  const [drive, ...parts] = target.split('\\').filter(Boolean);
  const driveItem = Buffer.alloc(22);
  driveItem.write(`${drive.toUpperCase()}\\`, 'latin1');
  const items = [
    withSize(Buffer.concat([Buffer.from([0x1f, 0x50]), MY_COMPUTER])),
    withSize(Buffer.concat([Buffer.from([0x2f]), driveItem])),
    ...parts.map((part, index) => fileItem(part, index === parts.length - 1)),
  ];
  const body = Buffer.concat([...items, u16(0)]);
  return Buffer.concat([u16(body.length), body]);
}

// 念のため LinkInfo とショートカットの置き場所からの相対パスも持たせる(Windows 標準のショートカットと同じ)。
function buildShortcut({ file, target, workingDir = path.win32.dirname(target), iconPath = target, name = '', args = '', show = 'normal' }) {
  if (!Object.hasOwn(SHOW_COMMANDS, show)) throw new Error('ショートカットのウィンドウの開き方の指定が正しくありません。');
  if (!/^[A-Za-z]:\\/.test(target) || !/^[A-Za-z]:\\/.test(file)) throw new Error('ショートカットの場所かリンク先が正しくありません。');
  // 相対パスは同じドライブのときだけ持たせる(IDList があれば開ける)
  let relative = target.slice(0, 2).toLowerCase() === file.slice(0, 2).toLowerCase()
    ? path.win32.relative(path.win32.dirname(file), target) : null;
  if (relative && !relative.startsWith('..')) relative = `.\\${relative}`;
  const header = Buffer.concat([
    u32(0x4c), LINK_CLSID,
    u32(HAS_LINK_TARGET_ID_LIST | HAS_LINK_INFO | HAS_NAME | (relative ? HAS_RELATIVE_PATH : 0)
      | HAS_WORKING_DIR | (args ? HAS_ARGUMENTS : 0) | HAS_ICON_LOCATION | IS_UNICODE),
    u32(FILE_ATTRIBUTE_ARCHIVE), Buffer.alloc(24), u32(0), u32(0), u32(SHOW_COMMANDS[show]), u16(0), Buffer.alloc(10),
  ]);
  return Buffer.concat([
    header, idList(target), linkInfo(target),
    stringData(name), ...(relative ? [stringData(relative)] : []), stringData(workingDir), ...(args ? [stringData(args)] : []), stringData(iconPath),
    u32(0), // ExtraData の終わり
  ]);
}

// 途中で失敗しても壊れたショートカットを残さないよう、一時ファイルに書いてから置き換える。
function writeShortcut(file, options) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, buildShortcut({ ...options, file }), { flag: 'w' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

module.exports = { buildShortcut, writeShortcut };
