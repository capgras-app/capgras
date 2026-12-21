'use strict';

// 記載チェックが出す指摘の定義(rule_id ごとの層・重要度・画面の名前)の表。
// それまでは、層と重要度を lib/localchecks/localchecks.js の add の引数に、画面の名前を lib/findings/rulelabels.js に分けて持っていた。
// - layer: 評価基準の層(rubrics/00_層と優先順位.md)
// - severity: 重要度(must = 必須、should = 推奨)。場合によって違う確認は、出しうる重要度を配列で持ち、
//   呼ぶ側が addAs でどれかを指す(配列にない重要度は出せない)
// - label: 指摘の見出しに出す名前(docs/DESIGN.md。lib/findings/rulelabels.js の RULE_LABELS にここから入る)
// 並びは lib/localchecks/localchecks.js の確認の順(台帳の ledger/tools/定義/記載チェック.js の「層と重要度」と同じ順)。
// 確認を足す・層や重要度を変えるときは、台帳の定義(記載チェックの対応・層と重要度)と ledger/一覧/記載チェック.md も一緒に直し、
// npm run rubrics を通す(台帳の照合 ledger/tools/照合_振り分け.js が、この表を読んで定義と比べる)。
const LOCAL_CHECK_RULES = Object.freeze({
  'CL-TEMPLATE-VERSION': { layer: 3, severity: 'should', label: '様式の版の誤り' },
  'CL-COVER-NUMBERING-ORDER': { layer: 3, severity: 'must', label: '表紙の項目番号の誤り' },
  'CL-COVER-BLANK': { layer: 3, severity: 'must', label: '表紙の記載漏れ' },
  'CL-ICD-FORMAT': { layer: 3, severity: 'must', label: 'ICDコードの形式誤り' },
  'CL-CASE-ICD-MISMATCH': { layer: 3, severity: 'must', label: '症例番号とICDコードの不一致' },
  'CL-DIAGNOSIS-ICD-MISMATCH': { layer: 3, severity: 'must', label: '診断名とICDコードの不一致' },
  'CL-SHITEI-NUMBER-DIGITS': { layer: 4, severity: 'should', label: '指定医番号の桁数誤り' },
  'CL-RESTRAINT-BOTH-CHECKED': { layer: 3, severity: 'must', label: '行動制限のチェックの重複' },
  'CL-RESTRAINT-UNCHECKED': { layer: 3, severity: 'must', label: '行動制限のチェック漏れ' },
  'CL-RESTRAINT-TYPE-BLANK': { layer: 3, severity: 'must', label: '行動制限の種類の記載漏れ' },
  'CL-PRIMARY-ADMISSION-MULTI': { layer: 3, severity: 'must', label: '主な入院形態のチェックの重複' },
  'CL-ADMISSION-TYPE-NAME': { layer: 4, severity: 'should', label: '入院形態の書き方の誤り' },
  'CL-OPEN-WARD-NO-VOLUNTARY': { layer: 3, severity: 'must', label: '⑥に任意入院がない開放処遇の制限' },
  'CL-WITHIN-SEVEN-YEARS': { layer: 3, severity: 'must', label: '申請日の7年前より前の担当期間' },
  'CL-DATE-ORDER': { layer: 3, severity: 'must', label: '日付の前後関係の誤り' },
  'SR-ADMISSION-SWITCH-DAY': { layer: 4, severity: 'should', label: '両方の期間に含まれない切替日' },
  'CL-ADMISSION-GAP': { layer: 3, severity: 'must', label: '入院期間の空白' },
  'CL-ADMISSION-ROW-UNUSED': { layer: 3, severity: 'should', label: '入退院年月日の空行' },
  'CL-CARE-NOT-IN-ADMISSION': { layer: 3, severity: 'must', label: '入院期間外の担当期間' },
  'CL-SUPERVISION-NOT-COVERING': { layer: 3, severity: 'must', label: '指導期間外の担当期間' },
  'SR-OUTPATIENT-DISCHARGE-DAY': { layer: 4, severity: 'should', label: '退院日を含まない担当期間' },
  'CL-CARE-PERIOD-ROUTE': { layer: 3, severity: 'must', label: '別紙1の条件に合わない診療期間' },
  'CL-LEGAL-FOLLOWUP-BLANK': { layer: 3, severity: ['must', 'should'], label: '関係法規欄の日付・内容の記載漏れ' },
  'CL-LEGAL-CHOICE-MULTI': { layer: 3, severity: 'must', label: '関係法規欄のチェックの重複' },
  'CL-OUTPATIENT-INCOMPLETE': { layer: 3, severity: 'must', label: '通院欄の一部の記載漏れ' },
  'CL-OUTPATIENT-SHORT': { layer: 3, severity: 'should', label: '通院期間の不足' },
  'CL-SUPERVISOR-INCOMPLETE': { layer: 3, severity: 'must', label: '指導医の氏名・番号の不足' },
  'CL-TRANSFER-INBOUND': { layer: 3, severity: 'should', label: '転院のチェックと「転入」の不一致' },
  'KH-BODY-EXTRA-HEADING': { layer: 2, severity: 'should', label: '様式にない見出し' },
  'SR-SENTENCE-LONG': { layer: 4, severity: 'should', label: '長すぎる一文' },
  'SR-ANONYM-LABEL-ORDER': { layer: 4, severity: 'should', label: '固有名詞の記号の振り方の誤り' },
  'SR-RELATION-FAMILY': { layer: 4, severity: 'should', label: '「家族」とだけ記載された続柄' },
  'CL-LEGAL-FREE-TEXT-LONG': { layer: 3, severity: 'should', label: '長すぎる自由記載' },
  'CL-CONSENT-RELATION-MISMATCH': { layer: 3, severity: 'should', label: '同意者の続柄の不一致' },
  'CL-CARE-END-AFTER-APPLICATION': { layer: 3, severity: 'must', label: '申請日より後の期間' },
  'CL-PATIENT-AGE-MISMATCH': { layer: 3, severity: 'must', label: '患者年齢の不一致' },
  'CL-ADMISSION-TYPE-BODY-MISMATCH': { layer: 3, severity: 'must', label: '本文に記載のない入院形態' },
  'CL-RESTRAINT-BODY-MISMATCH': { layer: 3, severity: 'must', label: '本文に記載のない行動制限' },
  'CL-SHORT-ADMISSION-OVER': { layer: 3, severity: 'must', label: '緊急措置入院・応急入院の期間超過' },
  'CL-DATE-INVALID': { layer: 3, severity: 'must', label: '実在しない日付' },
  'CL-YEAR-PAIR-MISMATCH': { layer: 3, severity: 'must', label: '西暦と和暦の不一致' },
  'CL-DATE-INCOMPLETE': { layer: 3, severity: 'must', label: '不完全な日付' },
  'CL-NOTIFICATION-DEADLINE': { layer: 3, severity: 'should', label: '入院届・退院届の提出日の誤り・期限超過' },
  'CL-ADMISSION-DATE-BODY-MISMATCH': { layer: 3, severity: 'should', label: '入退院年月日と本文の不一致' },
  'CL-RESTRAINT-RELEASE-ORDER': { layer: 3, severity: 'should', label: '行動制限の開始・解除の日時の誤り' },
  'CL-RESTRAINT-RELEASE-REASON': { layer: 3, severity: 'should', label: '開始理由と対応しない解除理由' },
  'CL-COUNSELOR-SELECTION-DEADLINE': { layer: 3, severity: 'should', label: '退院後生活環境相談員の選任日の誤り・期限超過' },
  'CL-LEGAL-DATE-OUTSIDE-ADMISSION': { layer: 3, severity: 'should', label: '入院期間外の日付' },
  'CL-LEGAL-NOTICE-PERIOD': { layer: 3, severity: 'must', label: '入院時期に合わない告知の選択肢' },
  'CL-LEGAL-CHECKBOX-BLANK': { layer: 3, severity: 'must', label: '関係法規欄のチェック漏れ' },
  'CL-LEGAL-CHECKBOX-MISMATCH': { layer: 3, severity: 'must', label: '関係法規欄のチェックの誤り' },
  'CL-LEGAL-SECTION-MISSING': { layer: 3, severity: 'must', label: '関係法規欄の不足' },
  'CL-LEGAL-SECTION-UNNEEDED': { layer: 3, severity: 'must', label: '不要な関係法規欄' },
  'CL-BODY-HEADING-MISSING': { layer: 3, severity: 'must', label: '本文見出しの不足' },
  'CL-BODY-HEADING-ORDER': { layer: 3, severity: 'must', label: '本文見出しの順の誤り' },
  'CL-BODY-SECONDARY-DIAGNOSIS-BLANK': { layer: 3, severity: 'must', label: '副病名欄の記載漏れ' },
  'CL-BODY-CHAR-COUNT': { layer: 3, severity: 'must', label: '本文の文字数の過不足' },
  'CL-BODY-DECLARED-COUNT': { layer: 3, severity: ['must', 'should'], label: '文字数欄の記載漏れ・誤り' },
  'KH-YEAR-NOTATION': { layer: 2, severity: 'must', label: '年を伏せた表記' },
  'KH-YEAR-FORMAT': { layer: 2, severity: 'must', label: '和暦だけで表記した年' },
  'CL-TEMPLATE-NOTE-REMAINS': { layer: 3, severity: 'must', label: '斜字体の注書きの消し忘れ' },
  'CL-GENDER-UNCHECKED': { layer: 4, severity: 'should', label: '性別のチェック漏れ' },
  'CL-COVER-BODY-DIAGNOSIS-MISMATCH': { layer: 3, severity: 'must', label: '表紙と本文の診断名の不一致' },
  'SR-PROHIBITED-TERM': { layer: 2, severity: 'must', label: '使用を避ける用語' },
  'SR-NOTATION-PREFERRED': { layer: 4, severity: 'should', label: '推奨しない表記' },
  'SR-NOTATION-INCONSISTENT': { layer: 4, severity: 'should', label: '表記ゆれ' },
  'CL-TERM-REKOKUCHI': { layer: 3, severity: 'should', label: '「再告知」の使用' },
  'SR-NOTATION-MONTHS': { layer: 4, severity: 'should', label: '「ヶ月」以外の月数の表記' },
  'SR-NOTATION-DIGITS': { layer: 4, severity: 'should', label: '設定と異なる数字の表記' },
  'CL-LEGAL-REASON-WORDING': { layer: 3, severity: 'should', label: '告示の要件の記載不足' },
  'CL-FONT-MISMATCH': { layer: 4, severity: 'should', label: '指定外のフォント' },
  'KH-DOCUMENT-FORMAT': { layer: 2, severity: 'should', label: '指定外の文字の大きさ' },
  'CL-TEXT-DECORATION': { layer: 4, severity: 'should', label: '様式にない太字・下線・斜字体' },
  'CL-PAGE-NUMBERS': { layer: 3, severity: 'must', label: 'ページ番号の不足・誤り' },
});
for (const rule of Object.values(LOCAL_CHECK_RULES)) Object.freeze(rule);

// 表にない rule_id・表にない重要度は、指摘にせず例外にする(書き間違いを黙って通さない)
function localCheckRule(ruleId) {
  const rule = Object.hasOwn(LOCAL_CHECK_RULES, ruleId) ? LOCAL_CHECK_RULES[ruleId] : null;
  if (!rule) throw new Error(`記載チェックの定義にない rule_id です: ${ruleId}`);
  return rule;
}

// 指摘に入れる層と重要度。severity を渡さないのは重要度が1つの確認だけ、渡すのは場合で違う確認だけ
function ruleLayerAndSeverity(ruleId, severity) {
  const rule = localCheckRule(ruleId);
  if (Array.isArray(rule.severity)) {
    if (!rule.severity.includes(severity)) throw new Error(`記載チェック ${ruleId} が出せない重要度です: ${severity}`);
    return { layer: rule.layer, severity };
  }
  if (severity !== undefined) throw new Error(`記載チェック ${ruleId} の重要度は表の1つだけです（addAs ではなく add を使う）`);
  return { layer: rule.layer, severity: rule.severity };
}

// 画面の名前の表(lib/findings/rulelabels.js が RULE_LABELS に足す)
const LOCAL_CHECK_LABELS = Object.freeze(Object.fromEntries(Object.entries(LOCAL_CHECK_RULES).map(([id, rule]) => [id, rule.label])));

module.exports = { LOCAL_CHECK_LABELS, LOCAL_CHECK_RULES, localCheckRule, ruleLayerAndSeverity };
