'use strict';

// 表紙の欄の番号は⑳まで、枝番は9まで読む。様式の改定で欄が足されても、番号を読めずに黙って外さないため
const MAX_MARKER = 20;
const CIRCLED = Array.from({ length: MAX_MARKER }, (_, index) => String.fromCodePoint(0x2460 + index)); // ①〜⑳
const DINGBAT = [
  ...Array.from({ length: 10 }, (_, index) => String.fromCodePoint(0x2776 + index)), // ❶〜❿
  ...Array.from({ length: 10 }, (_, index) => String.fromCodePoint(0x24EB + index)), // ⓫〜⓴
];
// 行頭の番号(丸数字・黒丸数字・かっこ付きの数字と枝番)と、続く区切り
const LEADING_NUMBER = /^(?:[①-⑳❶-❿⓫-⓴]|[（(]?\s*(?:1[0-9]|20|１[０-９]|２０|[1-9１-９])\s*[）)]?(?=\s|[.．、:：－−―ー–—-]))(?:\s*[－−―ー–—-]\s*[1-9１-９])?[.．、\s]*/u;

function coverMarkerFromText(text) {
  const source = String(text || '').replace(/^[\s\uFEFF\u200B]+/u, '');
  /** @type {number} */
  let number;
  let rest = '';
  const circledIndex = CIRCLED.indexOf(source[0]);
  const dingbatIndex = DINGBAT.indexOf(source[0]);
  if (circledIndex >= 0 || dingbatIndex >= 0) {
    number = (circledIndex >= 0 ? circledIndex : dingbatIndex) + 1;
    rest = source.slice(1);
  } else {
    const plain = source.match(/^(?:[（(]\s*)?(1[0-9]|20|１[０-９]|２０|[1-9１-９])(?:\s*[）)])?(?=\s|[.．、:：－−―ー–—-])/u);
    if (!plain) return null;
    number = Number(plain[1].normalize('NFKC'));
    rest = source.slice(plain[0].length);
  }
  if (!Number.isInteger(number) || number < 1 || number > MAX_MARKER) return null;
  const branch = rest.match(/^\s*[－−―ー–—-]\s*([1-9１-９])/u)?.[1];
  return branch ? `${CIRCLED[number - 1]}-${branch.normalize('NFKC')}` : CIRCLED[number - 1];
}

// 表紙の欄の見出し(1行目から番号を除き、幅・空白をそろえた先頭12文字)。Word の自動の段落番号が
// 前の続きになって ① が ② と表示されるなど、番号だけがずれた欄を、見出しの文で同じ欄と見分けるのに使う
// (「よくあるミス」で、番号のずれ自体は記載チェック CL-COVER-NUMBERING-ORDER が指摘する)。
// ⑦－２「⑦－１の指導を…」と⑧－２「⑧－１の指導を…」のように見出しの中に番号を含む欄は、見出しも違うので取り違えない。
function coverHeading(text) {
  const firstLine = String(text || '').split('\n')[0].replace(/^[\s﻿​]+/u, '');
  const withoutMarker = firstLine.replace(LEADING_NUMBER, '');
  const heading = withoutMarker.normalize('NFKC').replace(/\s/g, '').slice(0, 12);
  return heading.length >= 6 ? heading : null;
}

// 空の様式の表紙で、2つ以上の欄が同じ見出しになるもの(⑦－３と⑧－３の署名欄、2つの「指導期間」の行)。
// これらは見出しだけでは欄を決められないので、見出しで合わせる根拠にしない。
function duplicatedHeadings(texts) {
  const counts = new Map();
  for (const heading of texts.map(coverHeading).filter(Boolean)) counts.set(heading, (counts.get(heading) || 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([heading]) => heading));
}

// 番号が違っても、見出しの文で空の様式のその欄と同じ欄とみなせるか。見出しで合わせてよいのは、番号が
// Word の自動の段落番号から来ている(本文の文字には番号がない)か、文字の番号がその欄の番号と同じときだけ。
// 文字で書かれた番号が見出しと食い違う(①に「最終診断名」と書くなど)ときは、見出しを書き換えて別の欄に
// 見せかけられるので合わせない。
function headingIdentifiesField(cell, baselineText, duplicates = new Set()) {
  const heading = coverHeading(cell?.text);
  if (heading === null || heading !== coverHeading(baselineText) || duplicates.has(heading)) return false;
  const literal = coverMarkerFromText(cell?.text);
  return !literal || literal === coverMarkerFromText(baselineText);
}

// 文が丸数字・黒丸数字の番号で始まるか。表の外の段落では、本文に「９．退院後は…」のような普通の番号が
// 書かれうるので、丸数字で始まるものだけを表紙の欄の目印として数える
function startsWithCircledMarker(text) {
  return /^[\s﻿​]*[①-⑳❶-❿⓫-⓴]/u.test(String(text || ''));
}

// 様式の定義(templates/teigi_*.json)の表紙の欄 id ごとの番号を、指摘の文の書き方(「⑦-1」。線は半角)で返す。
// 欄の番号は様式の改定で付け替わるので、コードには書かず定義から引く
function coverFieldMark(definition, fieldId) {
  const mark = coverMarkerFromText(definition?.cover?.fields?.[fieldId]?.marker);
  if (!mark) throw new Error(`COVER_FIELD_MARKER_MISSING: ${fieldId}`);
  return mark;
}

// 渡された様式の定義。なければ対応する版の定義(解析を通らずに作ったレポート・差分。テストと道具)。
// 解析したレポートは必ず定義を持つので、ここで既定に戻るのはテストと道具だけ
let currentDefinition = null;
function definitionOrCurrent(definition) {
  if (definition?.cover) return definition;
  if (!currentDefinition) currentDefinition = JSON.parse(require('node:fs').readFileSync(require('./templates').DEFAULT_DEFINITION, 'utf8'));
  return currentDefinition;
}

// 表紙の欄 id → 番号の表(指摘の文に差し込む。`${marks.restraints}で…`)。定義にない欄を引くと止める
// (「undefinedで…」のような文を出さないため)
function coverMarks(definition) {
  const marks = Object.fromEntries(Object.entries(definitionOrCurrent(definition).cover.fields || {})
    .map(([id, field]) => [id, coverMarkerFromText(field.marker)]).filter(([, mark]) => mark));
  return new Proxy(marks, {
    get(target, key) {
      if (typeof key === 'string' && !Object.hasOwn(target, key)) throw new Error(`COVER_FIELD_MARKER_MISSING: ${key}`);
      return Reflect.get(target, key);
    },
  });
}

// 番号(「⑦-1」の形)から、様式の定義の表紙の欄 id を引く。定義にない番号は null
function coverFieldOfMarker(definition, marker) {
  if (!marker) return null;
  const found = Object.entries(definition?.cover?.fields || {}).find(([, field]) => coverMarkerFromText(field.marker) === marker);
  return found ? found[0] : null;
}

module.exports = { MAX_MARKER, coverFieldMark, definitionOrCurrent, coverFieldOfMarker, coverHeading, coverMarks, coverMarkerFromText, duplicatedHeadings, headingIdentifiesField, startsWithCircledMarker };
