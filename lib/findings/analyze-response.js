'use strict';

// 記載チェックの結果(report と issues)を、画面へ渡す形(meta・findings・charCount)にする。
// アプリのサーバー(/api/analyze)と、ブラウザだけで動く記載チェック(web/check/)が同じ形を使う。

const { BODY_COUNT_RANGE, bodyCharacterCount, unparseableFields } = require('../docx/reportfacts');
const { UNPARSEABLE_COVER_LABELS, sectionLabel, sectionOrder } = require('../docx/sections');
const { withRuleLabel } = require('./rulelabels');

function reportCharacterCount(report) {
  const actual = bodyCharacterCount(report);
  const declared = report.body.declared_count.value;
  const { min, max } = BODY_COUNT_RANGE;
  return {
    actual,
    declared,
    min,
    max,
    inRange: actual >= min && actual <= max,
    difference: declared === null ? null : actual - declared,
  };
}

// 解析不能項目の画面の名前。表紙の欄の名前は lib/docx/sections.js の表紙の欄の表(UNPARSEABLE_COVER_LABELS)、
// どの欄を数えるかは lib/docx/reportfacts.js の unparseableFields が決める
function collectUnparseable(report) {
  return unparseableFields(report).map((entry) => {
    if (entry.kind === 'admissions_incomplete') return { id: 'cover.admissions.incomplete', label: '⑥入退院年月日・入院形態（一部を読み取れません）' };
    if (entry.kind === 'cover') return { id: entry.id, label: UNPARSEABLE_COVER_LABELS[entry.field] };
    if (entry.kind === 'character_count') return { id: entry.id, label: '本文の文字数申告欄' };
    return { id: entry.id, label: entry.heading };
  });
}

/**
 * @param {any} report
 * @param {any[]} issues
 * @param {{ skipKey?: (issue: any) => string }} [options] skipKey は「この指摘を飛ばす」の印を作る関数(アプリだけが使う)
 */
function buildAnalyzeResponse(report, issues, options = {}) {
  const unparseableItems = collectUnparseable(report);
  const expected = report.definition.version.expected;
  const known = report.version.confidence === 'ok' && report.version.value === expected;
  const hasLowConfidence = Object.values(report.cover).some((field) => field?.confidence === '低信頼')
    || report.legal.some((/** @type {any} */ section) => section.confidence === '低信頼');
  const { skipKey } = options;
  return {
    meta: {
      templateId: report.template_id,
      templateVersion: { value: report.version.value, expected, confidence: report.version.confidence, known },
      confidence: unparseableItems.length ? '解析不能項目あり' : (hasLowConfidence ? '低信頼項目あり' : 'ok'),
      unparseableItems,
    },
    findings: issues.map((issue) => withRuleLabel({
      ...issue,
      source: 'local',
      section: sectionLabel(issue.section_id, report),
      section_order: sectionOrder(issue.section_id, report),
      ...(skipKey ? { skip_key: skipKey(issue) } : {}),
    })),
    charCount: reportCharacterCount(report),
  };
}

module.exports = { buildAnalyzeResponse, collectUnparseable, reportCharacterCount };
