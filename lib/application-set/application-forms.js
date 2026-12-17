'use strict';

// 申請の書類のうち、様式1-1(精神保健指定医指定申請書)と様式3-2(ケースレポート一覧)を読む。
// どちらも厚生労働省の様式の表の並びに沿って、見出しの文で行を探す(行の番号に頼らない)。
// 読めない欄は null にし、合否を推し量らない(判定は lib/application-set/application-set.js)。

const { isHiddenRun, markHiddenRuns, stripHiddenRuns } = require('../docx/hidden');
const { parseDates, westernYear } = require('../docx/reporttext');

const CHECKED_GLYPHS = ['☑', '🗹', '✓', '✔', '■', '☒', 'þ', ''];

function flat(text) {
  return String(text || '').normalize('NFKC').replace(/\s+/g, '');
}

// 書類の種類。様式3-1 のケースレポート('report')・様式1-1('form11')・様式3-2('form32')・それ以外(null)。
// 様式1-1 の docx には様式1-2(失効後1年未満)も入っているので、様式1-1 の見出しがあるかで見分ける
function documentKind(text) {
  const all = flat(text);
  if (all.includes('ケースレポート一覧') && all.includes('様式3-2')) return 'form32';
  if (all.includes('精神保健指定医指定申請書') && all.includes('様式1-1')) return 'form11';
  if (all.includes('精神保健指定医指定申請書') && all.includes('様式1-2')) return 'form12';
  if (String(text || '').includes('【表紙】') && String(text || '').includes('ケースレポート')) return 'report';
  return null;
}

// ── 様式3-2 ──

const FORM32_COLUMNS = Object.freeze({
  1: ['措置入院', '医療保護入院'],
  2: ['該当', '非該当'],
  3: ['申請前1年以内', '申請日の1年前より前'],
  4: ['該当', '非該当'],
  5: ['該当', '非該当'],
  6: ['該当', '非該当'],
});

// 注の①〜⑥の文に含まれるはずの語(列の説明)。様式の改定で列の意味が変わったのに、選択肢の字が同じなので読めてしまい、
// 古い意味で要件と照らすのを防ぐ。注の段落を消した書類は列の意味を確かめられないので、あるときだけ見る
const FORM32_COLUMN_NOTES = Object.freeze({
  1: ['措置入院者の症例', '医療保護入院者の症例'],
  2: ['入院時の指定医の診察に立ち会った'],
  3: ['申請前一年以内に従事した症例'],
  4: ['18歳に達する日以後'],
  5: ['任意入院による治療を行った'],
  6: ['通院による治療を行った'],
});
const CIRCLED_COLUMNS = ['①', '②', '③', '④', '⑤', '⑥'];

// 表の列と注が今の様式の形か。列が増えた・見出しの番号が違う・注の文が違うなら false
function form32LayoutKnown(table, outside) {
  if (!table) return true;
  const header = table.rows.find((row) => !/^第[1-5]症例$/.test(flat(row.cells[0]?.text)));
  if (table.rows.some((row) => row.cells.length > CIRCLED_COLUMNS.length + 1)) return false;
  if (header && CIRCLED_COLUMNS.some((mark, index) => flat(header.cells[index + 1]?.text) !== flat(mark))) return false;
  // 注は、丸数字で始まる段落から次の丸数字の段落の前まで(1つの注を Enter で段落に分けた書類も読む)。
  // 丸数字は NFKC で数字になるので、そろえる前の文で探す
  const starts = outside.map((item) => CIRCLED_COLUMNS.indexOf(String(item.text || '').replace(/^[\s　]+/u, '')[0]));
  for (const index of CIRCLED_COLUMNS.keys()) {
    const at = starts.indexOf(index);
    if (at < 0) continue;
    const next = starts.findIndex((value, position) => position > at && value >= 0);
    const note = outside.slice(at, next < 0 ? undefined : next).map((item) => item.text).join('');
    if (!FORM32_COLUMN_NOTES[index + 1].every((word) => flat(note).includes(flat(word)))) return false;
  }
  return true;
}

function parseForm32(document) {
  const outside = paragraphsOutsideTables(document);
  const shoulder = (label) => {
    const paragraph = outside.find((item) => flat(item.text).startsWith(label));
    if (!paragraph) return { present: false, text: '' };
    return { present: true, text: flat(paragraph.text).slice(label.length).replace(/^\(西暦\)/, '') };
  };
  const date = shoulder('申請日');
  const name = shoulder('申請者氏名');
  const birth = shoulder('申請者生年月日');
  const prefecture = shoulder('住所地都道府県');
  const table = document.tables.find((item) => item.rows.some((row) => /^第[1-5]症例$/.test(flat(row.cells[0]?.text))));
  const rows = [];
  // 見出しの行(①〜⑥)より下で、症例番号を読めない行の数(行の見出しを消した・書き換えた)
  let unnumberedRows = 0;
  for (const [index, row] of (table?.rows || []).entries()) {
    const caseNumber = Number(flat(row.cells[0]?.text).match(/^第([1-5])症例$/)?.[1]);
    if (!caseNumber) { if (index > 0 && row.cells.length >= 7) unnumberedRows += 1; continue; }
    /** @type {Record<number, string|null>} */
    const answers = {};
    for (const [column, labels] of Object.entries(FORM32_COLUMNS)) {
      answers[Number(column)] = choiceIn(row.cells[Number(column)], labels);
    }
    rows.push({ caseNumber, answers });
  }
  return {
    applicationDate: dateField(date),
    name: textField(name),
    birthDate: dateField(birth),
    prefecture: textField(prefecture),
    tableFound: Boolean(table),
    layoutKnown: form32LayoutKnown(table, outside),
    rows,
    unnumberedRows,
  };
}

// セルの中の2つの選択肢のうち、チェックのあるもの。'both'(両方)・null(どちらもない・読めない)
function choiceIn(cell, labels) {
  if (!cell) return null;
  const checked = [];
  for (const paragraph of cell.paragraphs || []) {
    const label = choiceLabel(flat(paragraph.text), labels);
    if (label && paragraphChecked(paragraph)) checked.push(label);
  }
  if (checked.length > 1) return 'both';
  return checked[0] || null;
}

// 段落がどの選択肢か。頭の印(☐☑や、記号のフォントの字が文字として読めたもの)は2字まで許す。
// 「非該当」が「該当」で終わるので、長い選択肢から見て、頭の印が「非」で終わるときは短い方に当てない
function choiceLabel(text, labels) {
  for (const label of [...labels].sort((a, b) => flat(b).length - flat(a).length)) {
    const target = flat(label);
    if (!text.endsWith(target)) continue;
    const head = text.slice(0, text.length - target.length);
    if (head.length <= 2 && !head.endsWith('非')) return label;
  }
  return null;
}

// Word のチェックボックスの値(w14:checked)か、段落の頭の印か、記号のフォント(Wingdings など)で入れたチェックの記号の
// どれかがあればチェックありとする(チェックボックスを残したまま中の字だけ☑にした書き方や、「レ」などを打った書き方も読むため)
const HAND_MARKS = ['レ', '○', '◯', '●'];
// 記号のフォントで空の四角を描く字(Wingdings の □・Wingdings 2 の □ など)。これ以外の記号はチェックの印とみなす
const EMPTY_SYMBOL_CODES = new Set([0x6f, 0x70, 0x71, 0xa1, 0xa3, 0xa8, 0x99]);
// 中に run があり、それがすべて隠し文字のコンテンツ コントロール(w:sdt。チェックボックスなど)を除く。
// 入れ子は内側から順に見る(外側の見える run で内側の隠したチェックボックスを残さないため)。見たものは中身だけを残し、
// 設定(w:sdtPr。チェックの値 w14:checked を持つ)は、中に見える run があるときだけ残す。中に run がないものは今までどおり読む
const INNERMOST_CONTROL = /<w:sdt\b[^>]*>((?:(?!<w:sdt\b|<\/w:sdt>)[\s\S])*)<\/w:sdt>/g;
function withoutHiddenControls(xml) {
  let current = xml;
  for (let previous = ''; previous !== current;) {
    previous = current;
    current = current.replace(INNERMOST_CONTROL, (_control, inner) => {
      const settings = inner.match(/<w:sdtPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:sdtPr>/)?.[0] || '';
      const content = inner.replace(/<w:sdtPr\b[^>]*(?<!\/)>[\s\S]*?<\/w:sdtPr>/, '').replace(/<\/?w:sdtContent\b[^>]*>/g, '');
      const runs = content.match(/<w:r\b[^>]*(?<!\/)>[\s\S]*?<\/w:r>/g) || [];
      const visible = !runs.length || runs.some((run) => !isHiddenRun(run));
      return visible ? settings.replace(/<\/?w:sdtPr\b[^>]*>/g, '') + content : '';
    });
  }
  return current;
}

// 見えない run(lib/docx/hidden.js)の中の印と、中の run がすべて見えないチェックボックスは読まない。
// 見えない run は先に中身のない隠し文字の run に置き換える(番号は文書を読んだときのもので、run を除くとずれるため)
function paragraphChecked(paragraph) {
  const marked = markHiddenRuns(String(paragraph.xml || ''), Array.isArray(paragraph.hiddenRunIndexes) ? paragraph.hiddenRunIndexes : null);
  const xml = stripHiddenRuns(withoutHiddenControls(marked));
  if (/<w14:checked\b[^>]*w14:val="(?:1|true|on)"/.test(xml)) return true;
  // 属性の並びは保存した道具によって違うので、要素ごとにフォントと字を別々に読む
  for (const tag of xml.match(/<w:sym\b[^>]*>/g) || []) {
    const font = tag.match(/\bw:font="([^"]*)"/)?.[1] || '';
    const code = tag.match(/\bw:char="(?:F0)?([0-9A-Fa-f]{2})"/)?.[1];
    if (/^Wingdings/i.test(font) && code && !EMPTY_SYMBOL_CODES.has(Number.parseInt(code, 16))) return true;
  }
  const head = String(paragraph.text || '').trim().slice(0, 2);
  return [...CHECKED_GLYPHS, ...HAND_MARKS].some((glyph) => head.includes(glyph));
}

// ── 様式1-1 ──

// 様式1-1の表の行の見出し(1列目)。知らない見出しの行があれば、様式の改定で要件の項目が足されたかもしれないので、
// 知っている項目だけで確かめたことにしない(表を読めないものとして扱う)。空の見出しは上の行の続き
const FORM11_ROW_HEADS = Object.freeze([
  (head) => head === '',
  (head) => head === '氏名',
  (head) => head === '現住所',
  (head) => head === '生年月日',
  (head) => head.startsWith('医籍登録'),
  (head) => head.startsWith('現在の勤務先'),
  (head) => head.startsWith('精神障害者の診断治療に従事した期間'),
  (head) => head.startsWith('その他の診断治療に従事した期間'),
  (head) => head.startsWith('合計'),
  (head) => head === '研修の受講',
  (head) => head === '処分歴',
]);

function parseForm11(document) {
  // 様式1-2 の見出しより前だけを様式1-1 として読む
  const paragraphs = document.paragraphs || [];
  const form12Index = paragraphs.findIndex((item) => !item.parentCellId && flat(item.text).startsWith('様式1-2'));
  const limit = form12Index >= 0 ? paragraphs[form12Index] : null;
  const before = (item) => !limit || paragraphs.indexOf(item) < paragraphs.indexOf(limit);
  const applicationParagraph = paragraphs.find((item) => !item.parentCellId && before(item) && flat(item.text).startsWith('申請日'));
  const table = document.tables.find((item) => {
    const firstCell = item.rows[0]?.cells[0];
    const firstParagraph = firstCell?.paragraphs?.[0];
    return flat(firstCell?.text) === '氏名' && firstParagraph && before(firstParagraph);
  });
  const rows = table?.rows || [];
  const rowBy = (predicate) => rows.find((row) => predicate(flat(row.cells[0]?.text), row));
  const cellText = (row, index) => String(row?.cells[index]?.text || '');

  const nameRow = rowBy((head) => head === '氏名');
  const addressRow = rowBy((head) => head === '現住所');
  const birthRow = rowBy((head) => head === '生年月日');
  const registrationRow = rowBy((head) => head.startsWith('医籍登録'));
  const workplaceIndex = rows.findIndex((row) => flat(row.cells[0]?.text).startsWith('現在の勤務先'));
  const trainingRow = rowBy((head) => head === '研修の受講');
  const totalRow = rowBy((head) => head.startsWith('合計'));

  const address = addressText(cellText(addressRow, 1));
  const registrationText = flat(cellText(registrationRow, 1));
  return {
    applicationDate: dateField({ present: Boolean(applicationParagraph), text: flat(applicationParagraph?.text).replace(/^申請日/, '') }),
    name: textField({ present: Boolean(nameRow), text: flat(cellText(nameRow, 1)) }),
    address: textField({ present: Boolean(addressRow), text: address }),
    prefecture: prefectureOf(address),
    birthDate: dateField({ present: Boolean(birthRow), text: flat(cellText(birthRow, 1)) }),
    age: ageField(birthRow ? flat(cellText(birthRow, 3)) : null),
    registration: {
      date: dateField({ present: Boolean(registrationRow), text: registrationText.split('第')[0] }),
      number: textField({ present: Boolean(registrationRow), text: registrationText.match(/第([^号]*)号/)?.[1] || '' }),
    },
    workplace: {
      address: textField({ present: workplaceIndex >= 0, text: flat(cellText(rows[workplaceIndex], 2)).replace(/\(〒[^)]*\)/, (match) => (/\d/.test(match) ? match : '')) }),
      name: textField({ present: workplaceIndex >= 0, text: flat(cellText(rows[workplaceIndex + 1], 2)) }),
    },
    psychiatric: periodBlock(rows, '精神障害者'),
    other: periodBlock(rows, 'その他の診'),
    grandTotal: totalRow ? monthsField(flat(cellText(totalRow, 0)).replace(/^合計/, '')) : { present: false, filled: false, months: null },
    training: trainingField(trainingRow ? flat(cellText(trainingRow, 1)) : null),
    tableFound: Boolean(table),
    layoutKnown: rows.every((row) => FORM11_ROW_HEADS.some((known) => known(flat(row.cells[0]?.text)))),
  };
}

// 従事した期間の表の1まとまり(見出しの行・期間の行・計の行)
function periodBlock(rows, headWord) {
  const start = rows.findIndex((row) => flat(row.cells[0]?.text).startsWith(headWord));
  if (start < 0) return { present: false, rows: [], total: { present: false, filled: false, months: null } };
  const periods = [];
  /** @type {{present: boolean, filled: boolean, months: number|null}} */
  let total = { present: false, filled: false, months: null };
  for (const row of rows.slice(start + 1)) {
    const text = flat(row.cells[1]?.text);
    if (text.startsWith('計')) { total = monthsField(text.replace(/^計/, '')); break; }
    // 1列目に字のある行は次のまとまりの見出し(「計」の字を消して書いたときに、次の欄の行を取り込まないため)
    if (row.cells.length < 3 || flat(row.cells[0]?.text)) break;
    const period = yearMonthPeriod(text);
    // 病院名は、前に付いた法人名との区切りの空白を残す(lib/application-set/application-set.js の sameHospital が使う)
    const hospital = String(row.cells[2]?.text || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (period.empty && !hospital) continue;
    periods.push({ ...period, hospital: hospital || null });
  }
  return { present: true, rows: periods, total };
}

// 「（西暦）2015年4月～（西暦）2018年3月」。和暦(平成29年4月など)も読む。終わりが空で「現在」などとあれば続いているとする
function yearMonthPeriod(text) {
  const months = [...text.matchAll(/(?:(昭和|平成|令和|西暦)\)?)?(\d{1,4}|元)年(\d{1,2})月/g)].map((match) => {
    const year = westernYear(match[1], match[2]);
    return year === null ? null : yearMonth(year, Number(match[3]));
  });
  const empty = !/\d/.test(text);
  const ongoing = /現在|継続/.test(text);
  return {
    empty,
    start: months[0] || null,
    end: months[1] || null,
    ongoing: !months[1] && ongoing,
    // 年月が読めない書きかけの行(数字があるのに始めか終わりが読めない)と、1つの欄に期間を2つ以上書いた行は読めないとする
    // (3つ目からの年月を黙って捨てると、計や従事年数を短く数えるため)
    incomplete: !empty && (months.length > 2 || months.some((month) => !month) || !months[0] || (!months[1] && !ongoing)),
  };
}

function yearMonth(year, month) {
  return month >= 1 && month <= 12 ? `${year}-${String(month).padStart(2, '0')}` : null;
}

// 「3年 2ヶ月」の月数。年か月の片方だけでも、「110ヶ月」のように年を消して書いても読む
// (「9年」のように「ヶ月」を消して書いても読む)
function monthsField(text) {
  const source = String(text || '');
  const yearText = source.match(/(\d+)年/)?.[1];
  const monthText = source.match(/(\d+)[ヶケか箇カヵ]?月/)?.[1];
  const years = yearText ? Number(yearText) : null;
  const months = monthText ? Number(monthText) : null;
  const filled = years !== null || months !== null;
  return { present: true, filled, months: filled ? (years || 0) * 12 + (months || 0) : null };
}

function trainingField(text) {
  if (text === null) return { present: false, filled: false, start: null, end: null };
  const dates = parseDates(text);
  return { present: true, filled: /\d/.test(text), start: dates[0] || null, end: dates[1] || null };
}

function ageField(text) {
  if (text === null) return { present: false, filled: false, value: null };
  const value = text.match(/(\d+)歳/)?.[1];
  // 「三十六」のように数字でなく書いても記入はあるので、空欄とは言わない(値は読めないので年齢の点検は確認不能になる)
  return { present: true, filled: text.replace(/歳/g, '').length > 0, value: value === undefined ? null : Number(value) };
}

// 現住所の欄から様式の文(郵便番号の括弧・電話・メールの見出し)を除いた記入
function addressText(text) {
  return flat(text)
    .replace(/\(〒[^)]*\)/, (match) => (/\d/.test(match) ? match : ''))
    .replace(/\(電話\)[:：]?/, ' ').replace(/\(ﾒｰﾙｱﾄﾞﾚｽ\)[:：]?/, ' ').replace(/\(メールアドレス\)[:：]?/, ' ')
    .trim();
}

// 県の名前は漢字2〜3字(記号や「住所:」の区切りを含めない)
const PREFECTURE = /(北海道|東京都|京都府|大阪府|[一-龥]{2,3}県)/;
function prefectureOf(address) {
  const withoutPostal = String(address || '').replace(/\(〒[^)]*\)/, '');
  return withoutPostal.match(PREFECTURE)?.[1] || null;
}

// ── 共通 ──

function paragraphsOutsideTables(document) {
  return (document.paragraphs || []).filter((item) => !item.parentCellId);
}

function textField({ present, text }) {
  const value = String(text || '').replace(/^[:：]/, '').trim();
  return { present, filled: value.length > 0, value: value || null };
}

// 日付の欄。数字が1つでもあれば記入ありとし、年月日がそろって実在するときだけ値にする
function dateField({ present, text }) {
  const normalized = String(text || '');
  const value = parseDates(normalized)[0] || null;
  return { present, filled: /\d/.test(normalized), value };
}

module.exports = { documentKind, parseForm11, parseForm32, FORM32_COLUMNS, yearMonthPeriod, monthsField, prefectureOf, paragraphChecked };
