'use strict';

const { LOCAL_CHECK_LABELS } = require('../localchecks/rules');

// rule_id は検証・追跡用の安定した内部識別子として保持し、
// 利用者向けには短い日本語名を表示する。
// 記載チェックが出す rule_id の名前は、記載チェックの定義の表(lib/localchecks/rules.js)に持つ。
// ここに書くのは、それ以外(AI の指摘・評価基準の画面・推奨基準・追加ルール)の名前。
// AI へ送る基準(rubrics/AI添削の判定項目.json)に出てこない rule_id の名前が19件ある(CL-FORM-LATEST・KH-CHAR-COUNT など)。
// rubrics/01〜05 と台帳の判定項目が使う rule_id で、いまは記載チェック・人の確認・要件の確認の側で見ているので引かれないだけ。
// 台帳の振り分けを変えて AI へ回ると指摘の見出しに使うので、消さない(経緯は docs/DECISIONS.md)
const RULE_LABELS = Object.freeze({
  ...LOCAL_CHECK_LABELS,
  'SR-PAST-HISTORY-PSYCHIATRIC': '既往歴の記載範囲の誤り',
  'KH-BODY-STRUCTURE': '様式の見出しに沿わない記載',
  'KH-LEGAL-IN-BODY': '法的手続の本文記載不足',
  'KH-DATES-IN-HISTORY': '現病歴の日付の記載不足',
  'HK-DIAGNOSIS-FIT': '症状に合わない診断名',
  'HK-DIAGNOSIS-BASIS': '診断根拠の記載不足',
  'HK-INFORMED-CONSENT': '治療説明と同意の記載不足',
  'HK-ADMISSION-NECESSITY': '入院の必要性の記載不足',
  'HK-SECLUSION-NECESSITY': '隔離の必要性の記載不足',
  'HK-RESTRAINT-NECESSITY': '身体的拘束の代替方法の記載不足',
  'SR-PRACTICAL-WRITING': '読みにくい文章表現',
  'SR-PRACTICAL-CONSISTENCY': '病歴の臨床的な矛盾',
  'SR-PRACTICAL-ADMISSION-FIT': '入院形態を選択した経緯の記載不足',
  'SR-PRACTICAL-MEDICATION-SAFETY': '用法用量・禁忌の誤り',
  'SR-PRACTICAL-CASE-NARRATIVE': '認知症で入院が必要な理由の記載不足',
  'SR-TERMINOLOGY': '用語・表記のばらつき',

  // 以下はルーブリックの各基準へ rule_id を付与した際に追加。
  // 提出前チェックリスト(層3)
  'CL-FORM-LATEST': '最新版でない様式',
  'CL-CASE-NUMBER-PRESENT': '症例番号の記載漏れ',
  'CL-ADMISSION-TYPES-LISTED': '表紙⑥の入院形態の記載不足',
  'CL-SUPERVISOR-INFO': '指導医情報の記載漏れ',
  'CL-OUTPATIENT-PERIOD': '通院担当期間の記載漏れ',
  'CL-OUTPATIENT-SUPERVISOR': '通院指導医の記載漏れ',
  'CL-TRANSFER-CONSISTENCY': '転院の記載の不一致',
  'CL-ONGOING-CASE': '担当継続中の期間の誤り',
  'CL-PATIENT-INFO-MISMATCH': '患者情報と本文の不一致',
  'CL-CARE-PERIOD-CONDITION': '条件を満たさない診療期間',
  'CL-PRIMARY-ADMISSION-SELECT': '主な入院形態の選択の誤り',
  'CL-ADMISSION-TYPE-ELIGIBLE': '対象外の入院形態',
  'CL-VOLUNTARY-TRANSITION-CASE': '任意入院移行症例の記載の誤り',
  'CL-OUTPATIENT-COMBINED-CASE': '任意入院移行・外来移行症例の記載の誤り',
  'CL-LEGAL-FREE-TEXT-LENGTH': '関係法規欄の自由記載の過不足',
  'CL-LEGAL-ARTICLE-NUMBER': '条文番号の読み替えの誤り',
  'CL-LEGAL-LATEST-RECORD': '直近の退院支援委員会・更新の記載不足',
  'CL-LEGAL-RESTRICTION-SEPARATE': '行動制限の各回の記載不足',
  // 評価基準・別紙2(層1)
  'HK-INVOLVEMENT': '関わりが不十分な症例',
  'HK-LAW-COMPLIANCE': '精神保健福祉法の運用の誤り',
  'HK-CLINICAL-KNOWLEDGE': '臨床精神医学の基礎知識不足',
  'HK-REPORT-CLARITY': '不明瞭な論旨',
  'HK-INAPPROPRIATE-TERM': '不適切な表現・用語',
  'HK-PROVISIONAL-DIAGNOSIS': '疑い病名と最終診断の記載不足',
  'HK-TREATMENT-VALIDITY': '症状に合わない治療内容',
  'HK-MENTAL-DISORDER-REQ': '精神障害者の要件の記載不足',
  'HK-SOCHI-HARM-RISK': '自傷他害のおそれの記載不足',
  'HK-SOCHI-RELEASE': '措置入院の解除理由の記載不足',
  'HK-SOCHI-DISCHARGE-SUPPORT': '措置入院の相談員選任・紹介の記載不足',
  'HK-IRYOHOGO-CARE-NEED': '医療及び保護の必要性の記載不足',
  'HK-IRYOHOGO-NO-VOLUNTARY': '任意入院が行われる状態にないことの記載不足',
  'HK-IRYOHOGO-VOLUNTARY-EFFORT': '任意入院への努力の記載不足',
  'HK-IRYOHOGO-RELEASE': '医療保護入院の解除理由の記載不足',
  'HK-IRYOHOGO-NOTICE': '医療保護入院の告知の記載不足',
  'HK-IRYOHOGO-PERIOD': '入院期間の設定の記載不足',
  'HK-IRYOHOGO-RENEWAL': '入院期間の更新手続の記載不足',
  'HK-MINOR-DEVELOPMENT': '児童思春期への配慮の記載不足',
  'HK-MINOR-SUPPORT': '発達歴・養育環境と連携の記載不足',
  'HK-VOLUNTARY-TRANSITION': '任意入院への移行の記載不足',
  'HK-DISCHARGE-RESTRICTION': '退院制限の要件の記載不足',
  'HK-OUTPATIENT-SUPPORT': '退院後支援の検討の記載不足',
  'HK-RESTRICTION-RECORD': '行動制限の記載不足',
  'HK-RESTRICTION-MINIMUM': '最小限度の行動制限の記載不足',
  'HK-CONTACT-RESTRICTION-REASON': '電話・面会制限の理由の記載不足',
  'HK-CONTACT-RESTRICTION-SCOPE': '電話・面会制限の範囲の記載不足',
  'HK-SECLUSION-ALTERNATIVE': '隔離の代替方法の記載不足',
  'HK-SECLUSION-CRITERIA': '隔離の対象要件の記載不足',
  'HK-RESTRAINT-CRITERIA': '身体的拘束の対象要件の記載不足',
  'HK-RESTRAINT-EARLY-RELEASE': '身体的拘束の早期解除の記載不足',
  'HK-OPEN-WARD-JUDGMENT': '開放処遇制限の判断の記載不足',
  'HK-OPEN-WARD-CRITERIA': '開放処遇制限の対象要件の記載不足',
  // 記述上の配慮(層2)
  'KH-COMPETENCE-REFLECTED': '知識・技能・経験の反映不足',
  'KH-HUMAN-RIGHTS': '人権への配慮の記載不足',
  'KH-CHAR-COUNT': '本文の文字数の過不足',
  'KH-CLARITY-TYPO': '誤字・不明瞭な論旨',
  'KH-TERM-ACCURACY': '不正確な医学用語',
  'KH-DIAGNOSIS-CLARITY': '診断名の記載不足',
  'KH-HISTORY-RELEVANCE': '家族歴・生活歴の記載過不足',
  'KH-FINDINGS-DETAIL': '所見・状態像の記載不足',
  'KH-OWN-PERIOD-FOCUS': '担当期間以外が中心の記述',
  'KH-RECORD-LEVEL': '行動・症状・所見の記載不足',
  'KH-PERSONAL-INVOLVEMENT': '担当医の意見の記載不足',
  'KH-NO-REDUNDANCY': '重複した記述',
  'KH-KEY-FINDINGS': '重要所見の記載不足',
  'KH-CAUTIOUS-TREATMENT': '慎重を要する治療の記載不足',
  'KH-ADMISSION-CONTEXT': '入院形態・処遇の記載不足',
  'KH-DISCHARGE-RATIONALE': '退院・形態変更の理由の記載不足',
  'KH-OUTPATIENT-CASE': '外来移行症例の要件の記載不足',
  'KH-CASE1-F0': '第1症例（F0）の記載不足',
  'KH-CASE2-F1': '第2症例（F1）の記載不足',
  'KH-CASE-MINOR': '児童・思春期症例の記載不足',
  'KH-SOCHI-RECORD': '措置入院の手続の記載不足',
  'KH-SOCHI-2024': '措置入院の相談員選任・紹介の記載不足',
  'KH-IRYOHOGO-RECORD': '医療保護入院の手続の記載不足',
  'KH-IRYOHOGO-CONSENTER': '同意者（家族等）の記載不足',
  'KH-IRYOHOGO-2014': '2014年4月以後の医療保護入院の記載不足',
  'KH-IRYOHOGO-NOTICE': '医療保護入院の告知の記載不足',
  'KH-IRYOHOGO-PERIOD': '入院期間の設定の記載不足',
  'KH-IRYOHOGO-RENEWAL': '入院期間の更新手続の記載不足',
  'KH-RESTRICTION-RECORD': '隔離・拘束の本文記載不足',
  'KH-NOTICE-EXCEPTION': '告知の特記事項の記載不足',
  'KH-DISCHARGE-REQUEST': '退院等請求への対応の記載不足',
  // 推奨基準(層4。旧名は「施設ルール」)
  'SR-CASE3-F2': '診断根拠の症状の記載不足', // 全症例に当てる推奨基準(J-R04-064-2)。rule_id は移行元のまま
  'SR-CASE4-F3': '第4症例（F3）の記載不足',
  'SR-CASE5-OTHER': '第5症例（F4〜F8・F90〜F98）の記載不足',
  'SR-ADMISSION-CHANGE-IN-BODY': '入院形態の変更の本文記載不足',
  'SR-ANONYMIZE-PATIENT': '匿名化されていない患者情報',
  'SR-ANONYMIZE-INSTITUTION': '匿名化されていない医療機関名',
  'SR-LEGAL-CHECKBOX-REVIEW': '関係法規欄のチェックの誤り',
  'SR-LEGAL-RELATION-NAME': '具体的でない続柄',
  'SR-LEGAL-MINOR-CONSENT': '未成年の同意者の記載不足',
  'SR-LEGAL-NOTICE-RECORD': '告知と診療録記載の取り違え',
  'SR-LEGAL-BOILERPLATE': '関係法規欄の定型文の誤り',
  'SR-DISCHARGE-COMMITTEE': '退院支援委員会の記載不足',
  'SR-ANONYM-LABELS': '固有名詞の記号の不一致',
  'SR-LOCAL': '追加ルール', // 利用者が画面で追加した基準(lib/rubrics/localrules.js)
  // 合格例の型から推奨基準へ移した基準
  'SR-ADMISSION-PROCEDURE-ORDER': '医療保護入院の手続の順の誤り',
  'SR-DIAGNOSIS-EXCLUSION': '除外診断の記載不足',
  'SR-SYMPTOM-RESOLUTION': '症状の入院後の経過の記載不足',
  // 同じ日に、措置診察・緊急措置診察の手続の順の点と重なるので送るのをやめた。それより前に保存した結果の見出しに使うので残す
  'SR-SOCHI-TWO-DESIGNATED': '指定医2名の診察結果の不一致',
  // 合格例の型(層5)。廃止し AI へ送らないが、それより前に保存した結果の見出しに使うので残す
  'GP-ADMISSION-PROCEDURE': '入院手続の型',
  'GP-SECLUSION-PROCEDURE': '隔離手続の型',
  'GP-DIAGNOSIS-PLACEMENT': '診断根拠の配置',
  'GP-SYMPTOM-RESOLUTION': '症状の入院後の経過の記載不足',
  'GP-TIME-GRANULARITY': '時刻の粒度',
  'GP-OFFLABEL-CONSENT': '適応外使用の説明の型',
  'GP-DISCHARGE-PLANNING': '退院調整の型',
  'GP-SOCHI-NARRATIVE': '措置症例の型',
  'GP-DISCUSSION-STRUCTURE': '考察の型',
});

const FALLBACK_RULE_LABEL = '評価基準に基づく指摘';

function ruleLabel(ruleId) {
  return RULE_LABELS[String(ruleId || '').trim()] || FALLBACK_RULE_LABEL;
}

// AI の指摘は、確かめる点から画面の名前を付けて渡す(rule_id は判定項目ID)。付いていればそれを使う
function withRuleLabel(finding) {
  return { ...finding, rule_label: finding?.rule_label || ruleLabel(finding?.rule_id) };
}

module.exports = { FALLBACK_RULE_LABEL, RULE_LABELS, ruleLabel, withRuleLabel };
