'use strict';

// 本文などを正規表現で読む前に、Word の部品の XML を1文字ずつ読んで、正規表現で読んでよい形かを確かめる。
// - 開きと閉じのタグが対になっていて、入れ子が深すぎない。閉じないタグや、同じ名前の要素の深い入れ子があると、
//   「開きのタグから閉じのタグまで」を探す正規表現の処理時間が字数の2乗で伸び、サーバーが長く止まるため
// - 注釈・処理命令(先頭の XML 宣言は除く)・CDATA・DTD がない。Word はこれらを部品に書かない。中に書いたタグや文を
//   正規表現は本文として読んでしまい、Word の画面に出ない文を AI に送ることになるため
// - 接頭辞 w が WordprocessingML の名前空間を指し、ほかの接頭辞がその名前空間を指さない。本文は接頭辞 w: の字で
//   読むので、別の結び付けだと、Word が表示する文とアプリが読む文が食い違うため
// - タグの中(属性の値)に生の < と > が無い。正規表現は「> までをタグ」と読むので、値の中の > でタグを読み違え、
//   自己終了のタグを開きのタグと取り違える(Word が表示しない所の文を読む・段落を読み落とす)ため。Word は &gt; と書く
const { findTokenEnd, parseAttributes } = require('./xml-elements');

const WORD_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const MAX_DEPTH = 256;
// 同じ名前の要素の入れ子(テキストボックスの中の段落・入れ子の表など)。Word の文書ではこれより浅い
const MAX_SAME_NAME_DEPTH = 32;

/**
 * @param {string} xml
 * @param {{checkPrefix?: boolean, allowNotes?: boolean}} [options] checkPrefix: 接頭辞 w の結び付けも確かめる(w: の字で読む部品)。
 *   allowNotes: 注釈・処理命令・CDATA を許す(Word 自身が処理命令を書く customXml など、本文として読まない部品。DTD は許さない)
 */
function assertReadableWordXml(xml, { checkPrefix = true, allowNotes = false } = {}) {
  const stack = [];
  const sameName = new Map();
  let cursor = 0;
  let first = true;
  for (let index = xml.indexOf('<'); index >= 0; index = xml.indexOf('<', cursor)) {
    const tokenEnd = findTokenEnd(xml, index);
    if (tokenEnd < 0) throw new Error('DOCX_INVALID_XML');
    cursor = tokenEnd;
    const token = xml.slice(index, tokenEnd);
    if (allowNotes && (token.startsWith('<!--') || token.startsWith('<![CDATA[') || token.startsWith('<?'))) { first = false; continue; }
    if (token.indexOf('<', 1) >= 0 || token.indexOf('>') !== token.length - 1) throw new Error('DOCX_INVALID_XML');
    const declaration = first && index === xml.search(/\S/) && /^<\?xml\s/.test(token);
    first = false;
    if (declaration) continue;
    if (token.startsWith('<!') || token.startsWith('<?')) throw new Error('DOCX_INVALID_XML');
    if (token.startsWith('</')) {
      const closing = /^<\/([^\s>]+)\s*>$/.exec(token);
      const open = stack.pop();
      if (!closing || open !== closing[1]) throw new Error('DOCX_INVALID_XML');
      sameName.set(open, sameName.get(open) - 1);
      continue;
    }
    const opening = /^<([^\s/>]+)([\s\S]*?)(\/?)>$/.exec(token);
    if (!opening) throw new Error('DOCX_INVALID_XML');
    const [, name, source, selfClosing] = opening;
    for (const [key, value] of parseAttributes(source)) {
      if (!checkPrefix) break;
      if (key === 'xmlns:w' ? !WORD_NAMESPACES.has(value) : ((key === 'xmlns' || key.startsWith('xmlns:')) && WORD_NAMESPACES.has(value))) {
        throw new Error('DOCX_INVALID_XML');
      }
    }
    if (selfClosing) continue;
    stack.push(name);
    const depth = (sameName.get(name) || 0) + 1;
    sameName.set(name, depth);
    if (stack.length > MAX_DEPTH || depth > MAX_SAME_NAME_DEPTH) throw new Error('DOCX_INVALID_XML');
  }
  if (stack.length) throw new Error('DOCX_INVALID_XML');
}

// 関係のファイル(.rels)の Relationship の並び。属性は引用符の種類・空白を問わず読む(assertReadableWordXml を通したあとに使う)
/** @param {string} xml @returns {Array<Map<string, string>>} */
function relationshipsOf(xml) {
  const list = [];
  let cursor = 0;
  for (let index = xml.indexOf('<'); index >= 0; index = xml.indexOf('<', cursor)) {
    const tokenEnd = findTokenEnd(xml, index);
    if (tokenEnd < 0) throw new Error('DOCX_INVALID_XML');
    cursor = tokenEnd;
    const opening = /^<([^\s/>!?]+)([\s\S]*?)\/?>$/.exec(xml.slice(index, tokenEnd));
    if (opening && opening[1].replace(/^[^:]*:/, '') === 'Relationship') list.push(parseAttributes(opening[2]));
  }
  return list;
}

// 関係の行き先を、パッケージの頭からの部品の名前にする(base は関係の元の部品のフォルダー。例: 'word/')
/** @param {string} base @param {string} target */
function resolvePartName(base, target) {
  const parts = (target.startsWith('/') ? target.slice(1) : `${base}${target}`).split('/');
  const resolved = [];
  for (const part of parts) {
    if (part === '..') resolved.pop();
    else if (part && part !== '.') resolved.push(part);
  }
  return resolved.join('/');
}

module.exports = { assertReadableWordXml, relationshipsOf, resolvePartName, MAX_DEPTH, MAX_SAME_NAME_DEPTH };
