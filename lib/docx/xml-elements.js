'use strict';

const { decodeXml } = require('./docx');

// OOXMLの要素を名前空間・属性で選び、元XMLの該当範囲だけを除く。
// 全体の再シリアライズを避け、残す要素の書式・名前空間宣言をそのまま保つ。
// DTD/外部実体は扱わず拒否する。コメント・CDATA・処理命令は要素と解釈しない。
// 字句と属性は正規表現でなく1文字ずつ読む。正規表現では、閉じない引用符や長い空白を含む細工した部品で
// 処理時間が字数の2乗で伸び、書き出しの途中でサーバーが長く止まった。
function removeXmlElements(xml, shouldRemove) {
  const stack = [];
  const ranges = [];
  let cursor = 0;
  for (let index = xml.indexOf('<'); index >= 0; index = xml.indexOf('<', cursor)) {
    const tokenEnd = findTokenEnd(xml, index);
    if (tokenEnd < 0) throw new Error('DOCX_INVALID_XML');
    const match = { index };
    cursor = tokenEnd;
    const token = xml.slice(index, tokenEnd);
    if (token.startsWith('<!--') || token.startsWith('<![CDATA[') || token.startsWith('<?')) continue;
    if (token.startsWith('<!')) throw new Error('DOCX_XML_DTD_UNSUPPORTED');
    if (token.startsWith('</')) {
      const closing = /^<\/([^\s>]+)\s*>$/.exec(token);
      const node = stack.pop();
      if (!closing || !node || closing[1] !== node.name) throw new Error('DOCX_INVALID_XML');
      if (node.remove) ranges.push([node.start, cursor]);
      continue;
    }
    const opening = /^<([^\s/>]+)([\s\S]*?)(\/?)>$/.exec(token);
    if (!opening) throw new Error('DOCX_INVALID_XML');
    const [, name, source, selfClosing] = opening;
    const attributes = parseAttributes(source);
    const namespaces = new Map(stack.at(-1)?.namespaces || []);
    for (const [key, value] of attributes) {
      if (key === 'xmlns') namespaces.set('', value);
      else if (key.startsWith('xmlns:')) namespaces.set(key.slice(6), value);
    }
    const expanded = (qualified, isAttribute = false) => {
      const colon = qualified.indexOf(':');
      const prefix = colon < 0 ? '' : qualified.slice(0, colon);
      return { localName: colon < 0 ? qualified : qualified.slice(colon + 1), namespace: isAttribute && !prefix ? '' : (namespaces.get(prefix) || '') };
    };
    const node = {
      name, ...expanded(name), namespaces, start: match.index, remove: false,
      attribute(localName, namespace = '') {
        for (const [key, value] of attributes) {
          const attribute = expanded(key, true);
          if (attribute.localName === localName && attribute.namespace === namespace) return value;
        }
        return undefined;
      },
    };
    node.remove = shouldRemove(node);
    if (selfClosing) {
      if (node.remove) ranges.push([node.start, cursor]);
    } else stack.push(node);
  }
  if (stack.length) throw new Error('DOCX_INVALID_XML');
  let end = 0;
  const output = [];
  for (const [start, stop] of ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (start < end) continue;
    output.push(xml.slice(end, start));
    end = stop;
  }
  output.push(xml.slice(end));
  return output.join('');
}

// start の < から始まる字句(注釈・CDATA・処理命令・タグ)の終わりの位置(> の次)。閉じていなければ -1。
// タグの中の引用符は対で読み、引用符の中の > はタグの終わりとみなさない。
function findTokenEnd(xml, start) {
  const closeAt = (marker, from) => {
    const found = xml.indexOf(marker, from);
    return found < 0 ? -1 : found + marker.length;
  };
  if (xml.startsWith('<!--', start)) return closeAt('-->', start + 4);
  if (xml.startsWith('<![CDATA[', start)) return closeAt(']]>', start + 9);
  if (xml.startsWith('<?', start)) return closeAt('?>', start + 2);
  for (let index = start + 1; index < xml.length; index += 1) {
    const character = xml[index];
    if (character === '>') return index + 1;
    if (character === '"' || character === "'") {
      index = xml.indexOf(character, index + 1);
      if (index < 0) return -1;
    }
  }
  return -1;
}

const isSpace = (character) => character === ' ' || character === '\t' || character === '\n' || character === '\r';

// 開始タグの名前の後ろ(source)から、空白・名前・=・引用符で囲んだ値の並びを読む。形が崩れていれば拒否する。
function parseAttributes(source) {
  const attributes = new Map();
  let index = 0;
  while (index < source.length) {
    const spaceStart = index;
    while (index < source.length && isSpace(source[index])) index += 1;
    if (index === source.length) break;
    // 属性の前には空白が要る(名前のすぐ後ろ・前の値のすぐ後ろに続けて書いたものは拒否する)
    if (index === spaceStart) throw new Error('DOCX_INVALID_XML');
    const nameStart = index;
    while (index < source.length && !isSpace(source[index]) && !'=/>'.includes(source[index])) index += 1;
    const name = source.slice(nameStart, index);
    while (index < source.length && isSpace(source[index])) index += 1;
    if (!name || source[index] !== '=') throw new Error('DOCX_INVALID_XML');
    index += 1;
    while (index < source.length && isSpace(source[index])) index += 1;
    const quote = source[index];
    if (quote !== '"' && quote !== "'") throw new Error('DOCX_INVALID_XML');
    const valueEnd = source.indexOf(quote, index + 1);
    if (valueEnd < 0 || attributes.has(name)) throw new Error('DOCX_INVALID_XML');
    attributes.set(name, decodeXml(source.slice(index + 1, valueEnd)));
    index = valueEnd + 1;
  }
  return attributes;
}

module.exports = { findTokenEnd, parseAttributes, removeXmlElements };
