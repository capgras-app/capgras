'use strict';

// 固有名詞の記号(A、B、C…)の欠番と、本文に初めて出てくる順(推奨基準 J-R04-061-1 のうち機械で決まる部分)。
// 伏せる前の全文で見るので、AI へ送る文で伏せ字に記号が隠れても確かめられる。同じ対象に同じ記号を使っているかは
// 読み取りが要るので AI が見る。
//
// 記号の見分け方:
// - 記号と決めるのは、前後が英字・数字でない大文字1字の直後に、固有名詞の後ろに付く語(病院・氏・さん・市・高校など)が
//   続く形だけ(「A病院」「Bさん」「C市」)。「A型」「Aランク」「ビタミンA」「HbA1c」「A4」「F20」「AI」は拾わない。
//   1字の語は熟語の頭(様式・家族・区分・署名など)に当たらないよう、続く字で外す。病棟は実際の病棟の名前(B病棟)に使うので拾わない。
// - 「T.T」「K．T」のように点で英字とつながる大文字はイニシャルとして、記号と決めず順の位置にも数えない。
// - X・Y・Z は場所や年を伏せる書き方(X県Y市・X年)に使うので、記号の並びに入れない。
// - 記号の並びは A から続くものだけにする。前の記号(初めは A の前)とのあいだに、記号として使っていない文字が3つ以上あれば、
//   そこから後ろはイニシャルなどの別の文字として並びに入れない(「A病院」と「T医師」、「K病院」だけ)。医師・先生だけが付く文字は、
//   前の記号のすぐ次でなければ入れない(A〜C を使ったあとの「E医師」)。
//   A、B、F のような3字以上の本当の欠番は見逃すが、誤った指摘より軽いとする。
// - 欠番かは、並びの最大までの文字が、医師が書いた範囲のどこにも単独の大文字として出てこないかで見る
//   (「友人Cと」のように後ろに語を付けずに使った記号を欠番と誤らないため。「C型肝炎」があると欠番を見逃すが、誤った指摘より軽い)。
// - 順は、本文(医師が書いた行)で記号ごとに最初に出てくる位置を比べる。後ろに語を付けずに使った所も、助詞・句読点が
//   続柄・人を言う語のすぐ後で助詞・句読点が続く単独の大文字なら位置に数える(初出が「長男Bは」で、のちに「B氏」と書く場合)。
//   「C反応性蛋白」「Dダイマー」「血液型はB」は数えない。

const { add, withBasis } = require('./issues');
const { bodySectionEntries } = require('./bodytext');
const { excerpt } = require('./quotes');
const { pageForQuotes, pagesForQuotes, pageForUnit } = require('../docx/pages');

const LETTER = 'A-Za-zＡ-Ｚａ-ｚ0-9０-９';
const LATIN = 'A-Za-zＡ-Ｚａ-ｚ';
const SINGLE = new RegExp(`(?<![${LETTER}])[A-ZＡ-Ｚ](?![${LETTER}])`, 'gu');
const INITIAL_BEFORE = new RegExp(`[${LATIN}][.．]\\s*$`, 'u');
const INITIAL_AFTER = new RegExp(`^[.．]\\s*[${LATIN}]`, 'u');
// 記号の後ろに付く語。医師・先生だけが付く文字はイニシャルのことが多いので、並びでは前の記号のすぐ次のときだけ記号とする
const DOCTOR_SUFFIX = /^(?:医師|先生)/u;
// 記号の後ろに付く語
const NOUN_SUFFIX = /^(?:市民病院|市立|県立|府立|都立|道立|国立|町立|村立|区立|私立|精神科|総合|メンタル|心療内科|内科|外科|歯科|薬局|グループホーム|相談支援|就労|デイケア|デイサービス|介護|特別養護|老人|訪問|居宅|病院|医院|クリニック|診療所|医療センター|センター|訪問看護|ステーション|保健所|保健センター|福祉事務所|市役所|区役所|役所|町役場|村役場|役場|事業所|作業所|施設|ホーム|園(?!芸)|会社|社(?![会員内長])|店(?![員舗])|工場|大学|短大|高校|高等学校|中学校|中学|小学校|専門学校|学校|幼稚園|保育園|保育所|警察署|警察|署(?!名)|市(?![販場民立井])|町(?![内民])|村(?![民])|区(?![分別域間])|県(?![民立内外])|府(?![民立])|州|国(?![籍語家内外民])|氏(?!名)|さん|君|くん|ちゃん|様(?![式子態相])|先生|医師|弁護士|夫妻|家(?![族庭屋事具計]))/u;
// 後ろに語を付けない大文字を順の位置に数えるのは、続柄・人を言う語のすぐ後で、助詞・句読点・行の終わりが続くときだけ
// (「長男Bは」「友人Cと」。「血液型はB。」「評価はC。」のような値は数えない)
const BARE_LABEL_AFTER = /^(?:[はがとのにをへもや、。,，・]|から|より|まで|$)/u;
const BARE_LABEL_BEFORE = /(?:長男|長女|次男|次女|三男|三女|兄|姉|弟|妹|父|母|祖父|祖母|夫|妻|息子|娘|叔父|叔母|伯父|伯母|甥|姪|孫|いとこ|友人|知人|同僚|上司|部下|恋人|交際相手|婚約者|同級生|先輩|後輩|担任|主治医|医師|看護師|職員|担当者)$/u;
const OTHER_CONVENTION = new Set(['X', 'Y', 'Z']);
const SEQUENCE_BREAK = 3; // 前の記号とのあいだに、どこにも出てこない文字がこの数以上あれば、並びはそこで終わる

const letterOf = (text) => text.normalize('NFKC');
const codeOf = (letter) => letter.charCodeAt(0);
const letterAt = (code) => String.fromCharCode(code);

// 文の中の単独の大文字を、記号と決められるもの(strict)と位置に数えるもの(counts)に分けて返す
function scanLetters(text) {
  const out = [];
  const source = String(text || '');
  for (const match of source.matchAll(SINGLE)) {
    const after = source.slice(match.index + 1);
    const before = source.slice(0, match.index);
    const letter = letterOf(match[0]);
    const initial = INITIAL_BEFORE.test(before) || INITIAL_AFTER.test(after);
    const usable = !initial && !OTHER_CONVENTION.has(letter);
    const strict = usable && NOUN_SUFFIX.test(after);
    const counts = strict || (usable && BARE_LABEL_AFTER.test(after) && BARE_LABEL_BEFORE.test(before));
    out.push({ letter, index: match.index, strict, counts, doctor: strict && DOCTOR_SUFFIX.test(after) });
  }
  return out;
}

// A から続く記号の並び(SEQUENCE_BREAK を超えて空いたら終わり)。空きは、記号として使った文字(counted)にない文字で数える
// (「C型肝炎」「ビタミンB」の大文字で空きが縮み、イニシャルが並びに入らないため)。医師・先生だけが付く文字(doctorOnly)は空きがあれば入れない
function labelSequence(labels, counted, doctorOnly) {
  const sorted = [...labels].sort();
  const kept = [];
  const skipped = new Set();
  let previous = codeOf('A') - 1;
  for (const letter of sorted) {
    let absent = 0;
    for (let code = previous + 1; code < codeOf(letter); code += 1) if (!counted.has(letterAt(code)) || skipped.has(letterAt(code))) absent += 1;
    if (absent >= SEQUENCE_BREAK) break;
    // 医師・先生だけが付く文字は、その文字だけを外して後ろの記号を見続ける(外した文字は、後ろの空きに数える)
    if (doctorOnly.has(letter) && absent > 0) { skipped.add(letter); continue; }
    kept.push(letter);
    previous = codeOf(letter);
  }
  return new Set(kept);
}

function checkAnonymLabels(report, issues) {
  const ranges = report.diff?.physicianRanges || [];
  const found = new Set();
  const present = new Set();
  const counted = new Set();
  const notDoctor = new Set();
  for (const range of ranges) {
    for (const item of scanLetters(String(range.text || ''))) {
      present.add(item.letter);
      if (item.counts) counted.add(item.letter);
      if (item.strict) found.add(item.letter);
      if (item.strict && !item.doctor) notDoctor.add(item.letter);
    }
  }
  const labels = labelSequence(found, counted, new Set([...found].filter((letter) => !notDoctor.has(letter))));
  if (!labels.size) return;
  const basis = () => withBasis(issues, '固有名詞の記号（A、B、C…）は、同じ対象には同じ記号、別の対象には別の記号を使用し、本文に初めて出てくる順に、途中の記号を飛ばさずに付ける。同じ対象を同じ記号で繰り返し記載するのは差し支えない。', { document: '推奨基準', section: '個人を特定しうる情報' });

  const codes = [...labels].map(codeOf);
  const max = Math.max(...codes);
  const missing = [];
  for (let code = codeOf('A'); code < max; code += 1) if (!present.has(letterAt(code))) missing.push(letterAt(code));
  if (missing.length) {
    // 引用は欠番の直後の記号が初めて出てくる所(Word のコメントの付け先)
    const next = letterAt(Math.min(...codes.filter((code) => code > codeOf(missing[0]))));
    const at = firstStrict(report, ranges, next);
    add(issues, 'SR-ANONYM-LABEL-ORDER', 'document', `固有名詞の記号に欠番（${missing.join('、')}）があります。`, `${missing.join('、')}に当たる病院・人などが実名のままの場合は記号に置き換え、実名がない場合は本文に初めて出てくる順にAから記号を振り直してください。`, at ? [at.quote] : [], at?.page ?? undefined);
    basis();
  }

  // 本文で記号ごとに最初に出てくる位置。節は本文の並び、節の中は行の並び
  const firstSeen = new Map();
  let position = 0;
  for (const entry of orderedBodyEntries(report)) {
    for (const line of entry.lines) {
      for (const item of scanLetters(line)) {
        if (!item.counts || !labels.has(item.letter) || firstSeen.has(item.letter)) continue;
        firstSeen.set(item.letter, { position: position + item.index, quote: excerpt(line, item.index, 1, 12), section: entry.id });
      }
      position += line.length + 1;
    }
  }
  const seen = [...firstSeen.entries()].sort((a, b) => a[1].position - b[1].position);
  // 出てくる順に並べて、前に出てきた記号より文字の順が前の記号が後から出てくる最初の所だけを出す
  for (let index = 1; index < seen.length; index += 1) {
    const earlier = seen.slice(0, index).find(([letter]) => letter > seen[index][0]);
    if (!earlier) continue;
    const [later, laterAt] = seen[index];
    const quotes = [earlier[1].quote, laterAt.quote];
    // ページは1か所に決まる引用のページ。どちらも決まらなければ、今までどおり引用から探したページ(見つからなければ前の記号の欄の位置)
    const found = [earlier[1], laterAt].flatMap((at) => pagesForQuotes(report, [at.quote], `body.${at.section}`));
    const page = found.some(Number.isInteger) ? found : pageForQuotes(report, quotes, `body.${earlier[1].section}`);
    add(issues, 'SR-ANONYM-LABEL-ORDER', 'body', `固有名詞の記号が、本文に初めて出てくる順になっていません（「${earlier[0]}」が「${later}」より先に出てきます）。`, '本文に初めて出てくる順に、A、B、C…と振り直してください。同じ対象には、すべて同じ記号を使用してください。', quotes, page);
    basis();
    break;
  }
}

function orderedBodyEntries(report) {
  const entries = bodySectionEntries(report);
  const order = report.body?.order || [];
  const rank = (id) => { const at = order.indexOf(id); return at < 0 ? order.length : at; };
  return entries.map((entry, index) => ({ entry, index })).sort((a, b) => rank(a.entry.id) - rank(b.entry.id) || a.index - b.index).map(({ entry }) => entry);
}

function firstStrict(report, ranges, letter) {
  for (const range of ranges) {
    const text = String(range.text || '');
    const found = scanLetters(text).find((item) => item.strict && item.letter === letter);
    if (found) return { quote: excerpt(text, found.index, 1, 12), page: pageForUnit(report, range.internal_id) };
  }
  return null;
}

module.exports = { checkAnonymLabels, scanLetters };
