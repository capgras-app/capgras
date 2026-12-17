'use strict';

// Word コメントのための OOXML の編集とパッケージの検証。
// entries は lib/docx/zip.js の readPackage の結果(部品の名前 → { data, date })で、その場で書き換える。

const { removeXmlElements } = require('../docx/xml-elements');
const { APP_NAME } = require('../shared/app-name');
const { splitRun } = require('./run-split');

const COMMENTS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const COMMENTS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml';
const DEFAULT_AUTHOR = APP_NAME;
const DEFAULT_DATE = '1980-01-01T00:00:00.000Z';
// コメントの補足の行の色。Word の標準の色の「黒、テキスト1、白+基本色35%」と同じで、白地で読める濃さを保つ
const MUTED_COLOR = '595959';

/**
 * コメントを足す前の片付け。既存のコメントと外部テンプレートの参照を除く。
 * changed のときは部品が変わったので、位置決めの前に readDocx で読み直すこと。
 */
function stripForAnnotation(entries) {
  const stripped = stripExistingComments(entries);
  const removedTemplates = stripExternalTemplates(entries);
  return { changed: stripped.changed || removedTemplates > 0, removedCommentCount: stripped.commentCount };
}

/**
 * 位置の決まったコメントを書き込み、パッケージを検証する。
 * documentXml は位置を決めたときの word/document.xml。entries の中身と違えば、位置が合わないので書かずに失敗させる。
 * comments は [{ start, end, lines }](文書順)。lines は [{ text, muted }](lib/export/comment-text.js)。戻り値は書いたコメントの数。
 */
function writeComments(entries, documentXml, comments, options = {}) {
  if (!comments.length) return 0;
  if (requiredText(entries, 'word/document.xml') !== documentXml) throw new Error('COMMENTS_DOCUMENT_CHANGED');
  const firstId = nextCommentId(entries);
  const placed = comments.map((comment, offset) => ({ ...comment, id: firstId + offset }));
  setText(entries, 'word/document.xml', insertAnchors(documentXml, placed));
  setText(entries, 'word/comments.xml', appendComments(entries.get('word/comments.xml')?.data.toString('utf8'), placed, options));
  setText(entries, 'word/_rels/document.xml.rels', ensureCommentsRelationship(requiredText(entries, 'word/_rels/document.xml.rels')));
  setText(entries, '[Content_Types].xml', ensureCommentsContentType(requiredText(entries, '[Content_Types].xml')));
  validateCommentPackage(entries, placed.map((comment) => comment.id));
  return placed.length;
}

// 外部テンプレート参照(settings.xml の w:attachedTemplate が指す TargetMode="External" の関係)を
// 添削済みファイルから除く。Word は文書を開くときにこの参照先を取りに行くため、受け取った文書に
// 仕込まれていると、添削済みファイルを開いた人の環境から外部へ通信させる手口になる。
// テンプレートの指定が無くなっても、文書の本文・書式(スタイルは文書内に保存済み)は変わらない。
// 設定の部品は名前でなく関係でたどられ、部品の名前も大小文字を問わないので、決まった名前だけを見ずに、
// どの部品の関係(_rels/*.rels)からも外部テンプレートを除き、その関係を持つ部品の参照も消す
function stripExternalTemplates(entries) {
  let removed = 0;
  for (const relsName of [...entries.keys()]) {
    const match = /^(.*?)_rels\/([^/]+)\.rels$/i.exec(relsName);
    if (!match) continue;
    // 大小文字だけが違う名前の部品は ZIP を読むときに断っているので、名前は1つに決まる
    const wanted = `${match[1]}${match[2]}`.toLowerCase();
    const partName = [...entries.keys()].find((name) => name.toLowerCase() === wanted) || `${match[1]}${match[2]}`;
    removed += stripExternalTemplatesOf(entries, relsName, partName);
  }
  return removed;
}

function stripExternalTemplatesOf(entries, relsName, partName) {
  const rels = entries.get(relsName)?.data.toString('utf8');
  if (!rels) return 0;
  const ids = [];
  const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const officeNamespaces = [
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'http://purl.oclc.org/ooxml/officeDocument/relationships',
  ];
  const wordNamespaces = [
    'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'http://purl.oclc.org/ooxml/wordprocessingml/main',
  ];
  const nextRels = removeXmlElements(rels, (element) => {
    if (element.namespace !== packageNs || element.localName !== 'Relationship') return false;
    if (element.attribute('TargetMode') !== 'External'
      || !officeNamespaces.some((ns) => element.attribute('Type') === `${ns}/attachedTemplate`)) return false;
    ids.push(element.attribute('Id'));
    return true;
  });
  if (!ids.length) return 0;
  setText(entries, relsName, nextRels);
  const settings = entries.get(partName)?.data.toString('utf8');
  if (settings) {
    setText(entries, partName, removeXmlElements(settings, (element) => (
      wordNamespaces.includes(element.namespace) && element.localName === 'attachedTemplate'
      && officeNamespaces.some((ns) => {
        const id = element.attribute('id', ns);
        return id !== undefined && ids.includes(id);
      })
    )));
  }
  return ids.length;
}

function stripExistingComments(entries) {
  let changed = false;
  const commentsXml = entries.get('word/comments.xml')?.data.toString('utf8') || '';
  const commentCount = [...commentsXml.matchAll(/<w:comment\b/g)].length;

  for (const [name, entry] of entries) {
    if (!/^word\/[^/]+\.xml$/i.test(name) || /^word\/(?:comments[^/]*|people)\.xml$/i.test(name)) continue;
    const xml = entry.data.toString('utf8');
    const stripped = stripCommentMarkup(xml);
    if (stripped !== xml) {
      setText(entries, name, stripped);
      changed = true;
    }
  }

  for (const [name, entry] of entries) {
    if (!name.endsWith('.rels')) continue;
    const xml = entry.data.toString('utf8');
    const cleaned = xml.replace(/<Relationship\b[^>]*\/>/g, (relationship) => (
      isCommentRelationship(relationship) ? '' : relationship
    ));
    if (cleaned !== xml) {
      setText(entries, name, cleaned);
      changed = true;
    }
  }

  const contentTypesEntry = entries.get('[Content_Types].xml');
  if (contentTypesEntry) {
    const xml = contentTypesEntry.data.toString('utf8');
    const cleaned = xml.replace(/<Override\b[^>]*\/>/g, (override) => (
      /PartName="\/word\/(?:comments[^/]*|people)\.xml"/i.test(override) ? '' : override
    ));
    if (cleaned !== xml) {
      setText(entries, '[Content_Types].xml', cleaned);
      changed = true;
    }
  }

  for (const name of [...entries.keys()]) {
    if (/^word\/(?:comments[^/]*|people)\.xml$/i.test(name) || /^word\/_rels\/comments[^/]*\.xml\.rels$/i.test(name)) {
      entries.delete(name);
      changed = true;
    }
  }

  return { changed, commentCount };
}

function stripCommentMarkup(xml) {
  return xml
    .replace(/<w:r\b[^>]*(?<!\/)>[\s\S]*?<\/w:r>/g, (run) => {
      if (!/<w:commentReference\b[^>]*\/>/.test(run)) return run;
      const cleaned = run.replace(/<w:commentReference\b[^>]*\/>/g, '');
      return /<w:(?:t|delText|tab|br|drawing|object|fldChar|instrText)\b/.test(cleaned) ? cleaned : '';
    })
    .replace(/<w:commentRange(?:Start|End)\b[^>]*\/>/g, '')
    .replace(/<w:commentReference\b[^>]*\/>/g, '');
}

function isCommentRelationship(relationship) {
  const type = relationship.match(/\bType="([^"]+)"/i)?.[1] || '';
  const target = relationship.match(/\bTarget="([^"]+)"/i)?.[1] || '';
  return /\/(?:comments(?:Extended|Ids|Extensible)?|people)$/i.test(type)
    || /(?:^|\/)(?:comments[^/]*|people)\.xml$/i.test(target);
}

// コメントの印を差し込む。範囲の端は documentXml の位置(数)か、点 { at, offset, runEnd }(lib/export/comment-anchor.js)。
// offset が 0 より大きい点は run の途中なので、その run を分けて分け目に印を入れる(lib/export/run-split.js)
function insertAnchors(xml, anchors) {
  const events = new Map();
  const runs = new Map();
  const eventAt = (map, key) => {
    if (!map.has(key)) map.set(key, { starts: [], ends: [] });
    return map.get(key);
  };
  for (const anchor of anchors) {
    const start = anchorPoint(anchor.start);
    const end = anchorPoint(anchor.end);
    // 位置が欠けたアンカーを通すと slice(0, undefined)/slice(undefined) が全文を返し、
    // document.xml が二重化した壊れた docx を書き出してしまう。
    if (!validPoint(start, xml) || !validPoint(end, xml)
      || start.at > end.at || (start.at === end.at && start.offset > end.offset)) {
      throw new Error(`COMMENTS_ANCHOR_RANGE_INVALID:${anchor.id}`);
    }
    const place = (point) => {
      if (!point.offset) return eventAt(events, point.at);
      if (!runs.has(point.at)) runs.set(point.at, { runEnd: point.runEnd, cuts: new Map() });
      const run = runs.get(point.at);
      if (run.runEnd !== point.runEnd) throw new Error(`COMMENTS_ANCHOR_RANGE_INVALID:${anchor.id}`);
      return eventAt(run.cuts, point.offset);
    };
    place(start).starts.push(anchor.id);
    place(end).ends.push(anchor.id);
  }
  // 分ける run の中に、ほかの範囲の端(run の端でない位置)があれば位置が合っていない
  for (const [at, run] of runs) {
    if ([...events.keys()].some((position) => position > at && position < run.runEnd)) throw new Error('COMMENTS_ANCHOR_RANGE_INVALID:run');
  }
  let result = xml;
  for (const position of unique([...events.keys(), ...runs.keys()]).sort((left, right) => right - left)) {
    // 同じ位置では、先に run を分け(位置より後ろが変わる)、そのあと run の前に印を入れる
    const run = runs.get(position);
    if (run) {
      const cuts = new Map([...run.cuts].map(([offset, event]) => [offset, anchorMarkup(event)]));
      const split = splitRun(result.slice(position, run.runEnd), cuts);
      if (split === null) throw new Error('COMMENTS_RUN_SPLIT_FAILED');
      result = `${result.slice(0, position)}${split}${result.slice(run.runEnd)}`;
    }
    const event = events.get(position);
    if (event) result = `${result.slice(0, position)}${anchorMarkup(event)}${result.slice(position)}`;
  }
  return result;
}

function anchorMarkup(event) {
  const endings = [...event.ends].sort((left, right) => right - left).map((id) => `<w:commentRangeEnd w:id="${id}"/>${commentReference(id)}`).join('');
  const starts = [...event.starts].sort((left, right) => left - right).map((id) => `<w:commentRangeStart w:id="${id}"/>`).join('');
  return `${endings}${starts}`;
}

function anchorPoint(value) {
  if (typeof value === 'number') return { at: value, offset: 0 };
  return value && typeof value === 'object' ? { at: value.at, offset: value.offset, runEnd: value.runEnd } : { at: undefined, offset: 0 };
}

function validPoint(point, xml) {
  if (!Number.isInteger(point.at) || point.at < 0 || point.at > xml.length) return false;
  if (point.offset === 0) return true;
  return Number.isInteger(point.offset) && point.offset > 0
    && Number.isInteger(point.runEnd) && point.runEnd > point.at && point.runEnd <= xml.length;
}

function unique(values) { return [...new Set(values)]; }

function commentReference(id) {
  return `<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`;
}

function appendComments(xml, comments, options) {
  const author = escapeXml(options.author || DEFAULT_AUTHOR);
  const initials = escapeXml(initialsFor(options.author || DEFAULT_AUTHOR));
  const date = escapeXml(commentDate(options.date));
  const bodies = comments.map(({ id, lines }) => {
    // 指摘の文に改行が入っていても1行ずつに分け、補足の行(muted)は灰色にする
    const runs = lines.flatMap(({ text, muted }) => String(text).split('\n').map((line) => ({ line, muted: muted === true })));
    const content = runs.map(({ line, muted }, index) => {
      const props = muted ? `<w:rPr><w:color w:val="${MUTED_COLOR}"/></w:rPr>` : '';
      return `${index ? '<w:r><w:br/></w:r>' : ''}<w:r>${props}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`;
    }).join('');
    return `<w:comment w:id="${id}" w:author="${author}" w:initials="${initials}" w:date="${date}"><w:p><w:r><w:annotationRef/></w:r>${content}</w:p></w:comment>`;
  }).join('');
  if (xml) return xml.replace(/<\/w:comments>\s*$/, `${bodies}</w:comments>`);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${bodies}</w:comments>`;
}

function ensureCommentsRelationship(xml) {
  if (xml.includes(COMMENTS_REL)) return xml;
  // 桁の多い番号を数にすると指数の形(1e+21)になり、XML の ID に使えない字が入るので、安全に数えられる番号だけを見る
  const ids = [...xml.matchAll(/Id="rId(\d{1,9})"/g)].map((match) => Number(match[1]));
  let id = Math.max(0, ...ids) + 1;
  while (xml.includes(`Id="rId${id}"`)) id += 1;
  return xml.replace(/<\/Relationships>\s*$/, `<Relationship Id="rId${id}" Type="${COMMENTS_REL}" Target="comments.xml"/></Relationships>`);
}

function ensureCommentsContentType(xml) {
  if (xml.includes('PartName="/word/comments.xml"')) return xml;
  return xml.replace(/<\/Types>\s*$/, `<Override PartName="/word/comments.xml" ContentType="${COMMENTS_CONTENT_TYPE}"/></Types>`);
}

function validateCommentPackage(entries, expectedIds = []) {
  const names = ['word/document.xml', 'word/comments.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml'];
  for (const name of names) if (!entries.has(name)) throw new Error(`COMMENTS_MISSING_PART:${name}`);
  const documentXml = requiredText(entries, names[0]);
  const commentsXml = requiredText(entries, names[1]);
  const relationships = requiredText(entries, names[2]);
  const contentTypes = requiredText(entries, names[3]);
  for (const [name, xml] of [[names[0], documentXml], [names[1], commentsXml], [names[2], relationships], [names[3], contentTypes]]) assertWellFormedXml(xml, name);
  for (const id of expectedIds) {
    if (!new RegExp(`<w:comment\\b[^>]*w:id="${id}"`).test(commentsXml)) throw new Error(`COMMENTS_COMMENT_ID_MISSING:${id}`);
    for (const tag of ['commentRangeStart', 'commentRangeEnd', 'commentReference']) {
      if (!new RegExp(`<w:${tag}\\b[^>]*w:id="${id}"`).test(documentXml)) throw new Error(`COMMENTS_ANCHOR_MISSING:${tag}:${id}`);
    }
  }
  if (!relationships.includes(COMMENTS_REL) || !/Target="comments\.xml"/.test(relationships)) throw new Error('COMMENTS_RELATIONSHIP_INVALID');
  if (!contentTypes.includes('PartName="/word/comments.xml"') || !contentTypes.includes(COMMENTS_CONTENT_TYPE)) throw new Error('COMMENTS_CONTENT_TYPE_INVALID');
  return { commentIds: expectedIds.map(String) };
}

function assertWellFormedXml(xml, name = 'xml') {
  const cleaned = xml.replace(/<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const pattern = /<\/?([A-Za-z_][\w.:-]*)\b[^>]*>/g;
  const stack = [];
  let roots = 0;
  for (const match of cleaned.matchAll(pattern)) {
    const token = match[0];
    if (token.endsWith('/>')) {
      if (!stack.length) roots += 1;
      continue;
    }
    if (token.startsWith('</')) {
      const expected = stack.pop();
      if (expected !== match[1]) throw new Error(`XML_NOT_WELL_FORMED:${name}:${expected || 'none'}:${match[1]}`);
    } else {
      if (!stack.length) roots += 1;
      stack.push(match[1]);
    }
  }
  if (stack.length) throw new Error(`XML_NOT_WELL_FORMED:${name}:${stack.at(-1)}`);
  // ルート要素が複数ある文書はタグの対応だけでは検出できない(整形式のXMLが並んだ状態)。
  if (roots !== 1) throw new Error(`XML_NOT_WELL_FORMED:${name}:roots=${roots}`);
}

function normalizeDocumentWithoutCommentAnchors(xml) {
  return xml
    .replace(/<w:commentRangeStart\b[^>]*\/>/g, '')
    .replace(/<w:commentRangeEnd\b[^>]*\/>/g, '')
    .replace(/<w:r><w:rPr><w:rStyle w:val="CommentReference"\/><\/w:rPr><w:commentReference\b[^>]*\/><\/w:r>/g, '');
}

function nextCommentId(entries) {
  const xml = entries.get('word/comments.xml')?.data.toString('utf8') || '';
  const ids = [...xml.matchAll(/<w:comment\b[^>]*w:id="(-?\d+)"/g)].map((match) => Number(match[1]));
  return Math.max(-1, ...ids) + 1;
}

// コメントの時刻は、この PC の現地時刻を時差の印なしで書く。Word は w:date の時差の印を読まずに
// 書かれた時刻をそのまま出すため、UTC(…Z)で書くと日本では9時間前の時刻に見える。
function commentDate(value) {
  const date = value === undefined ? new Date() : value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError('options.date must be a valid date');
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function initialsFor(author) {
  const parts = String(author).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'SHI';
  if (parts.length > 1) return parts.map((part) => [...part][0]).join('').slice(0, 3).toUpperCase();
  return [...parts[0]].slice(0, 3).join('').toUpperCase();
}

function requiredText(entries, name) {
  const entry = entries.get(name);
  if (!entry) throw new Error(`COMMENTS_MISSING_PART:${name}`);
  return entry.data.toString('utf8');
}

function setText(entries, name, value) {
  const date = entries.get(name)?.date || new Date(DEFAULT_DATE);
  entries.set(name, { data: Buffer.from(value, 'utf8'), date });
}

// XML 1.0 で使えない文字(制御文字・孤立サロゲート等)を除く。AIの出力や画面から届いた
// 指摘文に混入すると、Wordが修復表示または開封拒否する壊れたDOCXになるため。
function stripInvalidXmlChars(value) {
  return [...String(value)].filter((char) => {
    const code = /** @type {number} */ (char.codePointAt(0));
    return code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd) || code >= 0x10000;
  }).join('');
}
function escapeXml(value) { return stripInvalidXmlChars(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;'); }

module.exports = {
  assertWellFormedXml,
  escapeXml,
  normalizeDocumentWithoutCommentAnchors,
  stripForAnnotation,
  stripInvalidXmlChars,
  validateCommentPackage,
  writeComments,
};
