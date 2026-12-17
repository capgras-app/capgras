'use strict';

// 添削済み Word の書き出しの窓口(R4)。手順は次の3つに分けてある:
// - 位置決めと範囲の統合: lib/export/comment-anchor.js
// - コメントの文面: lib/export/comment-text.js
// - OOXML の編集とパッケージの検証: lib/export/comment-ooxml.js

const path = require('node:path');
const { readDocx } = require('../docx/docx');
const { parseReport } = require('../docx/parse');
const { writePackage } = require('../docx/zip');
const { anchorFindings } = require('./comment-anchor');
const { formatCommentGroup } = require('./comment-text');
const {
  assertWellFormedXml,
  escapeXml,
  normalizeDocumentWithoutCommentAnchors,
  stripForAnnotation,
  stripInvalidXmlChars,
  validateCommentPackage,
  writeComments,
} = require('./comment-ooxml');

/**
 * 元の docx パッケージを変更せず、findings に対応する Word コメント付きコピーを生成する。
 */
async function annotateDocx(input, findings, options = {}) {
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  if (options.unmask !== undefined && typeof options.unmask !== 'function') throw new TypeError('options.unmask must be a function');

  let document = await readDocx(input);
  const stripped = stripForAnnotation(document.entries);
  // 既存コメントなどを除いたら読み直し、位置は除いた後の XML で決める(除く前の位置を使わない)
  if (stripped.changed) document = await readDocx(await writePackage(document.entries));
  const report = await parseReport(document);

  const { groups, overallCount } = anchorFindings(document, report, findings);
  const comments = groups.map((group) => ({
    start: group.from,
    end: group.to,
    lines: formatCommentGroup(group.findings, options.unmask),
  }));
  const commentCount = writeComments(document.entries, document.documentXml, comments, options);

  return {
    buffer: await writePackage(document.entries),
    filename: outputFilename(input, options.originalName),
    findingCount: findings.length,
    commentCount,
    overallCount,
    removedCommentCount: stripped.removedCommentCount,
  };
}

function outputFilename(input, originalName) {
  const supplied = originalName || (typeof input === 'string' ? path.basename(input) : 'document.docx');
  const name = path.basename(String(supplied));
  const base = path.extname(name).toLowerCase() === '.docx' ? name.slice(0, -path.extname(name).length) : name;
  return `${base}_添削済.docx`;
}

module.exports = {
  annotateDocx,
  escapeXml,
  stripInvalidXmlChars,
  assertWellFormedXml,
  normalizeDocumentWithoutCommentAnchors,
  validateCommentPackage,
};
