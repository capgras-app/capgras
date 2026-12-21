'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { APP_NAME } = require('../shared/app-name');

function contentHash(text) {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

// 原文かAI生成物が変わったら古い印を出さない。配布先では台帳を読まない。
async function attachCoverage(entries, dir) {
  let data;
  try {
    const [coverage, plan] = await Promise.all([
      fs.readFile(path.join(dir, '評価基準の対応.json'), 'utf8'),
      fs.readFile(path.join(dir, 'AI添削の判定項目.json'), 'utf8'),
    ]);
    data = JSON.parse(coverage);
    if (![1, 2, 3, 4, 5].includes(data.version) || data.planHash !== contentHash(JSON.stringify(JSON.parse(plan)))) data = null;
  } catch { data = null; }
  return entries.map((entry) => {
    const file = data?.files?.[entry.name];
    return { ...entry, coverage: file?.hash === contentHash(entry.content) ? file.rows : null };
  });
}
// 閲覧の行は3種類のどれかに限る(取り違えた印を画面に出さない):
// 確認する行(担当がある)・確認しない行(担当がなく、台帳で対象外と分かる)・対応未確認の行(担当がなく、台帳に記録がない)
function validViewRow(row) {
  const coverage = row?.coverage;
  if (!coverage || !Array.isArray(coverage.checks)) return false;
  if (coverage.checks.length > 0) return !('notChecked' in coverage);
  if (coverage.notChecked === true) return coverage.unmapped === false;
  return !('notChecked' in coverage) && coverage.unmapped === true;
}

async function listRubricSources(entries, dir) {
  let data;
  let plan;
  try {
    [data, plan] = await Promise.all([
      fs.readFile(path.join(dir, '評価基準の対応.json'), 'utf8').then(JSON.parse),
      fs.readFile(path.join(dir, 'AI添削の判定項目.json'), 'utf8').then(JSON.parse),
    ]);
    // 出典は7分類(公的な資料6つと推奨基準)。合格例の型は廃止した(以前は8分類)
    if (data.version !== 5 || !Array.isArray(data.sources) || data.sources.length !== 7) throw new Error('SOURCE_VIEWS_INVALID');
    const fullSources = data.sources.filter((x) => x.sections);
    if (fullSources.length !== 6 || !fullSources.every((x) => x.complete && Array.isArray(x.sections)
      && Array.isArray(x.viewSections) && x.viewSections.every(validViewRow)
      && x.sections.map((s) => s.text).join('').length === x.fullTextLength
      && contentHash(x.sections.map((s) => s.text).join('')) === x.fullTextHash)) throw new Error('SOURCE_TEXT_INCOMPLETE');
  } catch {
    throw Object.assign(new Error('SOURCE_VIEWS_UNAVAILABLE'), { status: 503,
      publicMessage: `評価基準を読み込めませんでした。${APP_NAME}をインストールし直してください。` });
  }
  const current = new Map(entries.map((entry) => [entry.name, entry]));
  const valid = data.planHash === contentHash(JSON.stringify(plan))
    && Object.entries(data.files).every(([name, file]) => current.has(name) && file.hash === contentHash(current.get(name).content));
  return data.sources.map((entry) => {
    if (entry.sections) {
      const { sections, checkedSections, viewSections, formFields, ...metadata } = entry;
      return { ...metadata, coverage: valid,
        // 様式3-1 の表紙の早見表も、対応を確かめられないときは担当の札を出さない
        ...(Array.isArray(formFields) ? { formFields: formFields.map((field) => ({ ...field, methods: valid ? field.methods : null })) } : {}),
        // 確認しない行も、対応を確かめられないときは古い印を出さない
        sections: viewSections.map((section) => ({ ...section, coverage: valid ? section.coverage : null })) };
    }
    return { ...entry, content: current.get(entry.name)?.content || entry.content, coverage: valid ? entry.coverage : null };
  });
}
module.exports = { contentHash, attachCoverage, listRubricSources };
