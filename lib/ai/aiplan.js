'use strict';

// AI添削で確かめる点の組み立て。
// 評価基準の台帳から作った生成物(rubrics/AI添削の判定項目.json。ledger/tools/作る_AI判定項目.js が作る)を読み、
// 表紙から決められる条件(入院形態・行動制限・入院日の時期・症例番号など)で、この症例に当てはまらないと
// 確かめられた判定項目だけを外して、回(法規・整合性 / 本文・医学的内容)ごとに「まとまり」と「点」を作る。
// - 外すのは「該当しない」と確かめられたものだけ。分からないときは送り、AI に「該当しない」を返させる。
// - 入院形態・行動制限は、表紙(⑥・⑩)にないだけでなく、医師が書いた部分(本文・関係法規欄の記載)にも
//   その語がないときだけ「該当しない」とする(表紙の誤記で、それを見つける基準まで外さない)。
// - 重要度はアプリが決める(生成物の判定項目の重要度。点はその中で一番重いもの)。AI の申告は使わない。
// - 前提と施設が採用した判断(読み方・推奨基準の判断)も、条件を持つものは同じく当てはまらないと確かめられたときだけ外す。
//   前提・読み方は「指摘しない」側の文で、誤って外すと誤った指摘になるので、条件の種類は表紙と関係法規欄で決まり、本文の語があれば
//   外さない入院形態・行動制限に限る(決め方は判定項目と同じ)。
// - 追加ルール(SR-LOCAL)は今までどおり両方の回に全件を送る(最後のまとまり)。
// - 利用者が推奨基準を使わないと選んだとき(useRecommended: false)は、推奨基準(層4)の判定項目と、
//   公的基準の判定項目に付いた「推奨基準の判断」(重要度を持つ、公的基準より厳しい読み)の点を送らない。
//   追加ルールは送り続ける。「このアプリが採用した読み方」(重要度を持たない、公的基準の読み方)は送り続ける。
// 外部へ送るのは評価基準の文だけで、表紙の値はここでは条件を決めるのに使うだけ(送らない)。
//
// 表紙から決める条件の判定は lib/ai/aiplan-conditions.js、AI へ示す文の組み立ては lib/ai/aiplan-render.js。
// ほかのファイルは今までどおりここから読む(下の module.exports が両方の名前も出す)。

const fs = require('node:fs');
const path = require('node:path');
const { coverFacts } = require('../docx/reportfacts');
const { BODY_START_MARKERS, evaluateCondition, evaluateItems, excludedItems, minorOn, norm, physicianText } = require('./aiplan-conditions');
const { renderPassPlan, renderPeriods } = require('./aiplan-render');
const { APP_NAME } = require('../shared/app-name');

const PLAN_PATH = path.join(__dirname, '..', '..', 'rubrics', 'AI添削の判定項目.json');
const SEVERITY_RANK = { should: 1, must: 2 };
const STATUSES = ['問題あり', '問題なし', '該当しない', '判断できない'];
// 推奨基準の層(rubrics/00_層と優先順位.md)。利用者が推奨基準を使わないと選んだとき、この層の判定項目を送らない
const RECOMMENDED_LAYER = 4;

function loadPlanData(file = PLAN_PATH) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw Object.assign(new Error('AI_PLAN_UNREADABLE'), {
      status: 500,
      code: 'AI_PLAN_UNREADABLE',
      publicMessage: `AI添削の判定項目のファイル（rubrics/AI添削の判定項目.json）を読み込めませんでした。${APP_NAME}をインストールし直してください。`,
      detail: error.message,
    });
  }
  if (!Array.isArray(data?.回) || !Array.isArray(data?.判定項目)) {
    throw Object.assign(new Error('AI_PLAN_INVALID'), {
      status: 500,
      code: 'AI_PLAN_INVALID',
      publicMessage: `AI添削の判定項目のファイル（rubrics/AI添削の判定項目.json）が壊れています。${APP_NAME}をインストールし直してください。`,
    });
  }
  return data;
}

// 時期の境(⑥の回ごとに AI へ示す)。2014年4月1日(旧法の境)・2023年4月1日(告知)・2024年4月1日(入院期間・相談員など)
const PERIOD_MARKS = [
  { label: '2014年4月1日以後の入院', 以後: '2014-04-01' },
  { label: '2023年4月1日以後の入院', 以後: '2023-04-01' },
  { label: '2024年4月1日以後の入院', 以後: '2024-04-01' },
  { label: '2024年4月1日に入院中か、それ以後の入院', 以後: '2024-04-01', 入院中も: true },
];
// 「未成年の場合」を表紙で決められないときに添える文。成年年齢の改正はモデルが知っているので書かず、
// 入院日で成年年齢が変わることに気づかせる向きだけを書く(一律に今の18歳で決めないため)
const MINOR_UNKNOWN_NOTE = '入院日の成年年齢で決め、本文から確かめられなければ `判断できない`';

// ⑥の回ごとの時期(AI へ示す。日付そのものは送らない)。⑥を読めなければ null
function admissionPeriods(report) {
  const { rows, birthDate } = coverFacts(report);
  if (!rows) return null;
  return rows.map((row, index) => ({
    number: index + 1,
    type: row.type,
    marks: [...PERIOD_MARKS.map((mark) => {
      if (row.start >= mark.以後) return { label: mark.label, value: 'はい' };
      if (!mark.入院中も) return { label: mark.label, value: 'いいえ' };
      if (!row.end) return { label: mark.label, value: '分からない' };
      return { label: mark.label, value: row.end >= mark.以後 ? 'はい' : 'いいえ' };
    }),
    ...(row.type === '医療保護入院' ? minorConsentMarks(birthDate, row.start) : [])],
  }));
}

// 医療保護入院の回の同意の点に要る事実。入院日に未成年だったか(「未成年の場合」。年齢そのものは送らない)と、
// 未成年でありうる回(未成年か、生年月日がなく決められない回)だけ、離婚後の共同親権が選べるようになった民法の施行日
// (2026年4月1日)以後の入院か。同意は入院時に得るので入院日で決める(成年と決まった回にまで添えると、入院日の手がかりだけが増えるため)
const JOINT_CUSTODY_FROM = '2026-04-01';
function minorConsentMarks(birthDate, start) {
  const minor = birthDate ? (minorOn(birthDate, start) ? 'はい' : 'いいえ') : '決められない';
  return [
    { label: '入院日に未成年', value: minor },
    ...(minor === 'いいえ' ? [] : [{ label: '2026年4月1日以後の入院', value: start >= JOINT_CUSTODY_FROM ? 'はい' : 'いいえ' }]),
  ];
}

function heaviest(severities) {
  return severities.reduce((best, severity) => (SEVERITY_RANK[severity] > SEVERITY_RANK[best] ? severity : best), 'should');
}

// AI へ示すために作者が足した決まりのまとまりの資料名。公的な資料ではなく、利用者には意味のない名前なので、
// 画面・Word のコメントの出典と見出しには出さない(AI へ送るまとまりの名前には残す)
const HIDDEN_DOCUMENTS = new Set(['AIへの決めごと']);

// 記載チェックと分担して欄全体を確かめる点のうち、根拠に判定項目の文を並べない(閲覧用の1文か出典だけにする)判定項目の数の下限
const BROAD_POINT_ITEMS = 4;

// 画面に出すまとまりの名前。AI へ送る名前と分けたもの(画面の名前)があれば、それを使う
// 1つのまとまりの点が評価基準の画面では別々の見出しに載っているときは、点が自分の名前を持つ
const fullWidthParens = (text) => String(text || '').replace(/\(/g, '（').replace(/\)/g, '）');
/** @param {any} group @param {any} [point] */
const shownName = (group, point = null) => fullWidthParens(point?.画面の名前 || group.画面の名前 || group.名前);

// 画面の「根拠・詳細」に出す文の形。資料の転記と判定項目の文は、括弧と文の終わりの「。」がそろっていないので、出すときにそろえる。
// AI へ送る文(点の text・parts)には使わない。箇条書き(「 - ア …」)で終わる文は、画面では行に分けて出し(aivalidate.js の basisLines)、
// 足すと最後の行にだけ「。」が付くので足さない
const shownBasis = (text) => {
  const shown = fullWidthParens(text).trim();
  return !shown || /[。？！：]）?$/.test(shown) || /\s-\s+[ア-オ]/.test(shown) ? shown : `${shown}。`;
};

// まとまりの名前「資料: 論点」を、根拠の出典(資料・見出し)に分ける
function splitGroupName(name) {
  const [document, ...rest] = String(name || '').split(': ');
  const section = rest.join(': ').trim() || null;
  // 論点がなければ、隠す資料名でもほかに呼び方がないので残す
  const hidden = HIDDEN_DOCUMENTS.has(document) && section;
  return { document: (!hidden && document) || null, section };
}

// 見出しをつなぐ。何が悪いかを言う語尾(「の記載不足」「の不一致」など)が同じなら、語尾は最後に1回だけ付ける
// (「地域援助事業者の紹介の記載不足・入院期間の更新の記載不足」→「地域援助事業者の紹介・入院期間の更新の記載不足」)
const LABEL_ENDINGS = ['の記載不足', 'の記載漏れ・誤り', 'の記載漏れ', 'の不一致', 'の誤り', 'の取り違え'];
function joinLabels(labels) {
  if (labels.length < 2) return labels.join('・');
  const ending = LABEL_ENDINGS.find((end) => labels.every((label) => label.endsWith(end) && label.length > end.length));
  if (!ending) return labels.join('・');
  return `${labels.map((label) => label.slice(0, -ending.length)).join('・')}${ending}`;
}

// 画面に出す評価基準名: 点の判定項目がすべて見出しを持てばそれ(違えば「・」でつなぐ)。
// なければ、点の判定項目が1つの rule_id にまとまり画面の名前があればそれ、なければまとまりの論点。
// rule_id は出典の項目の単位なので、1つの rule_id に違う話題が入るものは判定項目ごとの見出しで中身に合わせる
function pointLabel(items, groupName, ruleLabel) {
  if (items.length && items.every((item) => item.見出し)) return joinLabels([...new Set(items.map((item) => item.見出し))]);
  const ruleIds = [...new Set(items.map((item) => item.rule_id).filter(Boolean))];
  if (ruleIds.length === 1 && ruleLabel) {
    const label = ruleLabel(ruleIds[0]);
    if (label && label !== ruleIds[0]) return label;
  }
  const { document, section } = splitGroupName(groupName);
  const shortSection = section ? section.replace(/[(（][^)）]*[)）]/g, '').trim() : '';
  if (!shortSection) return document;
  return document ? `${document}・${shortSection}` : shortSection;
}

// 判定項目ごとの「当てはまるとき」に示す条件: 本文で決める条件と、表紙で未確定条件
function displayConditions(item, unknownCover) {
  // 本文でも示す条件は、アプリが外さなかったときも AI が当てはまるかを決める(「12時間を超えない隔離」など)
  const body = (item.条件 || []).filter((c) => c.判定 !== '表紙' || c.本文でも示す).map((c) => c.語);
  const cover = (unknownCover.get(item.id) || []).map((word) => `${word}(表紙で未確定)`);
  return [...body, ...cover];
}

const intersect = (lists) => (lists.length ? lists[0].filter((word) => lists.every((list) => list.includes(word))) : []);
// 分担の点の小項目で、「X(注)」と「Xの空欄(注)」が同じ条件で並ぶとき(J-R04-035-1・035-2 など)は、表示を1つにまとめる。
// 判定項目は点に両方残り、設問ごとの確認と空欄・未チェックの確認の両方を確かめると書く
function mergeBlankParts(parts) {
  const split = (text) => {
    // 改行を含む文でも必ず一致させる(. は改行に一致しない)
    const match = /^([\s\S]*?)(\([^()]*\))?$/.exec(text) || ['', text, ''];
    return { head: match[1], note: match[2] || '' };
  };
  const out = [];
  for (const part of parts) {
    const { head, note } = split(part.text);
    if (!head.endsWith('の空欄')) { out.push(part); continue; }
    const base = out.find((other) => {
      const o = split(other.text);
      return o.head === head.slice(0, -'の空欄'.length) && o.note === note && JSON.stringify(other.conditions) === JSON.stringify(part.conditions);
    });
    if (!base) { out.push(part); continue; }
    const inner = note ? note.slice(1, -1) : '';
    base.text = `${head.slice(0, -'の空欄'.length)}(チェック・記入の中身と、空欄・未チェックの両方を確かめる${inner ? `。${inner}` : ''})`;
  }
  return out;
}

const notInText = (words, text) => words.filter((word) => !norm(text).includes(norm(word.replace(/\(表紙で未確定\)$/, ''))));

// ── 回ごとの計画の組み立て ──
// ctx は buildPassPlans が作る: items(id → 判定項目)、kept(id)(外していない判定項目か)、conditionsOf(id)(当てはまるときに示す条件)、
// minorUnknown(id)(「未成年の場合」を表紙で決められなかったか)、ruleLabel

// 点を1つ作る。ids はその点の判定項目のうち外していないもの
function buildPoint(point, group, ids, ctx) {
  const { items, kept, conditionsOf, minorUnknown, ruleLabel, judgmentKept } = ctx;
  const pointItems = ids.map((id) => items.get(id));
  const severity = heaviest(pointItems.map((item) => item.重要度));
  let text = point.文;
  let parts = [];
  let conditions = [];
  // 根拠の文を1つずつ持つ(画面の「根拠・詳細」で1行ずつ出すため)。basis はそれを「／」でつないだもの
  let basisTexts = [point.文];
  if (point.文の元 === '両方の見ない部分') {
    // 記載チェックと分担する点: 見ない部分ごとに、外していない判定項目が持つときだけ示し、条件はその判定項目に共通のものだけ添える
    // (別々の判定項目の条件を1つにまとめない)
    parts = (point.部分 || []).map((part) => {
      const own = (part.判定項目 || []).filter(kept);
      return own.length ? { text: part.文, conditions: intersect(own.map(conditionsOf)) } : null;
    }).filter(Boolean);
    parts = mergeBlankParts(parts);
    text = parts.length ? '記載チェックが確かめた欄を、共通の確認に加えて次の点でレポートの内容と照らす:' : '記載チェックが確かめた欄を、共通の確認の点でレポートの内容と照らす';
    conditions = intersect(ids.map(conditionsOf));
    parts = parts.map((part) => ({ ...part, conditions: part.conditions.filter((word) => !conditions.includes(word)) }));
    basisTexts = [...new Set(pointItems.map((item) => item.表示文 || item.文))];
  } else {
    const lists = ids.map(conditionsOf);
    const same = lists.every((list) => JSON.stringify(list) === JSON.stringify(lists[0]));
    const whole = ids.length === (point.判定項目 || []).length;
    if (point.文の元 === '元の項目' && (!whole || !same || point.見出しで分けた)) {
      // 元の項目の1文のうち一部の判定項目を外した、または判定項目ごとに条件が違うときは、判定項目の文に分ける
      // (外した判定項目の中身を送らない・条件を混ぜない)。見出しごとに分けた点も判定項目の文で送る: 原文の頭の1行は、
      // 判定項目の条件より対象が狭いことがある(「令和6年4月1日以後に入院した症例」と、4月1日に入院中の者を含む判定項目)
      text = '次のとおり:';
      parts = pointItems.map((item) => ({ text: item.文, conditions: notInText(conditionsOf(item.id), item.文) }));
      basisTexts = pointItems.map((item) => item.文);
    } else {
      conditions = notInText(lists[0] || [], point.文);
    }
  }
  // 推奨基準だけの点と、欄全体を確かめる点は、画面の「根拠・詳細」に AI へ示す文ではなく閲覧用の文(表示文)を出す。
  // AI へ送る点の文(text)は変えない。欄全体を確かめる点の閲覧用の文は欄全体を言う文なので、症例で判定項目を外して
  // 欄全体と言えなくなったら使わず、残った判定項目の文を出す
  const displayed = Boolean(point.表示文?.length) && (point.文の元 !== '両方の見ない部分' || ids.length >= BROAD_POINT_ITEMS);
  if (displayed) basisTexts = [...point.表示文];
  basisTexts = basisTexts.map(shownBasis);
  return {
    number: point.番号,
    text,
    parts,
    conditions,
    // 「未成年の場合」を表紙で決められなかったときは、入院日の成年年齢で本文から決めるよう添える(年齢そのものは送らない)
    // 全体を見る点(受け皿)には、ほかの点に当たる欠陥はその点で返すと添える(文は生成物にある)
    notes: [
      ...(ids.some(minorUnknown) ? [`「未成年の場合」は表紙で決められなかった。${MINOR_UNKNOWN_NOTE}`] : []),
      ...new Set(pointItems.map((item) => item.全体を見る点の注).filter(Boolean)),
      // 読み方のうち、その点に添えると決めたもの(重要度は点のまま。冒頭の読み方の一覧に置くと点と結びつかず見落とされた。
      // 例: 診断名の持続期間)
      ...new Set(pointItems.flatMap((item) => (item.施設が採用した判断 || []).filter((judgment) => !judgment.重要度 && judgment.点に添える && judgmentKept(judgment)).map((judgment) => judgment.文))),
    ],
    severity,
    items: ids,
    ruleIds: [...new Set(pointItems.map((item) => item.rule_id).filter(Boolean))],
    layer: Math.min(...pointItems.map((item) => item.層)),
    label: pointLabel(pointItems, shownName(group, point), ruleLabel),
    basis: basisTexts.join('／'),
    basisTexts,
    // 根拠の文が閲覧用の文(表示文)か。欄全体を確かめる点でも、閲覧用の文があれば画面に出す
    displayed,
    source: splitGroupName(shownName(group, point)),
    origin: point.文の元,
  };
}

// 台帳の「施設が採用した判断」(AI と画面では「推奨基準の判断」と呼ぶ)のうち、重要度を決めているもの(公的基準より厳しい読み)は、その判断だけで指摘するときの点として分ける。
// judgmentPoints(論点 → 点)に足していく
/** @param {(judgment: any) => boolean} [judgmentKept] 判断の条件で外さないか */
function addJudgmentPoints(judgmentPoints, pointItems, group, point, ruleLabel, useRecommended = true, judgmentKept = (_judgment) => true) {
  // 推奨基準を使わないときは、推奨基準の判断の点も作らない(推奨基準と一緒に外す)
  if (!useRecommended) return;
  for (const item of pointItems) {
    for (const judgment of item.施設が採用した判断 || []) {
      // 判断の条件で外したものは点にしない
      if (!judgment.重要度 || !judgmentKept(judgment)) continue;
      const existing = judgmentPoints.get(judgment.論点);
      if (existing) { if (!existing.items.includes(item.id)) existing.items.push(item.id); continue; }
      judgmentPoints.set(judgment.論点, {
        text: judgment.文,
        parts: [],
        severity: judgment.重要度,
        items: [item.id],
        ruleIds: item.rule_id ? [item.rule_id] : [],
        layer: item.層,
        // 判断に見出しがあれば、判定項目の名前ではなく判断の中身の名前にする
        label: judgment.見出し || pointLabel([item], shownName(group, point), ruleLabel),
        // 画面の「根拠・詳細」には、AI へ示す文ではなく利用者向けの閲覧用の文を出す
        basis: shownBasis(judgment.表示文 || judgment.文),
        source: { document: '推奨基準の判断', section: splitGroupName(shownName(group, point)).section },
        origin: '推奨基準の判断',
        conditions: [],
        notes: [],
      });
    }
  }
}

// 回のまとまりと点を作る。keptIds はこの回の点に残った判定項目
function buildGroups(pass, ctx) {
  const groups = [];
  const keptIds = new Set();
  for (const group of pass.まとまり || []) {
    const points = [];
    const judgmentPoints = new Map();
    for (const point of group.点 || []) {
      const ids = (point.判定項目 || []).filter(ctx.kept);
      if (!ids.length) continue;
      ids.forEach((id) => keptIds.add(id));
      points.push(buildPoint(point, group, ids, ctx));
      addJudgmentPoints(judgmentPoints, ids.map((id) => ctx.items.get(id)), group, point, ctx.ruleLabel, ctx.useRecommended, ctx.judgmentKept);
    }
    if (!points.length) continue;
    const number = groups.length + 1;
    const numbered = [...points, ...judgmentPoints.values()].map((point, index) => ({ ...point, number: `${number}-${index + 1}` }));
    // 推奨基準の判断の点と同じ判定項目を持つ点には、その判断だけに当たる指摘は判断の点の番号で返すよう添える
    // (公的基準の点の重さで、推奨基準の判断だけの指摘を重くしない)
    for (const judgmentPoint of numbered.filter((point) => point.origin === '推奨基準の判断')) {
      for (const point of numbered.filter((item) => item.origin !== '推奨基準の判断' && item.items.some((id) => judgmentPoint.items.includes(id)))) {
        point.notes.push(`推奨基準の判断 [${judgmentPoint.number}] に当たることだけを指摘するときは、この点ではなく [${judgmentPoint.number}] の番号で返す`);
      }
    }
    groups.push({ number, name: group.名前, shownName: shownName(group), points: numbered });
  }
  return { groups, keptIds };
}

// 追加ルール(SR-LOCAL): 両方の回の最後のまとまり。重要度は層4 の上限の推奨。追記がなければ null
function localRulesGroup(localRules, number) {
  const local = (Array.isArray(localRules) ? localRules : []).map((rule) => String(rule?.text || '').trim()).filter(Boolean);
  if (!local.length) return null;
  return {
    number,
    name: '追加ルール',
    points: local.map((text, index) => ({
      number: `${number}-${index + 1}`,
      text,
      parts: [],
      conditions: [],
      notes: [],
      severity: 'should',
      items: ['SR-LOCAL'],
      ruleIds: ['SR-LOCAL'],
      layer: 4,
      label: '追加ルールに合わない記載',
      basis: text,
      source: { document: '追加ルール', section: '' },
      origin: '追加ルール',
    })),
  };
}

// 生成物の「指摘しないこと」は判定しない強さ(許容・参考・注意)の判定項目。注意は「指摘しない」ではなく読むときの注意なので分ける
// 両方の回の「指摘しないこと」を、どちらの回にも示す(以前、法規の回の「電話・面会の制限に具体的な言動は求めない」を
// 本文の回が守らなかった。許容の文なので、もう一方の回に示しても害がない)
// 推奨基準を使わないときも、指摘しないこと・読むときの注意は送る(指摘を出しすぎないための歯止めで、公的基準の点にも効くため。
// 電話・面会の制限の理由の書き方・自傷他害の記載・テンプレート由来の表記ゆれなど)。そのため表紙の条件でだけ外す
function collectNotFlagged(pass, data, ctx) {
  const { items } = ctx;
  const kept = ctx.keptForRestraint || ctx.kept;
  const sentEntries = [];
  // もう一方の回からは許容の文だけ(参考・注意の長い文は、その回だけに示す)
  const isAllowance = (entry) => (entry.判定項目 || []).every((id) => items.get(id)?.強さ === '許容');
  for (const entry of [...(pass.指摘しないこと || []), ...data.回.filter((item) => item.id !== pass.id).flatMap((item) => (item.指摘しないこと || []).filter(isAllowance))]) {
    if ((entry.判定項目 || []).some(kept) && !sentEntries.some((other) => other.文 === entry.文)) sentEntries.push(entry);
  }
  const isCaution = (entry) => (entry.判定項目 || []).some((id) => items.get(id)?.強さ === '注意');
  // 合格例の型(層5)の「合格例の型(参考)」の節は、層5 を廃止したので外した
  const doNotFlag = sentEntries.filter((entry) => !isCaution(entry)).map((entry) => entry.文);
  const cautions = sentEntries.filter(isCaution).map((entry) => entry.文);
  return { sentEntries, doNotFlag, cautions };
}

// 台帳の「施設が採用した判断」のうち、読み方だけを決めるもの(AI へは「このアプリが採用した読み方」として示す)(重要度を持たない)。点に残った判定項目の順に、続けて「指摘しないこと」に
// 示した判定項目のものを並べる
function collectReadings(keptIds, sentEntries, ctx) {
  const { items, kept, judgmentKept } = ctx;
  const readings = [];
  // 判断の条件で外したものは、どの判定項目から集めても送らない(もう一方の回の「指摘しないこと」から集める分も含む)
  const addReadings = (id) => {
    for (const judgment of items.get(id).施設が採用した判断 || []) {
      // 点に添える読み方は、その点の注に出す(buildPoint)。点が送られないときは読み方も送らない
      if (!judgment.重要度 && !judgment.点に添える && judgmentKept(judgment) && !readings.includes(judgment.文)) readings.push(judgment.文);
    }
  };
  for (const id of keptIds) addReadings(id);
  for (const entry of sentEntries) for (const id of (entry.判定項目 || []).filter(kept)) addReadings(id);
  return readings;
}

// 「指摘しないこと」は末尾の節に1回だけ示す(以前は電話・面会の制限の文を、電話・面会に触れるまとまりの点にも添えていた)
// 条件の異なる公的な照合と施設の照合は、同じ入院回の重複だけ確認先へ寄せる。
// 公的な点が残っていても全入院回へ適用できるとは限らないため、施設側の点は消さない。点の notes に足す
function addOverlapNotes(groups, items) {
  const allPoints = groups.flatMap((group) => group.points);
  for (const point of allPoints.filter((entry) => entry.origin !== '推奨基準の判断')) {
    for (const item of point.items.map((id) => items.get(id)).filter((entry) => entry?.重複時の確認先?.length)) {
      const targets = new Set(item.重複時の確認先);
      const owners = allPoints.filter((entry) => entry.origin !== '推奨基準の判断' && entry !== point && entry.items.some((id) => targets.has(id)));
      // 同じ点にまとまった判定項目の番号は1回だけ書き、条件はその点の判定項目のどれかに当たるとき(「または」)として並べる
      const references = owners.map((entry) => {
        const scopes = [...new Set(entry.items.filter((id) => targets.has(id)).map((id) => (items.get(id).条件 || []).map((condition) => condition.語).join('、')))];
        return scopes.length && scopes.every(Boolean) ? `[${entry.number}]（条件：${scopes.join(' または ')}）` : `[${entry.number}]`;
      });
      const scope = item.重複を避ける範囲 || 'この日付の照合';
      if (references.length) point.notes.push(`${scope}は、${references.join('・')} の条件に該当する同じ入院回では、その点の番号で返し、この点で重ねて指摘しない。この確認範囲について、それ以外の入院回はこの点で照合する。条件への該当や入院回の対応が不明な場合も照合は省略せず、判断できなければ確認できない旨を示し、不備とは断定しない。この点のほかの確認範囲は変更しない。`);
    }
  }
}

// 共通の確認: それを見ない部分に持つ判定項目が送る点に残っているものだけを示し、当てはまる点の番号を添える
// (外した判定項目の確認を送らない・確認をすべての分担の点にかけない)。
// 共通の確認が当たらない分担の点の文も、ここで書き換える
function buildCommonChecks(pass, groups, kept) {
  const sharedPoints = groups.flatMap((group) => group.points.filter((point) => point.origin === '両方の見ない部分'));
  const commonTargets = new Set();
  const commonChecks = (pass.共通の確認の判定項目 || (pass.共通の確認 || []).map((文) => ({ 文, 判定項目: null }))).map((entry) => {
    const owners = entry.判定項目 ? new Set(entry.判定項目.filter(kept)) : null;
    const targets = sharedPoints.filter((point) => (owners ? point.items.some((id) => owners.has(id)) : true)).map((point) => point.number);
    targets.forEach((number) => commonTargets.add(number));
    return targets.length ? `${entry.文}(当てはまる点: ${targets.join('、')})` : null;
  }).filter(Boolean);
  // 共通の確認が当たらない分担の点(本文の回の点など)では「共通の確認に加えて」と書かない。本文の回の分担の点は、記載チェックが
  // 本文で決まった語・書き方を探す確認の残りで、欄の照合でもないので、そう書く(固有名詞の記号の点は、小項目の文で記載チェックとの分担を言う)
  for (const point of sharedPoints.filter((entry) => !commonTargets.has(entry.number) && entry.parts.length)) {
    point.text = pass.id === 'clinical'
      ? '記載チェックは決まった語・書き方だけを探している(下の小項目のかぎかっこの語など)。次の点で、それ以外の書き方をレポートから確かめる:'
      : '記載チェックが確かめた欄を、次の点でレポートの内容と照らす:';
  }
  return commonChecks;
}

// 回ごとの計画を作る。返す形:
// { id, label, groups: [{ number, name, points: [{ number, text, parts, conditions, notes, severity, items, layer, label, basis, basisTexts?, displayed, source, origin }] }],
//   premises, readings, commonChecks, doNotFlag, cautions, excluded, periods, useRecommended }
// useRecommended: false なら推奨基準(層4)の判定項目と推奨基準の判断の点を送らない(追加ルールは送る)。外した推奨基準は excluded に入れない
// (excluded は表紙の条件で外したものの記録)
// parts は点の中の小項目(条件の違う判定項目・記載チェックが見ない部分ごと)で、[{ text, conditions }]
/**
 * @param {any} report
 * @param {{data?: any, localRules?: any[], ruleLabel?: ((ruleId: string) => string)|null, useRecommended?: boolean}} [options]
 */
function buildPassPlans(report, { data = loadPlanData(), localRules = [], ruleLabel = null, useRecommended = true } = {}) {
  const items = new Map(data.判定項目.map((item) => [item.id, item]));
  const { excluded, unknownCover, excludedBy } = evaluateItems(data, report);
  // 前提・判断(読み方)の条件(生成物の 条件。定義は ledger/tools/定義/条件.js の 前提の条件 と 定義/判断.js)
  const judgmentKept = (judgment) => !excludedBy(judgment.条件);
  const recommendedOff = (id) => !useRecommended && items.get(id)?.層 === RECOMMENDED_LAYER;
  const keptByCover = (id) => items.has(id) && !excluded.has(id);
  const kept = (id) => keptByCover(id) && !recommendedOff(id);
  const conditionsOf = (id) => displayConditions(items.get(id), unknownCover);
  const minorUnknown = (id) => (items.get(id).条件 || []).some((c) => c.型 === '未成年' && (unknownCover.get(id) || []).includes(c.語));
  const ctx = { items, kept, keptForRestraint: keptByCover, conditionsOf, minorUnknown, ruleLabel, useRecommended, judgmentKept };
  const periods = admissionPeriods(report);
  return data.回.map((pass) => {
    const { groups, keptIds } = buildGroups(pass, ctx);
    const localGroup = localRulesGroup(localRules, groups.length + 1);
    if (localGroup) groups.push(localGroup);
    const touches = (ids) => (ids || []).some((id) => keptIds.has(id));
    // 前提: 送る判定項目の言葉の意味・範囲を決めるもの
    // 前提の条件で当てはまらないと確かめたものも送らない
    const premises = (data.前提 || []).filter((premise) => touches(premise.判定項目) && !excludedBy(premise.条件)).map((premise) => premise.文);
    const { sentEntries, doNotFlag, cautions } = collectNotFlagged(pass, data, ctx);
    const readings = collectReadings(keptIds, sentEntries, ctx);
    addOverlapNotes(groups, items);
    const commonChecks = buildCommonChecks(pass, groups, kept);
    return {
      id: pass.id,
      label: pass.名前,
      groups,
      premises,
      readings,
      commonChecks,
      doNotFlag,
      cautions,
      periods,
      excluded: data.判定項目.filter((item) => item.回 === pass.id && excluded.has(item.id)).map((item) => ({ id: item.id, condition: excluded.get(item.id) })),
      useRecommended,
    };
  });
}

module.exports = {
  BODY_START_MARKERS,
  PLAN_PATH,
  STATUSES,
  admissionPeriods,
  buildPassPlans,
  evaluateCondition,
  evaluateItems,
  excludedItems,
  loadPlanData,
  physicianText,
  renderPassPlan,
  renderPeriods,
  BROAD_POINT_ITEMS,
  splitGroupName,
};
