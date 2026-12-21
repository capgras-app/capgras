'use strict';

const crypto = require('node:crypto');

// 入力本文は保存せず、同じバイト列に対する各パスの最新の成功結果を保持する。
// 記録はサーバー起動中だけ有効。同じファイルの再添削では以前の許可を失効させる。
// ただし AI を呼んでいる途中の記録は消さない。別のタブや窓で同じファイルを添削し直したとき、
// 先の画面が使用量を払った結果まで保存できなくなるため(同じ画面は添削中に再添削を始められない)。
function createExportGate() {
  const reviews = new Map();
  // 再添削で失効させた ID。保存を断るとき「結果が見つからない」ではなく、別の画面で添削し直したためと伝える
  const superseded = new Set();
  const SUPERSEDED_LIMIT = 256;
  const ALL_PASSES = Symbol('all');
  const digest = (input) => crypto.createHash('sha256').update(input).digest('hex');
  function denied(code, message) {
    return Object.assign(new Error(code), { code, status: 409, publicMessage: message });
  }
  function get(id, input) {
    const record = typeof id === 'string' ? reviews.get(id) : null;
    if (!record && superseded.has(id)) {
      throw denied('AI_REVIEW_SUPERSEDED', 'ほかの画面で同じファイルのAI添削をやり直したため、この画面の結果は保存できません。やり直したほうの画面で保存してください。');
    }
    if (!record || record.hash !== digest(input)) {
      throw denied('AI_REVIEW_REQUIRED', 'このファイルのAI添削の結果が見つかりません。AI添削を実行してから保存してください。');
    }
    return record;
  }
  return {
    create(input) {
      const hash = digest(input);
      for (const [id, record] of reviews) {
        if (record.hash !== hash || record.running.size) continue;
        reviews.delete(id);
        superseded.add(id);
        if (superseded.size > SUPERSEDED_LIMIT) superseded.delete(superseded.values().next().value);
      }
      // 放置された画面によって記録が増え続けないよう、実行中でない古い記録から除く。
      if (reviews.size >= 128) {
        const oldest = [...reviews].find(([, record]) => record.running.size === 0);
        if (!oldest) throw denied('AI_REVIEW_BUSY', '同時に実行しているAI添削が多すぎます。実行中の添削が終わったら、もう一度実行してください。');
        reviews.delete(oldest[0]);
      }
      const id = crypto.randomBytes(32).toString('hex');
      reviews.set(id, { hash, running: new Set(), passes: new Map(), revision: 0 });
      return id;
    },
    begin(id, input, passId = null) {
      const record = get(id, input);
      const key = passId || ALL_PASSES;
      if (record.running.has(ALL_PASSES) || record.running.has(key) || (!passId && record.running.size)) {
        throw denied('AI_REVIEW_IN_PROGRESS', '前のAI添削の処理がまだ終わっていません。少し待ってから、もう一度実行してください。');
      }
      // 全工程の再実行は全結果、単一工程の再試行はその工程の古い結果を取り消す。
      if (passId) record.passes.delete(passId);
      else record.passes.clear();
      record.revision += 1;
      record.running.add(key);
      let finished = false;
      return (results = []) => {
        if (finished) return;
        finished = true;
        record.running.delete(key);
        for (const result of results) record.passes.set(result.id, structuredClone(result.findings));
      };
    },
    getResults(id, input) {
      const record = get(id, input);
      if (record.running.size) throw denied('AI_REVIEW_IN_PROGRESS', 'AI添削の処理中は保存できません。処理が終わってから、もう一度保存してください。');
      if (!record.passes.size) throw denied('AI_REVIEW_REQUIRED', 'AI添削の結果がまだありません。AI添削を実行してから保存してください。');
      return { revision: record.revision, findings: structuredClone([...record.passes.values()].flat()) };
    },
    assertCurrent(id, input, revision) {
      const current = this.getResults(id, input);
      if (current.revision !== revision) throw denied('AI_REVIEW_CHANGED', '保存の途中でAI添削の結果が変わりました。新しい結果を確認してから、もう一度保存してください。');
    },
  };
}

module.exports = { createExportGate };
