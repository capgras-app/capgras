'use strict';

// 記載チェックの入口。確認を決まった順に呼ぶだけで、確認の中身は lib/localchecks/ の領域ごとのファイルにある。
// 順を変えると指摘の並びが変わる(基準点 tests/fixtures/analyze に出る)。指摘の層・重要度・名前は lib/localchecks/rules.js の表

const { toReport } = require('../docx/parse');
const { pageForSection } = require('../docx/pages');
const {
  checkVersion,
  checkCoverNumbering,
  checkCover,
  checkCarePeriodRoute,
  checkOutpatientFields,
  checkSupervisorEntries,
  checkTransferInbound,
  checkCoverBodyDiagnosis,
} = require('./cover');
const {
  findIncompleteDate,
  checkIncompleteCoverDates,
  checkDateConsistency,
  checkShortAdmissionPeriod,
  checkInvalidDates,
  checkPairedYears,
  checkNotificationDeadline,
  checkAdmissionDatesInText,
  checkLegalDatesInAdmission,
  checkCounselorSelection,
} = require('./dates');
const { checkLegalFollowUps, checkLegalExclusiveChoices, checkLegalWriting, checkFamilyNoticeInBody, checkLegalNoticePeriod, checkLegal } = require('./legal');
const { checkRestraintReleaseOrder, checkRestraintRows, checkLegalReasonWording } = require('./restraint');
const { checkBodyWriting, checkBody } = require('./body');
const { checkWording, checkFormatting } = require('./wording');
const { checkPageNumbers } = require('./pagenumbers');
const { checkAnonymLabels } = require('./labels');
const { checkConsentRelation } = require('./kinship');

/** @param {import('../docx/parse').Report|Buffer|string} input 解析した Report か docx */
async function runLocalChecks(input, options = {}) {
  const report = await toReport(input, options);
  const issues = [];
  checkVersion(report, issues);
  checkCoverNumbering(report, issues);
  checkCover(report, issues, options);
  checkIncompleteCoverDates(report, issues, options);
  checkDateConsistency(report, issues);
  checkShortAdmissionPeriod(report, issues);
  checkInvalidDates(report, issues);
  checkPairedYears(report, issues);
  checkLegal(report, issues);
  checkRestraintRows(report, issues);
  checkNotificationDeadline(report, issues);
  checkAdmissionDatesInText(report, issues);
  checkRestraintReleaseOrder(report, issues);
  checkCounselorSelection(report, issues);
  checkLegalDatesInAdmission(report, issues);
  checkLegalNoticePeriod(report, issues);
  checkCarePeriodRoute(report, issues);
  checkLegalFollowUps(report, issues);
  checkLegalExclusiveChoices(report, issues);
  checkOutpatientFields(report, issues);
  checkSupervisorEntries(report, issues);
  checkTransferInbound(report, issues);
  checkBodyWriting(report, issues);
  checkAnonymLabels(report, issues);
  checkLegalWriting(report, issues);
  checkFamilyNoticeInBody(report, issues);
  checkConsentRelation(report, issues);
  checkBody(report, issues);
  checkCoverBodyDiagnosis(report, issues);
  checkWording(report, issues, options);
  checkLegalReasonWording(report, issues);
  checkFormatting(report, issues);
  checkPageNumbers(report, issues);
  // 引用から特定できなかった指摘には、セクション位置から概算ページを補完する
  for (const issue of issues) {
    if (!Number.isInteger(issue.page)) {
      const page = pageForSection(report, issue.section_id);
      if (Number.isInteger(page)) issue.page = page;
    }
  }
  return { report, issues };
}

module.exports = { findIncompleteDate, runLocalChecks };
