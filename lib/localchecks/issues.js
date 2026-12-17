'use strict';

// 記載チェックの指摘を1件足す(add・addAs)。層と重要度は定義の表(rules.js)から引く

const { ruleLayerAndSeverity } = require('./rules');
const { pageFields } = require('../findings/page-fields');

// 指摘を1件足す。層と重要度は記載チェックの定義の表(lib/localchecks/rules.js)から引く。表にない rule_id は例外になる
function add(issues, ruleId, sectionId, message, suggestion, quote, page) { pushIssue(issues, ruleId, undefined, sectionId, message, suggestion, quote, page); }

// 重要度が場合で違う確認(表の severity が配列)は、出す重要度を指す。表にない重要度は例外になる
function addAs(issues, ruleId, severity, sectionId, message, suggestion, quote, page) { pushIssue(issues, ruleId, severity, sectionId, message, suggestion, quote, page); }
function pushIssue(issues, ruleId, severityChoice, sectionId, message, suggestion, quote, page) {
  const { layer, severity } = ruleLayerAndSeverity(ruleId, severityChoice);
  issues.push({ rule_id: ruleId, layer, severity, section_id: sectionId, message, suggestion, ...(Array.isArray(quote) && quote.length ? { quote } : {}), ...pageFields(page) });
}

// 直前に足した指摘に、画面の「根拠・詳細」に出す根拠を付ける。出典(source)は指摘の文に入れず、ここに置く
// (出典の付く指摘と付かない指摘で文の形がばらつかないため。docs/言葉の決まり.md)。出典は Word のコメントの「根拠：」の行にもなる
function withBasis(issues, basis, source) {
  Object.assign(issues[issues.length - 1], { basis, ...(source ? { basis_source: source } : {}) });
}

module.exports = { add, addAs, withBasis };
