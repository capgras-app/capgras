'use strict';

const fs = require('node:fs/promises');
const zlib = require('node:zlib');
const { inflateRaw } = require('./inflate');

const DEFAULT_LIMITS = Object.freeze({
  maxArchiveSize: 20 * 1024 * 1024,
  maxEntries: 2_000,
  maxEntrySize: 50 * 1024 * 1024,
  maxUncompressedSize: 200 * 1024 * 1024,
});

let JSZip;
try {
  // Production path. The fallback exists so source-only/offline development can
  // still run the parser tests before `npm install` is available.
  JSZip = require('jszip');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

// 配布ページの記載チェック(web/check。ブラウザーの Buffer の代わり)でも動くよう、数の並びで持って1バイトずつ比べる
const OLE_SIGNATURE = Object.freeze([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PROTECTED_OR_DOC_MESSAGE = 'パスワード付きのファイルと古い形式のWordファイル（.doc）は読み込めません。Wordでパスワードを外すか、.docx の形式で保存し直して、もう一度選択してください。';

async function readPackage(input, limits = {}) {
  const buffer = Buffer.isBuffer(input) ? input : await fs.readFile(input);
  const policy = { ...DEFAULT_LIMITS, ...limits };
  if (buffer.length > policy.maxArchiveSize) throw new Error('DOCX_FILE_TOO_LARGE');
  // パスワード付きの .docx と古い .doc は、ZIP ではなく複合ファイル(OLE)の形で始まる。Word では開けるので、
  // 「Wordで開けるか確かめて」の文では迷わせる。何が読めないかと、直し方を返す
  if (buffer.length >= OLE_SIGNATURE.length && OLE_SIGNATURE.every((byte, index) => buffer[index] === byte)) {
    throw Object.assign(new Error('DOCX_PROTECTED_OR_DOC'), { publicMessage: PROTECTED_OR_DOC_MESSAGE });
  }
  preflightCentralDirectory(buffer, policy);
  // JSZip の async() は上限確認より先にエントリ全体をメモリへ展開する。
  // 読み込みは maxOutputLength を指定できる標準 zlib 経路へ統一する。
  return await readNative(buffer, policy);
}

// JSZip の async() はエントリ全体をメモリへ展開するため、展開前に中央ディレクトリの
// 非圧縮サイズを検査する。これによりサイズ判定より先にZIP爆弾を展開しない。
function preflightCentralDirectory(buffer, limits) {
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0 || eocd + 22 > buffer.length) throw new Error('DOCX_INVALID_ZIP');
  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error('DOCX_ZIP64_UNSUPPORTED');
  if (count > limits.maxEntries) throw new Error('DOCX_ZIP_TOO_MANY_ENTRIES');
  if (centralOffset + centralSize > eocd || centralOffset > buffer.length) throw new Error('DOCX_INVALID_CENTRAL_DIRECTORY');
  let cursor = centralOffset;
  let total = 0;
  const seen = new Set();
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('DOCX_INVALID_CENTRAL_DIRECTORY');
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > buffer.length) throw new Error('DOCX_INVALID_CENTRAL_DIRECTORY');
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8').replaceAll('\\', '/');
    assertSafeEntryName(name);
    // 同じ名前の部品が複数あると、どちらを読むかが ZIP 実装ごとに異なる。Word が表示する内容と
    // このアプリ(=AI)が読む内容を食い違わせる入力になるため拒否する(大文字小文字も区別しない)。
    const nameKey = name.toLowerCase();
    if (seen.has(nameKey)) throw new Error('DOCX_ZIP_DUPLICATE_ENTRY');
    seen.add(nameKey);
    if (!name.endsWith('/')) {
      if (uncompressedSize > limits.maxEntrySize) throw new Error('DOCX_ZIP_ENTRY_TOO_LARGE');
      total += uncompressedSize;
      if (total > limits.maxUncompressedSize) throw new Error('DOCX_ZIP_TOO_LARGE');
    }
    cursor = end;
  }
  if (cursor !== centralOffset + centralSize) throw new Error('DOCX_INVALID_CENTRAL_DIRECTORY');
}

async function writePackage(entries) {
  if (JSZip) {
    const zip = new JSZip();
    for (const [name, value] of entries) zip.file(name, value.data ?? value, {
      binary: true,
      date: value.date || new Date('1980-01-01T00:00:00Z'),
    });
    return zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
      platform: 'DOS',
    });
  }
  return writeNative(entries);
}

async function readNative(buffer, limits) {
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0 || eocd + 22 > buffer.length) throw new Error('DOCX_INVALID_ZIP');
  const count = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count > limits.maxEntries) throw new Error('DOCX_ZIP_TOO_MANY_ENTRIES');
  let cursor = centralOffset;
  let total = 0;
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    const centralStart = cursor;
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('DOCX_INVALID_CENTRAL_DIRECTORY');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8').replaceAll('\\', '/');
    assertSafeEntryName(name);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (uncompressedSize > limits.maxEntrySize) throw new Error('DOCX_ZIP_ENTRY_TOO_LARGE');
    total += uncompressedSize;
    if (total > limits.maxUncompressedSize) throw new Error('DOCX_ZIP_TOO_LARGE');
    // ローカルヘッダの位置は中央ディレクトリ由来の値なので、読む前に範囲を検査する
    // (検査しないと readUInt32LE が RangeError を投げ、DOCX_* の分類が付かない)。
    if (localOffset + 30 > buffer.length) throw new Error('DOCX_INVALID_LOCAL_HEADER');
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('DOCX_INVALID_LOCAL_HEADER');
    const localFlags = buffer.readUInt16LE(localOffset + 6);
    if ((flags | localFlags) & 0x1) throw new Error('DOCX_ZIP_ENCRYPTED');
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    // ローカルヘッダと中央ディレクトリの名前・圧縮方式・CRC・サイズが食い違う部品は拒否する。
    // 先頭から順に読む ZIP 実装と中央ディレクトリを読む実装とで、別の内容を見せる手口になる。
    // データ記述子(フラグ bit 3)を使う部品はローカル側の CRC・サイズが 0 のため比較しない。
    if (localOffset + 30 + localNameLength > buffer.length) throw new Error('DOCX_INVALID_LOCAL_HEADER');
    const localName = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8').replaceAll('\\', '/');
    if (localName !== name || localMethod !== method) throw new Error('DOCX_ZIP_HEADER_MISMATCH');
    if (!(localFlags & 0x8) && (buffer.readUInt32LE(localOffset + 14) !== expectedCrc
      || buffer.readUInt32LE(localOffset + 18) !== compressedSize
      || buffer.readUInt32LE(localOffset + 22) !== uncompressedSize)) throw new Error('DOCX_ZIP_HEADER_MISMATCH');
    const start = localOffset + 30 + localNameLength + localExtraLength;
    if (start + compressedSize > buffer.length) throw new Error('DOCX_INVALID_LOCAL_HEADER');
    const compressed = buffer.subarray(start, start + compressedSize);
    const remainingTotal = limits.maxUncompressedSize - total + uncompressedSize;
    const outputLimit = Math.min(limits.maxEntrySize, remainingTotal);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) {
      try { data = await inflateRaw(compressed, outputLimit); }
      catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(outputLimit === limits.maxEntrySize ? 'DOCX_ZIP_ENTRY_TOO_LARGE' : 'DOCX_ZIP_TOO_LARGE');
        }
        throw error;
      }
    }
    else throw new Error(`DOCX_UNSUPPORTED_COMPRESSION_${method}`);
    if (data.length !== uncompressedSize) throw new Error('DOCX_ZIP_SIZE_MISMATCH');
    if (crc32(data) !== expectedCrc) throw new Error('DOCX_ZIP_CRC_MISMATCH');
    entries.set(name, { data, date: dosDate(buffer.readUInt16LE(centralStart + 12), buffer.readUInt16LE(centralStart + 14)) });
  }
  return entries;
}

function writeNative(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let count = 0;
  for (const [rawName, value] of entries) {
    const name = Buffer.from(rawName.replaceAll('\\', '/'));
    const data = Buffer.from(value.data ?? value);
    const compressed = zlib.deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);
    offset += local.length + compressed.length;
    count += 1;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

// 終端レコード(EOCD)を後ろから探す。ZIPコメント内に偽の署名を置かれても取り違えないよう、
// 「中央ディレクトリがちょうどこの位置で終わり、コメント長を足すとファイル末尾になる」ものだけを
// 認める。整合しない終端しか無いファイルは拒否する(Word・JSZip が書く通常のDOCXは常に整合する)。
function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let cursor = buffer.length - 22; cursor >= minimum; cursor -= 1) {
    if (buffer.readUInt32LE(cursor) !== 0x06054b50) continue;
    const centralEnds = buffer.readUInt32LE(cursor + 16) + buffer.readUInt32LE(cursor + 12) === cursor;
    if (centralEnds && cursor + 22 + buffer.readUInt16LE(cursor + 20) === buffer.length) return cursor;
  }
  return -1;
}

function assertSafeEntryName(name) {
  const normalized = name.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) throw new Error('DOCX_ZIP_UNSAFE_PATH');
}

function dosDate(time, date) {
  if (!date) return new Date('1980-01-01T00:00:00Z');
  return new Date(Date.UTC(
    1980 + ((date >> 9) & 0x7f),
    ((date >> 5) & 0x0f) - 1,
    date & 0x1f,
    (time >> 11) & 0x1f,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  ));
}

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  return crc >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

module.exports = { DEFAULT_LIMITS, readPackage, writePackage };
