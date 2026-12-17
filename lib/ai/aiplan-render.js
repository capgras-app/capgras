'use strict';

// AI へ示す「確かめる点」の文の組み立て。
// lib/ai/aiplan.js の buildPassPlans が作った回ごとの計画を、指示文に差し込む文にする。

// AI へ示す点の文の書き方をそろえる: 頭に残った出典の項目番号(「① 」「3. 」)は表紙の欄の番号(②・⑥ など)と紛らわしいので外し、
// 一部の点にだけ残った出典の太字(**…**)も外す。出典の文そのもの(生成物・根拠の文)は変えない
function displayText(text) {
  return String(text).replace(/\*\*/g, '').replace(/^(?:[①-⑳]|\d+\.)\s+/, '');
}

// ⑥の回ごとの時期の文(AI へ示す)
function renderPeriods(periods) {
  // ⑥を読み切れないときは、本文の年(相対年・伏せ字)から時期を決めさせない(境の日と相対年の対応は送らない)
  if (!periods) return '- ⑥の入院形態の回: 表紙から読み取れなかった(時期の条件は表紙で決められなかった。本文に書かれた年からは決めず、時期の条件で当てはまるかが決まる点は `判断できない` にする)';
  return ['- ⑥の入院形態の回(時期の条件は、その判定に関わる入院形態の回で決める):',
    ...periods.map((row) => `  - ${row.number}回目 ${row.type}: ${row.marks.map((mark) => `${mark.label} ${mark.value}`).join('、')}`)].join('\n');
}

// AI へ示す「確かめる点」の文。重要度は示さない(アプリが決めるため)
function renderPassPlan(plan) {
  const lines = [];
  if (plan.premises.length) {
    lines.push('## 前提(各点の言葉の意味・範囲)', ...plan.premises.map((text) => `- ${text}`), '');
  }
  if (plan.readings.length) {
    lines.push('## このアプリが採用した読み方', ...plan.readings.map((text) => `- ${text}`), '');
  }
  if (plan.commonChecks.length) {
    lines.push('## 共通の確認(「記載チェックが確かめた欄を…照らす」点で、あわせて確かめること)', ...plan.commonChecks.map((text) => `- ${text}`), '');
  }
  for (const group of plan.groups) {
    lines.push(`## まとまり ${group.number}: ${String(group.name).replace(/:\s*$/, '')}`);
    for (const point of group.points) {
      // 追加ルールは利用者が書いた文なので、頭の丸数字(表紙の欄の番号など)も太字もそのまま送る
      const shown = (text) => (point.origin === '追加ルール' ? text : displayText(text));
      lines.push(`- [${point.number}] ${shown(point.text)}`);
      if (point.conditions.length) lines.push(`  - 当てはまるとき: ${point.conditions.join('／')}`);
      for (const part of point.parts || []) {
        lines.push(`  - ${shown(part.text)}${part.conditions.length ? `(当てはまるとき: ${part.conditions.join('／')})` : ''}`);
      }
      for (const note of point.notes || []) lines.push(`  - ${note}`);
    }
    lines.push('');
  }
  if (plan.cautions?.length) {
    lines.push('## 読むときの注意', ...plan.cautions.map((text) => `- ${text}`), '');
  }
  if (plan.doNotFlag.length) {
    lines.push('## 指摘しないこと', ...plan.doNotFlag.map((text) => `- ${text}`), '');
  }
  return lines.join('\n').trim();
}

module.exports = { renderPassPlan, renderPeriods };
