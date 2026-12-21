'use strict';

// 本文の記載チェック(見出し・文字数・副病名・年の表記・様式の注書き・文の書き方)

const { DEFAULT_DEFINITION } = require('../docx/parse');
const { BODY_COUNT_RANGE, bodyCharacterCount, countCharacters } = require('../docx/reportfacts');
const { add, addAs, withBasis } = require('./issues');
const { maskLegalWording } = require('./legalreason');
const { excerpt, headingFor } = require('./quotes');
const { pageForQuotes, pageForSection, pagesForQuotes } = require('../docx/pages');
const { COVER_DATE_FIELDS } = require('../docx/sections');
const { bodySections, bodyParagraphs, maskQuotedPeriods, joinBrokenLines } = require('./bodytext');
const { noteExcerpt, remainingTemplateNotes } = require('../mask/templatenotes');

// 本文の見出しの順と必須の見出しは、様式の定義(templates/teigi_reiwa7-02.json の body.headings の並びと required)から作る
// (以前はここに同じ並びを直書きしていた)
const BODY_HEADINGS = require(/** @type {string} */ (DEFAULT_DEFINITION)).body.headings;
const BODY_ORDER = BODY_HEADINGS.map((heading) => heading.id);
const REQUIRED_BODY = new Set(BODY_HEADINGS.filter((heading) => heading.required).map((heading) => heading.id));

// 様式の斜字体の注書きが残っていないか(＜入院時の状況＞・＜入院後経過＞・【考察】)。
// 空の様式と比べ、注書きの段落と同じ文の斜字体の行を、解析が分けた本文の節ごとに見る(lib/mask/templatenotes.js。
// 書き出しの「注：」の行を消して続きだけを残した場合も見つける)。空の様式と比べられないときは、書き出しの「注：」の行の文だけを探す
const NOTE_SECTIONS = Object.freeze([
  { id: 'on_admission', head: '注：以下の内容を中心に記載すること' },
  { id: 'post_admission', head: '注：以下の内容を中心に記載すること' },
  { id: 'discussion', head: '注：記載は必須でない。' },
]);
const compactText = (text) => String(text || '').normalize('NFKC').replace(/\s+/g, '');

function checkTemplateNotes(report, sections, issues) {
  const compared = Boolean(report.diff?.blank);
  const remaining = compared ? remainingTemplateNotes(report, NOTE_SECTIONS.map((section) => section.id)) : new Map();
  for (const { id, head } of NOTE_SECTIONS) {
    const first = compared
      ? remaining.get(id)?.first
      : (compactText(sections[id]?.text).includes(compactText(head)) ? head : undefined);
    if (!first) continue;
    // 引用は残った注書きの行そのもの(様式の文)で、Word のコメントをその段落に付ける。
    // 医師が同じ文を斜字体でなく写した段落が節の中にあると引用だけでは付け先が決まらないので、段落も名指す(anchor_ids)
    const firstId = remaining.get(id)?.firstId;
    const firstPage = (report.document?.paragraphs || []).find((paragraph) => paragraph.id === firstId)?.page;
    const page = Number.isInteger(firstPage) ? firstPage : pageForQuotes(report, [first], `body.${id}`);
    add(issues, 'CL-TEMPLATE-NOTE-REMAINS', `body.${id}`, `${headingFor(report, id)}に、様式の斜字体の注書き（「${noteExcerpt(first)}」）が残っています。`, '見出しの下にある斜字体の注書きを、すべて削除してください。', compared ? [first] : [], page ?? undefined);
    if (firstId) issues[issues.length - 1].anchor_ids = [firstId];
    withBasis(issues, '「＜入院時の状況＞」、「＜入院後経過＞」、「【考察】」の項目にあらかじめ記載されている斜字体による注書き部分は削除しているか', { document: '提出前チェックリスト', section: '【本文】の部分' });
  }
}

// 和暦だけの年(記述上の配慮 2(1)キ「西暦を原則とする」)。AI へ送る文では和暦も相対年(X年)になり AI には見えないので、ここで見る。
// 見るのは、表紙の日付の欄の原文・関係法規欄の自由記載(医師が書いた部分)・本文の見出しごとの文。表紙の日付の欄は
// 医師の記入が数字ごとに分かれ、「年」が入らないため、欄の原文で見る。
// 必須で出すので、和暦と分かる形だけを当て、迷う形は当てない:
// - 前後(同じ文の中の近く)に4桁の数(西暦の年)があれば、西暦と並べた書き方とみなす(「2015年4月1日（平成27年4月1日）」
//   「平成27年4月（2015年4月）」「2015（平成27）年」。月日まで並べた形も、区切りが括弧でない形も含む)
// - 法令の番号(「昭和25年法律第123号」「昭和63年厚生省告示第130号」)は出来事の年でないので当てない
// - 略号(H27年・R2年)は当てない(「HDS-R 2年前」「S1年生」と見分けられないため)
const ERA_YEAR = /(?:昭和|平成|令和)[ \t　]*(?:[0-9０-９]{1,2}|元)[ \t　]*年/g;
const WESTERN_YEAR = /[12１２][0-9０-９]{3}/;
const LAW_NUMBER = /^[^。、\n]{0,10}第[0-9０-９〇一二三四五六七八九十百千]+号/;
const ERA_CONTEXT = 14;

function eraYearHits(text) {
  const source = String(text || '');
  const hits = [];
  for (const match of source.matchAll(ERA_YEAR)) {
    const end = match.index + match[0].length;
    const before = source.slice(Math.max(0, match.index - ERA_CONTEXT), match.index).split(/[。\n]/).pop() || '';
    const after = source.slice(end, end + ERA_CONTEXT).split(/[。\n]/)[0];
    if (WESTERN_YEAR.test(before) || WESTERN_YEAR.test(after)) continue;
    if (LAW_NUMBER.test(source.slice(end))) continue;
    hits.push({ index: match.index, length: match[0].length });
  }
  return hits;
}

function checkEraYears(report, sections, issues) {
  const sources = [
    ...COVER_DATE_FIELDS.map(([key]) => ({ text: report.cover?.[key]?.raw, section: `cover.${key}` })),
    ...(report.legal || []).filter((section) => section?.present).flatMap((section) => (section.rows || []).map((row) => ({ text: row.free_text, section: section.id }))),
    ...BODY_ORDER.map((id) => ({ text: sections[id]?.text, section: `body.${id}` })),
  ];
  const quotes = [];
  const pages = [];
  const hitSections = new Set();
  for (const { text, section } of sources) {
    for (const hit of eraYearHits(text)) {
      hitSections.add(section);
      if (quotes.length >= 3) continue;
      quotes.push(excerpt(String(text), hit.index, hit.length, 14));
      pages.push(pageForSection(report, section));
    }
  }
  if (!hitSections.size) return;
  // 1つの欄だけならその欄、2つ以上なら文書全体の指摘にする
  const sectionId = hitSections.size === 1 ? [...hitSections][0] : 'document';
  add(issues, 'KH-YEAR-FORMAT', sectionId, '和暦だけで表記した年があります。', '「2015年」のように、西暦に修正してください。', quotes, pages);
  withBasis(issues, '年の表記については、西暦を原則とし、「Ｘ年」などとせずに実際の年を記載すること。', { document: '記述上の配慮', section: 'レポートとしての留意事項' });
}

function checkBodyWriting(report, issues) {
  const known = new Set([...(report.definition?.body?.headings || []).map((heading) => heading.marker), '【本文】'].map((marker) => String(marker).normalize('NFKC').replace(/\s+/g, '')));
  const paragraphs = bodyParagraphs(report);
  // 様式の柱立てにない【】・＜＞の見出し(J-R02-014-3)
  const extra = [...new Set(paragraphs.map((line) => line.normalize('NFKC').match(/^([【<][^】>]{1,20}[】>])/)?.[1]).filter(Boolean).map((marker) => String(marker).replace(/\s+/g, '')).filter((marker) => !known.has(marker)))];
  if (extra.length) {
    add(issues, 'KH-BODY-EXTRA-HEADING', 'body', `本文に、様式にない見出しがあります（${extra.slice(0, 3).join('、')}）。`, 'その見出しを削除し、内容を様式にある見出しの下に移してください。', extra.slice(0, 3), pagesForQuotes(report, extra.slice(0, 3), 'body'));
    withBasis(issues, '本文の記載に当たっては、様式の柱立てを順守し、必要な事項はすべてこの中で記載すること、これ以外の項目を追加することは慎むこと（追加した場合、余事記載として評価対象外（又は不適切な記載の評価）となる場合がある。）。', { document: '記述上の配慮', section: 'レポートとしての留意事項' });
  }
  // 推奨基準: 一文は長くても120字まで(J-R04-022-1。以前は100字)。1文ごとに改行して句点を付けない書き方もあるので、改行と句点の
  // どちらも文の切れ目とする。括弧の中の句点では切らない。見出しの行は除く。
  // 告示の理由の文言の目印を含む文は除く(目印の語を臨床の記述に使った文も除かれる)
  // 文の途中で改行した一続きの文(行が読点・助詞で終わる)は、次の行とつないで1文として数える
  // (以前は AI に頼んでいたが、記載チェックで完結させた)。句点も改行もなく続けた文は見ない
  const sentences = bodySections(report).flatMap((lines) => {
    const text = joinBrokenLines(lines).filter((line) => !/^[【<＜]/.test(line.normalize('NFKC'))).join('\n');
    return (maskQuotedPeriods(text) ?? text).split('\n');
  }).flatMap((line) => maskLegalWording(line).split(/(?<=。)/))
    .map((sentence) => sentence.trim()).filter((sentence) => sentence && !sentence.includes('〓'));
  const long = sentences.filter((sentence) => countCharacters(sentence) > 120);
  if (long.length) {
    const shownLong = long.slice(0, 3).map((sentence) => `${sentence.slice(0, 30)}…`);
    add(issues, 'SR-SENTENCE-LONG', 'body', `本文に、120字を超える文が${long.length}つあります。`, '1文が120字以内になるよう、文を分けてください。', shownLong, pagesForQuotes(report, shownLong, 'body'));
    withBasis(issues, '本文の一文は120字以内とし、長い文は分ける。', { document: '推奨基準', section: '文の書き方' });
  }
}

function checkBody(report, issues) {
  const sections = report.body.sections;
  for (const id of REQUIRED_BODY) if (!sections[id]?.present) add(issues, 'CL-BODY-HEADING-MISSING', `body.${id}`, `様式の見出し「${headingFor(report, id)}」がありません。`, 'この見出しを、元の様式どおりに戻してください。');
  const observed = report.body.order.filter((id) => BODY_ORDER.includes(id));
  const numeric = observed.map((id) => BODY_ORDER.indexOf(id));
  if (numeric.some((value, index) => index && value < numeric[index - 1])) add(issues, 'CL-BODY-HEADING-ORDER', 'body', '本文の見出しの順序が、様式と一致しません。', '見出しを様式の順に並べ替えてください。');

  const secondaryDiagnoses = [
    ['admission_secondary_diagnosis', '入院時診断名'],
    ['final_secondary_diagnosis', '最終診断名'],
  ];
  for (const [key, label] of secondaryDiagnoses) {
    // parseReport を通したレポートだけを対象にし、既存の最小テストデータとの互換性を保つ。
    if (!Object.hasOwn(report.body, key)) continue;
    const field = report.body[key];
    if (field?.label_present === false) {
      add(
        issues,
        'CL-BODY-SECONDARY-DIAGNOSIS-BLANK',
        `body.${key.replace('_secondary', '')}`,
        `本文冒頭の「${label}」に「副病名：」の項目名が見つからないため、副病名欄を読み取れません。`,
        '「副病名：」を元の様式どおりに戻し、副病名がない場合は「なし」と記載してください。',
      );
      continue;
    }
    if (String(field?.value || '').trim()) continue;
    add(
      issues,
      'CL-BODY-SECONDARY-DIAGNOSIS-BLANK',
      `body.${key.replace('_secondary', '')}`,
      `本文冒頭の「${label}」の副病名が記載されていないか、読み取れません。`,
      '副病名がない場合は、副病名欄に「なし」と記載してください。',
    );
  }

  // 公式計数規則(記述上の配慮 令和7年1月31日改正 2(1)エ): 半角も1文字、スペース除外、
  // 見出し<入院時の状況>=8字・<入院後経過>=7字・【考察】=4字を文字数に含める(lib/docx/reportfacts.js)
  const actual = bodyCharacterCount(report);
  const { min, max } = BODY_COUNT_RANGE;
  // 数は画面の文字数の欄と同じく桁区切りで書く。数え方の決まりは長いので、指摘の文に入れず画面の「根拠・詳細」に置く
  // (Word のコメントは短い文だけになる)
  const n = (value) => value.toLocaleString('ja-JP');
  const COUNT_BASIS = '数え方：＜入院時の状況＞・＜入院後経過＞・【考察】の字数の合計。見出し（8字・7字・4字）を含め、半角も1字と数え、空白は数えない。';
  const withCountBasis = () => withBasis(issues, COUNT_BASIS);
  if (actual < min || actual > max) {
    add(issues, 'CL-BODY-CHAR-COUNT', 'body', actual < min ? `本文の文字数（${n(actual)}字）が、下限の${n(min)}字に${n(min - actual)}字足りません。` : `本文の文字数（${n(actual)}字）が、上限の${n(max)}字を${n(actual - max)}字超えています。`, `＜入院時の状況＞・＜入院後経過＞・【考察】の合計を、${n(min)}〜${n(max)}字に調整してください。`);
    withCountBasis();
  }
  const declared = report.body.declared_count.value;
  // 実測と1字でも違えば推奨(実測の数を書き写せば済み、幅を決めて許すと「どこまで直すか」を使う人に判断させることになる)。
  // 未記入は必須
  if (declared !== null && declared !== actual) {
    addAs(issues, 'CL-BODY-DECLARED-COUNT', 'should', 'body.character_count', `文字数欄の記載（${n(declared)}字）が、実際の文字数（${n(actual)}字）と一致しません。`, `文字数欄を、実際の文字数の${n(actual)}字に修正してください。`);
    withCountBasis();
  } else if (declared === null) {
    addAs(issues, 'CL-BODY-DECLARED-COUNT', 'must', 'body.character_count', '本文の文字数欄が記載されていないか、読み取れません。', `文字数欄に、実際の文字数の${n(actual)}字を記載してください。`);
    withCountBasis();
  }

  // 年表記(記述上の配慮 2(1)キ): 西暦を原則とし「X年」等の伏せ字表記は用いない
  // 本文の見出しすべて(主訴〜既往歴を含む)を見る。AI へ送る文では医師が書いた年も「X年」の形の相対年に置き換わり、
  // 医師が自分で書いた「X年」と見分けられないため、ここで確かめる
  // 見出しの文は改行でつなぐ(前の見出しの終わりの記号と次の見出しの「年」をつなげて読まないため)
  const bodyTexts = BODY_ORDER.map((id) => ({ id, text: sections[id]?.text || '' }));
  const bodyAll = bodyTexts.map((section) => section.text).join('\n');
  // 基準は禁止(実際の年を書く)で、伏せた年の形ははっきりしているので必須。
  // 「X年」の形(全角の「Ｘ－１年」「Ｘ＋１年」、「20XX年」「平成X年」を含む。「X線」は「年」が続かないので当たらない)と、
  // 「X年」以外の伏せ方(「某年」、印だけの年「●年」「〇〇年」、西暦の一部を印にした「19xx年」「20**年」)も見る。
  // AI へ送る文では医師が書いた年も相対年になるので、伏せ方は AI でなくここで見る。
  // 印の年は、後ろに年の続きとして書く字(月・頃・助詞・度・読点・括弧の閉じ・季節など)が続くときだけ当てる
  // (「年齢」「年金」「年次」「年表」の前の箇条書きの印、伏せた年数「〇年目」「〇年生」は年でない)。
  // 「?」「*」「×」は文の記号にも使うので、2つ以上並ぶか元号の後ろのときだけ。
  // 漢数字の年の〇(「二〇一五年」)は印でない。西暦の一部を印にした形は、4桁のどこかに印があるもの(「20●5年」「201x年」。
  // 「HDS-R 2*年」は4桁にならないので当てない)
  const MARK = '[●○◯〇□■△▲]';
  const WEAK_MARK = '[×✕＊*?？]';
  const DIGIT_MARK = '[xｘ*＊●○◯〇×?？]';
  const YEAR_AFTER = `(?=[ \\t　]*(?:[0-9０-９]|${DIGIT_MARK}|[□■△▲]|月|頃|ごろ|ころ|に|の|から|まで|より|は|も|と|で|が|を|度|初|春|夏|秋|冬|前半|後半|前後|中旬|中|以|当|第|頭|末(?!年)|生まれ|[、，,。．.）)」〜～~\\-－/／（(［〔]|$))`;
  const YEAR_MASK = new RegExp('(?:[XＸ][-−ー―+±－＋]?[0-9０-９]*年|某年'
    + `|(?<![0-9０-９一二三四五六七八九十百千〇])(?:${MARK}[●○◯〇□■△▲×✕＊*?？]{0,3}|${WEAK_MARK}{2,4}|(?<=(?:昭和|平成|令和|[HSRＨＳＲ])[ \\t　]*)${WEAK_MARK}{1,2})年${YEAR_AFTER}`
    + `|(?<![0-9０-９])[12１２](?![0-9０-９]{3})(?:[0-9０-９]|${DIGIT_MARK}){3}年${YEAR_AFTER})`, 'gm');
  if (new RegExp(YEAR_MASK.source).test(bodyAll)) {
    // 引用は本文の見出しの文から取る(医師の範囲の全体で探すと、関係法規欄の日付の印「〇年〇月〇日」を引くため)
    const quotes = [];
    const pages = [];
    for (const { id, text } of bodyTexts) {
      for (const match of text.matchAll(YEAR_MASK)) {
        if (quotes.length >= 3) break;
        // 同じ文の2つ目の当たりは、前の引用に入っていれば重ねない
        const quote = excerpt(text, match.index, match[0].length, 14).trim();
        if (quotes.some((known) => known.includes(quote) || quote.includes(known))) continue;
        quotes.push(quote);
        pages.push(pageForSection(report, `body.${id}`));
      }
    }
    add(issues, 'KH-YEAR-NOTATION', 'body', '「X年」「某年」など、具体的な年を伏せた表記があります。', '伏せた年を、実際の年（西暦）に修正してください。', quotes, pages);
    withBasis(issues, '年の表記については、西暦を原則とし、「Ｘ年」などとせずに実際の年を記載すること。', { document: '記述上の配慮', section: 'レポートとしての留意事項' });
  }

  checkEraYears(report, sections, issues);

  checkTemplateNotes(report, sections, issues);

  // 本文冒頭の「患者の性別」チェックボックスの記入確認。出典に記入を求める文はなく(様式に欄があるだけ)、
  // 推奨基準として持つ。チェック記号の読み違いで必須を出さないため
  // 欄の行の取り出しと印の読み取りは lib/docx/parse.js の extractPatientGender
  const gender = report.body.patient_gender;
  if (gender?.present && !gender.checked) add(issues, 'CL-GENDER-UNCHECKED', 'body', '本文の「患者の性別」に、男性・女性のどちらのチェックも見つかりません。', '男性・女性のどちらか一方にチェックしてください。');

  // 【既往歴】の精神疾患記載は AI 添削(本文パス)が担当する(記載チェックから
  // 移した。基準は推奨基準(rubrics/04_施設ルール.md)、固定ID SR-PAST-HISTORY-PSYCHIATRIC)
}

module.exports = { checkBodyWriting, checkBody };
