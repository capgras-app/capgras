'use strict';
// 全国の病院・診療所の名の一覧(facility-names.txt)と本文を照らし、一覧の名を本文から探す。
// 拾い方の決まり(detectPiiCandidates)では名の形から拾えない名(助詞の形で終わるひらがなの名など)も、
// 正式な名のとおりに書かれていれば見つけるためのもの。一覧の作り方は tools/facility-names/build.js。
const fs = require('fs');
const path = require('path');

const LIST_FILE = path.join(__dirname, 'facility-names.txt');
// 一覧の名と本文の比べ方をそろえる。名の中の空白は書く人で有無が違うので、両方から除いて比べる。
// 改行は除かない(節や段落の境をまたいで当てない)
const SPACE = /[^\S\r\n]/u;
const KEY_LENGTH = 3;

/** @type {Map<string, string[]> | null} */
let index = null;

/** @param {string} [file] */
function loadIndex(file = LIST_FILE) {
  // 一覧が無いと、拾えるはずの名を黙って見逃すので、読めなければ止める
  const text = fs.readFileSync(file, 'utf8');
  /** @type {Map<string, string[]>} */
  const map = new Map();
  for (const line of text.split(/\r?\n/u)) {
    if (!line || line.startsWith('#')) continue;
    const name = normalizeName(line);
    if (name.length < KEY_LENGTH) continue;
    const key = name.slice(0, KEY_LENGTH);
    const list = map.get(key);
    if (list) list.push(name); else map.set(key, [name]);
  }
  // 同じ所から始まる名は長いほうを先に比べる(「〇〇大学医療センター大森病院」を「〇〇大学医療センター」より先に)
  for (const list of map.values()) list.sort((a, b) => b.length - a.length);
  if (!map.size) throw new Error('医療機関名の一覧が空です');
  return map;
}

/** @param {string} name */
function normalizeName(name) {
  return String(name).normalize('NFKC').replace(/[\s\u3000]/gu, '');
}

/**
 * NFKC にした本文から、一覧の名を探す。空白を除いて比べ、見つけた所は本文の元の字のまま返す。
 * 改行はまたがない。重なる所は長いほうを1つだけとる。
 * @param {string} text NFKC にした本文
 * @param {Map<string, string[]>} [names] 一覧(省くと facility-names.txt)
 * @returns {string[]}
 */
function findListedFacilities(text, names) {
  const map = names ?? (index ??= loadIndex());
  /** @type {number[]} */
  const positions = [];
  let compact = '';
  for (let i = 0; i < text.length; i++) {
    if (SPACE.test(text[i])) continue;
    positions.push(i);
    compact += text[i];
  }
  /** @type {{ start: number, end: number }[]} */
  const hits = [];
  for (let i = 0; i + KEY_LENGTH <= compact.length; i++) {
    for (const name of map.get(compact.slice(i, i + KEY_LENGTH)) ?? []) {
      if (compact.startsWith(name, i)) hits.push({ start: i, end: i + name.length });
    }
  }
  // 重なる所は長い名を先にとる。前からとると、前の文の字から始まる別の名(「その後藤田眼科クリニック」の「後藤田眼科」)が
  // 本当の名(「藤田眼科クリニック」)を切ってしまう
  hits.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  /** @type {{ start: number, end: number }[]} */
  const chosen = [];
  for (const hit of hits) {
    if (!chosen.some((other) => hit.start < other.end && other.start < hit.end)) chosen.push(hit);
  }
  return chosen.sort((a, b) => a.start - b.start).map((hit) => text.slice(positions[hit.start], positions[hit.end - 1] + 1));
}

module.exports = { findListedFacilities, loadIndex, normalizeName, LIST_FILE };
