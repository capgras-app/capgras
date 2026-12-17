'use strict';

// AI の出力の形(JSON Schema)。どの実行方式にも共通。
// Codex CLI では lib/ai/ai.js がこれをファイルに書いて --output-schema に渡す。指示文の出力の例(prompts/出力形式.md)と
// 項目がそろっていることは tests/ai/prompt_templates.test.js が確かめる。出力を findings・groups に分けるのは lib/ai/aivalidate.js の splitAiOutput

// 注意: 構造化出力(Codex の --output-schema)では、additionalProperties: false のオブジェクトは
// properties の全キーを required に列挙しなければならない。1つでも欠けると
// invalid_json_schema (400) になり CLI が異常終了する。省略可能にしたい項目も required に入れ、
// 「該当なしは空配列」で表現すること。tests/ai/ai.test.js がこの不変条件を検査する。
const FINDINGS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['groups', 'findings'],
  properties: {
    // 送ったまとまりごとに判定を1つ返させる(問題あり/問題なし/該当しない/判断できない)。
    // 判断できない・該当しないの理由は reason に書かせる(それ以外は空文字)。検証は lib/ai/aivalidate.js の validateAiReview。
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['group', 'status', 'reason'],
        properties: {
          group: { type: 'integer' },
          status: { type: 'string', enum: ['問題あり', '問題なし', '該当しない', '判断できない'] },
          reason: { type: 'string' },
        },
      },
    },
    // 指摘は点の番号(「まとまり-点」)で返させる。重要度はアプリが点から決め、severity は AI の見立てとして残すだけ。
    // also_points は、同じ1つの欠陥がほかのまとまりの点にも当たるときにその番号を並べる(なければ空配列)
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['point', 'also_points', 'section_id', 'severity', 'message', 'suggestion', 'quote'],
        properties: {
          point: { type: 'string' },
          also_points: { type: 'array', items: { type: 'string' } },
          section_id: { type: 'string' },
          severity: { type: 'string', enum: ['must', 'should', 'info'] },
          message: { type: 'string' },
          suggestion: { type: 'string' },
          quote: { type: 'string' },
        },
      },
    },
  },
};

module.exports = { FINDINGS_SCHEMA };
