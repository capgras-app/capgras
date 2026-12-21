'use strict';

// 続柄の書き方の記載チェック(同意者の続柄の食い違い・同じ続柄の書き方の揺れ)。
// 続柄の語の読み方は lib/mask/maskkinship.js の句の読み方(「夫の母」を句ごと1つの鍵にする)を使う。AI へは性別と生まれ順を消した
// 区分の記号で送るので、同じ続柄の書き方の違い(「母」と「母親」)は AI には見えない。同意者の続柄の語の違い(「母」と「父」)は
// AI にも違う番号として見えるが、実際の語を読めるここで確かめ、AI は記載チェックが見ない形だけを見る(同じ食い違いを2か所で言わないため)

const { PREFIX_KEYS, collectKinshipOperations } = require('../mask/maskkinship');
const { admissionTypeOf } = require('../docx/reportfacts');
const { add } = require('./issues');
const { bodySectionEntries } = require('./bodytext');
const { namedLegalRow, questionRef } = require('./legalrows');
const { excerpt } = require('./quotes');
const { pageForUnit, pagesForQuotes } = require('../docx/pages');

// 1字の続柄を「お」と敬称で挟んだ語(「お母さん」「お兄ちゃん」)は、1字の語と別の書き方として数える
const HONORIFIC_AFTER = /^(?:さん|さま|様|ちゃん)/u;
// かぎかっこ・二重かぎかっこ・引用符の中(発言の引用)は患者・家族の言葉なので数えない
const QUOTED = /「[^「」]*」|『[^『』]*』|“[^“”]*”/gu;

// 行をまたぐ引用は、閉じ忘れの括弧が遠くの閉じ括弧と組にならないよう、この字数までにする
const QUOTE_ACROSS_LINES = 300;

function quotedSpans(text) {
  return [...text.matchAll(QUOTED)]
    .filter((match) => !match[0].includes('\n') || match[0].length <= QUOTE_ACROSS_LINES)
    .map((match) => [/** @type {number} */ (match.index), /** @type {number} */ (match.index) + match[0].length]);
}
// 並んだ行(段落)ごとの引用の範囲。会話文の途中で改行することがあるので、行をつないで括弧の組を見て、行ごとの位置に戻す
function quotedSpansByLine(lines) {
  const spans = quotedSpans(lines.join('\n'));
  let offset = 0;
  return lines.map((line) => {
    const start = offset;
    const end = start + line.length;
    offset = end + 1;
    return spans.filter(([from, to]) => from < end && to > start).map(([from, to]) => [Math.max(from, start) - start, Math.min(to, end) - start]);
  });
}
const inSpans = (spans, at) => spans.some(([from, to]) => at >= from && at < to);
// 引用に入れる、続柄の前後の字数
const QUOTE_CONTEXT = 14;

// 続柄の1つの置き換え(句は句ごと)の、比べる書き方と位置。同じ人として消す前の字(実・亡・老など)は書き方に入れない
// (「亡母」と「母」は同じ書き方とみる)。別の人になる前の字(義・継・養・長など)と、句にしない続柄の前の部分(「長男の母」の長男の・
// 「嫁ぎ先の母」の嫁ぎ先の・「母の夫」の母の)は鍵(key)に入るので、書き方にも入れる(「義母」と「母」を「「母」と「母」が違う」と言わないため)
function writtenForm(text, operation) {
  const words = operation.words || [];
  if (!words.length) return null;
  const first = words[0];
  const last = words[words.length - 1];
  const key = String(operation.key);
  if (words.length > 1) {
    const before = text.slice(operation.start, first.start);
    const start = before && key.startsWith(before) ? operation.start : first.start;
    return { form: text.slice(start, last.end), start, end: last.end };
  }
  const head = key.endsWith(first.key) ? key.slice(0, -first.key.length) : '';
  // 鍵の前の字は同じ意味の書き方にそろえてある(「義理の母」の鍵は「義母」)ので、書いた前の字を探す
  const written = [head, ...Object.keys(PREFIX_KEYS).filter((prefix) => PREFIX_KEYS[prefix] === head)]
    .find((prefix) => prefix && text.slice(first.start - prefix.length, first.start) === prefix);
  if (written) return { form: `${written}${first.word}`, start: first.start - written.length, end: first.end };
  const honorific = first.word.length === 1 && text[first.start - 1] === 'お' ? text.slice(first.end).match(HONORIFIC_AFTER)?.[0] : undefined;
  if (honorific) return { form: `お${first.word}${honorific}`, start: first.start - 1, end: first.end + honorific.length };
  return { form: first.word, start: first.start, end: first.end };
}

// 患者自身の役割として書いた続柄(「母親としての役割」「母となった」「父親代わり」)は家族の人ではないので、書き方の揺れに数えない
// (マスキングでは性別が分かるので伏せるが、同じ人の書き分けではない)
const ROLE_AFTER = /^(?:として|となっ|となる|となり|となれ|になっ|になる|になり|代わり|がわり|的|らしく|らしさ)/u;

// role: false なら、役割として書いた続柄を除く(書き方の揺れだけ。同意者の「同意者は父となった」の父は除かない)
function kinshipForms(text, { role = true } = {}) {
  return collectKinshipOperations(text).filter((operation) => role || !ROLE_AFTER.test(text.slice(operation.end, operation.end + 4))).map((operation) => {
    const written = writtenForm(text, operation);
    return written ? { ...written, key: operation.key, role: ROLE_AFTER.test(text.slice(operation.end, operation.end + 4)) } : null;
  }).filter((item) => item !== null);
}

// 2つは「と」でつなぎ、3つ以上は並べる(「「母」「母親」「お袋」」)
const joinForms = (forms) => forms.map((form) => `「${form}」`).join(forms.length === 2 ? 'と' : '');

// 同じ続柄(maskkinship の鍵が同じ語。「母」「母親」「お袋」)を、医師が書いた部分で2通り以上に書いていないか。
// 同じ人を別の書き方で書くと、読む人(採点者)が別の人と読むことがある
function checkKinshipNotation(report, issues) {
  /** @type {Map<string, Map<string, { quotes: string[], pages: (number|null)[] }>>} */
  const byKey = new Map();
  // 同じ続柄の引用を出した段落と範囲(同じ段落の近い2つの書き方の引用は、ほとんど同じ文字列になるので1つにする)
  /** @type {Map<string, Map<number, [number, number][]>>} */
  const quotedWindows = new Map();
  const ranges = report.diff?.physicianRanges || [];
  const quotedByRange = quotedSpansByLine(ranges.map((range) => String(range.text || '')));
  for (const [rangeIndex, range] of ranges.entries()) {
    const text = String(range.text || '');
    const quoted = quotedByRange[rangeIndex];
    const page = pageForUnit(report, range.internal_id);
    for (const item of kinshipForms(text, { role: false })) {
      if (inSpans(quoted, item.start)) continue;
      const forms = byKey.get(item.key) ?? new Map();
      byKey.set(item.key, forms);
      const found = forms.get(item.form) ?? { quotes: [], pages: [] };
      forms.set(item.form, found);
      const byRange = quotedWindows.get(item.key) ?? new Map();
      quotedWindows.set(item.key, byRange);
      const windows = byRange.get(rangeIndex) ?? [];
      byRange.set(rangeIndex, windows);
      const window = /** @type {[number, number]} */ ([item.start - QUOTE_CONTEXT, item.end + QUOTE_CONTEXT]);
      if (found.quotes.length < 2 && !windows.some(([from, to]) => window[0] < to && from < window[1])) {
        windows.push(window);
        found.quotes.push(excerpt(text, item.start, item.end - item.start, QUOTE_CONTEXT));
        found.pages.push(page);
      }
    }
  }
  for (const forms of byKey.values()) {
    if (forms.size < 2) continue;
    const names = [...forms.keys()];
    const pairs = [...forms.values()].flatMap((item) => item.quotes.map((quote, index) => ({ quote, page: item.pages[index] })));
    add(issues, 'SR-NOTATION-INCONSISTENT', 'document', `続柄の表記に、${joinForms(names)}が混在しています。`,
      `同じ人を指す箇所は、${names.length > 2 ? 'いずれか1つ' : 'どちらか一方'}の表記に統一してください。`,
      pairs.map((pair) => pair.quote), pairs.map((pair) => pair.page));
  }
}

// 同意したことを書いた語のうち、同意しなかった・得られなかった・求めただけの書き方と、「同意見」「同意能力」
const NOT_CONSENTED = /^同意(?:せず|しない|しなかっ|してい(?:な|ませ)|しておら|したくな|しかね|でき(?:ず|な|る状態で(?:は)?な)|を拒|を渋|を求め(?![^。．]*(?:承諾|快諾|了承))|を依頼(?![^。．]*(?:承諾|快諾|了承))|を撤回|を保留|を迷|を待たず|なく|に反対|に(?:消極|至ら)|を得る(?:こと|の)?[はが]?(?:困難|難し)|能力|見|(?:が|は)?困難|[をがは](?:得られ|得ることができ|得るに至ら)(?:ず|な|てい(?:な|ませ))|書(?:へ|に)の?署名を拒|者(?:と|に)な(?:る|ること)(?:を|は)?(?:拒|断|辞)|者になるよう)/u;
// 同意した人を後ろに書いた形(「同意者は母」「同意者：母」「同意したのは母」「同意は母から得た」)
const CONSENTER_AFTER = /^同意(?:者|した(?:の|人))?(?:は|：|:)[ \t　、，]*/u;
// 後ろに書いた続柄のあとがこの形なら、その続柄を同意者とみる(「同意は母から得た」「同意者は母とした」。「父の同意は母の説得で…」の母は同意者でない)
// 後ろに書いた同意者のすぐあとが、同意を得られなかった・これから得ることを言う形(「同意は父から得られず」「同意は父から得る予定だったが」)
const NOT_OBTAINED = /^(?:から|より)?[はのも]?(?:得られ(?:ず|な)|得ることができ(?:ず|な)|得るに至ら|得(?:ず|られて(?:い|お)(?:な|ら|ませ))|(?:得る|もらう)(?:予定|はず|つもり)|拒|断)|^と(?:する|なる)(?:予定|はず|つもり)/u;
// 後ろに並べた続柄の組のあとの形。「が」「、」のあとは次の話の主語のことがある(「同意者は父、母が入院に反対した」)ので、組にしない
const LIST_END = /^(?:から|より|で(?!な)|である|であっ|と(?:し|な|判断|決)|に(?:し|決)|のため|[。．（(）)]|$)/u;
const CONSENTER_END = /^(?:から|より|が|で(?!な)|である|であっ|と(?:し|な|判断|決)|に(?:し|決)|のため|[、，。．（(）)]|$)/u;
// 後ろに書いた続柄を打ち消す語(「同意者は父ではなく母」)
const NOT_THIS = /^(?:ではなく|でなく|ではない)/u;
// 続柄と「同意」の間に、患者や別の人・別の節を書いた所があれば、その続柄は同意した人と決めない
// (「母に連絡し、本人の同意を…」「父が来院したが、同意は…」。「母は本人の入院に同意した」の本人は切れ目でない)。
// 「父にも説明し同意を得た」「父も同意した」は欄の同意者に重ねた人
const OTHER_SUBJECT = /(?:本人|患者)(?!の(?:医療保護)?入院|が入院)|[。．]|が[、，]|けれど|ものの|^(?:に)?も/u;
// 並べて書いた続柄(「父と母の同意」「父・母が同意」)
const JOINED = /^(?:[、，]?(?:及び|および|並びに)|と|・|、|，|や)$/u;
const CONSENT_GAP = 25;
// 入院でない同意(治療・行動制限・退院・費用などへの同意)の語
const OTHER_CONSENT = /療法|治療|ECT|隔離|拘束|退院|任意入院|服薬|内服|投与|注射|薬|検査|手術|処置|外出|外泊|面会|転院|転棟|費/u;
// 入院への同意を言う語(「同意を得て入院とした」「入院について母に説明し」「母に入院治療の必要性を説明し」)。入院中・入院後・入院時・
// 入院当日・入院翌日・入院N日目・入院以降・入院費・任意入院・再入院は、入院への同意でない
const ADMISSION_WORD = /(?<!任意|再)入院(?!中|後|時|当日|翌|以降|費|[0-9０-９])/u;
// 「同意」の語ごとに、入院でない同意かを決める。1つの文に入院の同意と治療の同意があることがある
// (「母の同意を得て入院とし、その後父の同意を得て電気けいれん療法を行った」)。同意の後ろの句を次の「同意」まで順に見て、
// 先に入院の語があれば入院の同意、治療などの語があれば入院でない同意。どちらもなければ、同意者から同意までの句で決める
function isOtherConsent(sentence, at, from) {
  const next = sentence.indexOf('同意', at + 2);
  for (const clause of sentence.slice(at, next < 0 ? undefined : next).split(/[、，。．]/u)) {
    if (ADMISSION_WORD.test(clause)) return false;
    if (OTHER_CONSENT.test(clause)) return true;
  }
  const clauseStart = Math.max(...[...sentence.slice(0, from).matchAll(/[、，]/gu)].map((match) => /** @type {number} */ (match.index) + 1), 0);
  const before = sentence.slice(clauseStart, at);
  return OTHER_CONSENT.test(before) && !ADMISSION_WORD.test(before);
}
// 今回の入院の同意を書く節(前の入院の同意は現病歴・入院前経過に書くので見ない)
const CONSENT_SECTIONS = new Set(['on_admission', 'post_admission']);
// 配偶者の父母は、書き方(「義母」「姑」「夫の母」「妻の母」「岳母」)によらず同じ人とみる。義・継・養の付いた父母は配偶者の父母とは限らないが、
// 欄と本文で「義母」と「夫の母」のように書き分けたときに、別の続柄と言わないため
const SAME_PERSON = new Map([
  ...['義母', '姑', '夫の母', '妻の母', '岳母', '義理の母', '嫁ぎ先の母', '婚家の母', '夫の実家の母', '妻の実家の母'].map((key) => /** @type {[string, string]} */ ([key, '配偶者の母'])),
  ...['義父', '舅', '夫の父', '妻の父', '岳父', '義理の父', '嫁ぎ先の父', '婚家の父', '夫の実家の父', '妻の実家の父'].map((key) => /** @type {[string, string]} */ ([key, '配偶者の父'])),
]);
// 一人娘・一人息子の「一人」は別の人を示す字でないので、同意者の続柄を比べるときは除く(欄「娘」と本文「一人娘」は同じ人)
const personKey = (key) => SAME_PERSON.get(key) ?? String(key).replace(/^一人/u, '');

// 1文の中の、同意した人の続柄(並べて書いた人はまとめて1組)
// quotedAt は文の中の位置が引用の中かを返す(引用の中の「同意」と続柄は数えない)
function consentersIn(sentence, quotedAt = (/** @type {number} */ _at) => false) {
  const items = kinshipForms(sentence).filter((item) => !quotedAt(item.start));
  const groups = [];
  for (const match of sentence.matchAll(/同意/gu)) {
    const at = /** @type {number} */ (match.index);
    const rest = sentence.slice(at);
    if (NOT_CONSENTED.test(rest) || quotedAt(at)) continue;
    const after = rest.match(CONSENTER_AFTER);
    let item = after ? items.find((candidate) => candidate.start === at + after[0].length) : undefined;
    while (item && NOT_THIS.test(sentence.slice(item.end))) {
      const end = item.end;
      item = items.find((candidate) => candidate.start > end && candidate.start - end <= 10);
    }
    if (item) {
      const group = [item];
      for (let next = items.indexOf(item) + 1; next < items.length && JOINED.test(sentence.slice(items[next - 1].end, items[next].start)); next += 1) group.push(items[next]);
      while (group.length > 1 && !LIST_END.test(sentence.slice(group[group.length - 1].end))) group.pop();
      const tail = sentence.slice(group[group.length - 1].end);
      if (!CONSENTER_END.test(tail)) item = undefined;
      else {
        if (!NOT_OBTAINED.test(tail) && !isOtherConsent(sentence, at, at)) groups.push(group);
        continue;
      }
    }
    // 「同意」の前の続柄から探すときは、役割として書いた続柄(「兄が父親代わりとして同意し」の父親)を同意者にしない
    let index = items.findLastIndex((candidate) => candidate.end <= at && !candidate.role);
    if (index < 0) continue;
    const gap = sentence.slice(items[index].end, at);
    if (gap.length > CONSENT_GAP || OTHER_SUBJECT.test(gap)) continue;
    const group = [items[index]];
    while (index > 0 && JOINED.test(sentence.slice(items[index - 1].end, items[index].start))) {
      index -= 1;
      group.push(items[index]);
    }
    if (!isOtherConsent(sentence, at, items[index].start)) groups.push(group);
  }
  return groups;
}

// 欄の続柄。続きの欄は「続柄、同意者とした経緯及び同意を得た日付」を書く欄なので、頭の続柄(と、並べて書いた続柄)だけを数える
// (経緯の「父とは離婚し」の父を欄の続柄にしない)。頭が続柄でない(「市区町村長（母とは連絡が取れず）」)ときは比べない
function fieldConsenters(relation) {
  const items = kinshipForms(relation);
  if (!items.length || relation.slice(0, items[0].start).replace(/続柄|[\s　:：]/gu, '')) return [];
  const head = [items[0]];
  for (let index = 1; index < items.length && JOINED.test(relation.slice(items[index - 1].end, items[index].start)); index += 1) head.push(items[index]);
  return head;
}

// 関係法規欄の同意者の続柄(＜医療保護入院＞4-1 の続きの欄)と、本文の＜入院時の状況＞・＜入院後経過＞の同意の所に書いた続柄が違わないか
// (「母」と「父」、「長男」と「息子」)。同じ人なら同じ書き方にし、別の人なら誰の何への同意かを書く。
// 同じ続柄の書き方だけの違い(「母」と「母親」)は、書き方の揺れ(checkKinshipNotation)で1か所で言う。
// 医療保護入院が2回以上あると回ごとに同意者が違いうるので見ない
function checkConsentRelation(report, issues) {
  const section = (report.legal || []).find((item) => item.id === 'legal_iryohogo' && item.present);
  if (!section) return;
  const question = namedLegalRow(section, 'consent_question');
  if (!question) return;
  const admissions = (report.cover?.admissions?.parsed || []).filter((item) => admissionTypeOf(item.type) === '医療保護入院');
  if (admissions.length > 1) return;
  const field = fieldConsenters(String(namedLegalRow(section, 'consent_relation')?.free_text || ''));
  if (!field.length) return;
  const fieldKeys = new Set(field.map((item) => personKey(item.key)));
  /** @type {Map<string, { quote: string, sectionId: string }>} */
  const bodyForms = new Map();
  for (const { id, lines } of bodySectionEntries(report)) {
    if (!CONSENT_SECTIONS.has(id)) continue;
    const quotedByLine = quotedSpansByLine(lines);
    for (const [lineIndex, line] of lines.entries()) {
      const quoted = quotedByLine[lineIndex];
      let offset = 0;
      for (const sentence of line.split(/(?<=[。．])/u)) {
        const base = offset;
        for (const group of consentersIn(sentence, (at) => inSpans(quoted, base + at))) {
          // 並べて書いた同意者の1人が欄の同意者なら、ほかの人は同意を重ねた人とみる
          if (group.some((item) => fieldKeys.has(personKey(item.key)))) continue;
          for (const item of group) {
            const start = offset + item.start;
            if (bodyForms.has(item.form)) continue;
            bodyForms.set(item.form, { quote: excerpt(line, start, item.end - item.start, 14), sectionId: `body.${id}` });
          }
        }
        offset += sentence.length;
      }
    }
  }
  if (!bodyForms.size) return;
  const fieldList = joinForms([...new Set(field.map((item) => item.form))]);
  const bodyList = joinForms([...bodyForms.keys()]);
  const found = [...bodyForms.values()].slice(0, 3);
  const quotes = found.map((item) => item.quote);
  add(issues, 'CL-CONSENT-RELATION-MISMATCH', section.id,
    `${questionRef(question.prompt)}の同意者の続柄${fieldList}が、本文の同意者の続柄${bodyList}と一致しません。`,
    '同じ人の場合は、欄と本文を正しい続柄に統一してください。別の人の場合は、誰が何に同意したかを本文に記載してください。',
    quotes, found.map((item, index) => pagesForQuotes(report, [quotes[index]], item.sectionId)[0]));
}

module.exports = { checkKinshipNotation, checkConsentRelation };
