'use strict';

// AI 添削に使うモデルの選び方。ChatGPT のプラン(siwc.js)と Codex CLI(codex-cli.js)で共通。
// モデルは新しい版が出るたびに入れ替わるので、名前はここにだけ書く。

const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:[\]-]+$/;

// ChatGPT のプランでは、使えるモデルの一覧にある同じ系統の最も新しい版を先に試す(latestFirst)。
// 新しい版が出るたびに配り直さずに済むようにするため。
// 下の候補は、一覧を取れないとき・最新版を使えなかったとき・一覧を取れない Codex CLI の方式で使う。
// 前のものを使えなければ次を試す。合成データで添削の質と出力の形(JSON Schema)を確かめた版を置く。
const PREFERRED_MODELS = Object.freeze(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra']);

// 一覧から選ぶ系統。ChatGPT のプランで先に試す最新版と、候補がどれも使えなくなったときの選び直しに使う。
// 別の系統は、利用枠の減り方と指摘の質が違うため後回しにする。
const MODEL_FAMILY = 'astra';

function isModelName(value) {
  return typeof value === 'string' && MODEL_NAME_PATTERN.test(value);
}

// 環境変数で指定されたモデルがあれば、候補の代わりにそれを試す(測定などで特定のモデルを使うため)。
// 使えなければ方式ごとのやり直しに進み、使ったモデル名とやり直しの知らせが結果に残る
function modelCandidates(override, base = PREFERRED_MODELS) {
  return isModelName(override) ? [override] : [...base];
}

// 「gpt-6.2-astra」→ [6, 2]。系統が違えば null。数として正しく比べられるよう、各成分は4桁まで
function familyVersion(slug, family = MODEL_FAMILY) {
  const match = /^gpt-(\d{1,4}(?:\.\d{1,4})*)-([a-z]+)$/.exec(slug);
  return match && match[2] === family ? match[1].split('.').map(Number) : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function usableSlugs(slugs, tried = []) {
  return (Array.isArray(slugs) ? slugs : []).filter((slug) => isModelName(slug) && !tried.includes(slug));
}

// 一覧の中で、同じ系統の最も新しい版。なければ null
function newestFamilyModel(slugs, tried = []) {
  const newest = usableSlugs(slugs, tried)
    .map((slug) => ({ slug, version: familyVersion(slug) }))
    .filter((item) => item.version)
    .sort((a, b) => compareVersions(b.version, a.version))[0];
  return newest?.slug || null;
}

// 試す順: 一覧にある同じ系統の最も新しい版(候補の先頭より新しいときだけ) → 候補の並び。一覧を取れなければ候補の並びだけ。
// 候補の先頭より古い版を先にしないのは、候補が一覧に出ていなくても使えることがあるため
function latestFirst(slugs) {
  const newest = newestFamilyModel(slugs);
  const newestVersion = newest && familyVersion(newest);
  const topVersion = familyVersion(PREFERRED_MODELS[0]);
  const newer = newestVersion && (!topVersion || compareVersions(newestVersion, topVersion) > 0);
  return newer ? [newest, ...PREFERRED_MODELS] : [...PREFERRED_MODELS];
}

// どの候補も使えなかったとき、使えるモデルの一覧(slug の配列)から1つ選ぶ。tried は使えなかったモデル。
// 候補の順 → 同じ系統の最も新しい版 → 一覧の最初、の順に探す。
function chooseListedModel(slugs, tried = []) {
  const available = usableSlugs(slugs, tried);
  return PREFERRED_MODELS.find((model) => available.includes(model))
    || newestFamilyModel(available)
    || available[0] || null;
}

module.exports = {
  MODEL_NAME_PATTERN, PREFERRED_MODELS, MODEL_FAMILY,
  isModelName, modelCandidates, familyVersion, newestFamilyModel, latestFirst, chooseListedModel,
};
