'use strict';

// 表記と書式の記載チェック(避ける用語・表記ゆれ・数字と月数の表記・フォントと文字の大きさ・太字・下線・斜字体)

const { DECORATION_KEYS, DECORATION_LABELS, EXPECTED_FONT_LABEL, inspectPhysicianFormatting } = require('./fontcheck');
const { add, withBasis } = require('./issues');
const { maskLegalWording } = require('./legalreason');
const { findQuotes, excerpt, sectionForText } = require('./quotes');
const { pageForUnit } = require('../docx/pages');
const { checkKinshipNotation } = require('./kinship');

const PROHIBITED = [['痴呆', '認知症'], ['精神分裂病', '統合失調症']];

// 「家族等」は法令の用語(法第5条第2項)なので、「等/など」の混在には数えない
const CONSISTENCY_PAIRS = [
  ['及び', 'および'], ['又は', 'または'],
  [/(?<!家族)等/g, 'など', '等'], ['すべて', '全て'], ['患者', '本人'], ['記録', '記載'], ['内服', '服薬'], ['両親', '父母'], ['持効性注射剤', '持続性注射剤'],
];
// 意味を使い分けることのある組(左の語)。「父母」は法令の言い方(「親権者である父母」など)で「両親」と並べて書くことがある。この組だけ、改善案に「使い分けているならそのままでよい」を添える
// (表記だけの違いの組に添えると、当てはまらない補足を毎回読ませるため)
const MEANING_PAIRS = new Set(['患者', '記録', '内服', '両親']);

function checkWording(report, issues, options = {}) {
  // 隔離・身体的拘束の法定文言を除外したテキストで表記ゆれ・用語統一を判定する
  const text = maskLegalWording(report.diff.physicianText);
  const q = (term, opts) => findQuotes(report, term, { ...opts, maskLegal: true });
  // 「痴呆」「精神分裂病」は記述上の配慮(層2)の例そのもので、形もはっきりしているので必須
  for (const [term, replacement] of PROHIBITED) if (text.includes(term)) { const r = q(term); add(issues, 'SR-PROHIBITED-TERM', sectionForText(report, term),`使用を避ける用語「${term}」があります。`, `「${replacement}」に直してください。`, r.quotes, r.pages); }
  // 「出来」は「でき」と並んで許容する
  const replacements = [['恐れ', 'おそれ'], ['だった。', 'であった。']];
  for (const [term, replacement] of replacements) {
    if (text.includes(term)) { const r = q(term); add(issues, 'SR-NOTATION-PREFERRED', sectionForText(report, term), `推奨基準と違う表記「${term}」があります。`, `「${replacement}」に直してください。`, r.quotes, r.pages); }
  }
  // 送り仮名の有無は許容し、「合」だけを「会」に直す。活用形も対象。
  for (const term of new Set(text.match(/立ち?合[わいうえおっ][ぁ-ゖー]*/g) || [])) {
    const r = q(term);
    add(issues, 'SR-NOTATION-PREFERRED', sectionForText(report, term), `推奨基準と違う表記「${term}」があります。`, `送り仮名はそのままで、「${term.replace('合', '会')}」に直してください。`, r.quotes, r.pages);
  }
  const contains = (term) => (term instanceof RegExp ? new RegExp(term.source).test(text) : text.includes(term));
  for (const [left, right, leftLabel = left] of CONSISTENCY_PAIRS) if (contains(left) && contains(right)) { const a = q(left, { limit: 2 }); const b = q(right, { limit: 2 }); add(issues, 'SR-NOTATION-INCONSISTENT', 'document', `「${leftLabel}」と「${right}」が混ざっています。`, typeof leftLabel === 'string' && MEANING_PAIRS.has(leftLabel) ? '同じ意味で使っている所は、どちらかにそろえてください。意味を使い分けているなら、そのままでかまいません。' : 'どちらかにそろえてください。', [...a.quotes, ...b.quotes], [...a.pages, ...b.pages]); }
  checkKinshipNotation(report, issues);
  checkQuotePeriods(report, issues);
  // 「再告知」は法令上ない用語(J-R03-104-1。強さは注意なので情報)
  if (text.includes('再告知')) { const r = q('再告知'); add(issues, 'CL-TERM-REKOKUCHI', sectionForText(report, '再告知'), '「再告知」は法令にない用語です。', '何をしたのか（延期していた告知を行った、入院形態の変更に伴って告知したなど）を、法令の言い方で記載してください。', r.quotes, r.pages); }
  const monthForms = [...text.matchAll(/([0-9０-９]+)(か月|箇月|ケ月|カ月|ヶ月)/g)].map((match) => match[2]);
  if (new Set(monthForms).size > 1 || monthForms.some((form) => form !== 'ヶ月')) { const r = q(/[0-9０-９]+(?:か月|箇月|ケ月|カ月)/g); add(issues, 'SR-NOTATION-MONTHS', 'document', '月数に「ヶ月」以外の書き方（「か月」など）があります。', '「ヶ月」にそろえてください。', r.quotes, r.pages); }
  // 数字の表記ルール(記入範囲のみ。テンプレート由来の数字は対象外)
  // 利用者が選択: 'hankaku'=すべて半角(既定) / 'mixed'=1文字は全角・2文字以上は半角
  if ((options.digitRule || 'hankaku') === 'mixed') {
    if (/[０-９]{2,}/.test(text)) { const r = q(/[０-９]{2,}/g); add(issues, 'SR-NOTATION-DIGITS', 'document', '2文字以上並んだ全角数字があります（画面で選んだ数字の表記では、2文字以上の数字は半角）。', '半角（0-9）に直してください。', r.quotes, r.pages); }
    if (/(?<![0-9A-Za-z.])[0-9](?![0-9.])/.test(text)) { const r = q(/(?<![0-9A-Za-z.])[0-9](?![0-9.])/g); add(issues, 'SR-NOTATION-DIGITS', 'document', '1文字だけの半角数字があります（画面で選んだ数字の表記では、1文字の数字は全角）。', '全角（０-９）に直してください。', r.quotes, r.pages); }
  } else if (/[０-９]/.test(text)) {
    const r = q(/[０-９]+/g); add(issues, 'SR-NOTATION-DIGITS', 'document', '全角数字があります（画面で選んだ数字の表記では、数字はすべて半角）。', '半角（0-9）に直してください。', r.quotes, r.pages);
  }
}

// 発言を引用したかぎかっこ。「…」のあとに話す動詞が続くもの(「と述べ」「との発言」など)と、行が「…」で始まり「…」(話し手)で終わるもの(主訴など)。
// 「…」と略記・「…」の欄・診断名は「…」。のような語の引用は発言ではないので数えない
const QUOTE = /「([^「」\n]+)」/g;
// 引用のすぐ後ろの話し手の書き添え。行末の引用は、書き添えがないか、話し手の続柄・立場を書いたときだけ発言とみなす(「（診断名）」のような注記は除く)
const SPEAKER = /^(?:（([^）\n]{1,10})）|\(([^)\n]{1,10})\))/;
// 書き添え全体が話し手の語(「・」「、」でつないだものも)のときだけ話し手とみなす(「（患者の診断名）」は注記)
const SPEAKER_WORD = '(?:患者|本人|父|母|妻|夫|兄|姉|弟|妹|娘|息子|家族|同胞|長男|長女|次男|次女|配偶者|友人|知人|上司|同僚|祖父|祖母)';
const SPEAKER_WORDS = new RegExp(`^${SPEAKER_WORD}(?:[・、]${SPEAKER_WORD})*$`);
// 「以下「法」という。」「AやBといった」「…と言われる」「…と言う診断名」は語の引用なので、「という」「といった」は話す名詞が続くときだけ、
// 「と言」は受け身でなく、「と言う」は文や句の終わりのときだけ数える
const SPEECH_AFTER = /^(?:という(?:発言|訴え|返答|返事|言葉|話)|との(?:発言|訴え|返答|返事|言葉|話)|と(?:述べ|言(?:っ|い|わ(?!れ)|え|う(?=[。、]|$))|話|訴え|語|叫|喚|返答|答え|返事|発言|繰り返|口に|漏ら|発し|呟|つぶや))/;
const SPEECH_LINE_END = /^[。、]?$/;
// 告示の文言を除いた文(maskLegalWording は除いた所を〓にする)で、引用が告示の文の中にあるか。
// 除く範囲は句点で終わるので、発言の中の句点で途切れても続きを告示の文として扱うよう、前にある引用は句点を数えずに見る
// 句点は元の文で数える(除いた文の終わりの句点も〓になるため)
// 告示の文言が引用より後ろにあっても、引用と同じ文の中(次の句点まで)にあれば除く
function insideLegalWording(maskedLine, originalLine, index, end) {
  const plain = originalLine.replace(/「[^「」]*」/g, (quote) => '・'.repeat(quote.length));
  if (maskedLine.slice(0, index).lastIndexOf('〓') > plain.slice(0, index).lastIndexOf('。')) return true;
  const next = plain.indexOf('。', end);
  return maskedLine.slice(end, next < 0 ? undefined : next + 1).includes('〓');
}

// 発言の文末の句点(。)の有無が混ざっていないか。文末が「！」「？」などの引用は、どちらにも数えない。
// 判定は告示の文言を除いた文で行い(長さは変わらない)、指摘に添える引用は元の文から取る
function checkQuotePeriods(report, issues) {
  const withPeriod = [];
  const without = [];
  for (const range of report.diff?.physicianRanges || []) {
    const original = String(range.text || '');
    const originalLines = original.split('\n');
    maskLegalWording(original).split('\n').forEach((line, lineIndex) => {
      for (const match of line.matchAll(QUOTE)) {
        const end = match.index + match[0].length;
        if (insideLegalWording(line, originalLines[lineIndex], match.index, end)) continue;
        const speaker = SPEAKER.exec(line.slice(end));
        const rest = line.slice(end + (speaker ? speaker[0].length : 0));
        const startsLine = line.slice(0, match.index).trim() === '';
        const speakerOk = !speaker || SPEAKER_WORDS.test(speaker[1] || speaker[2]);
        const atLineEnd = startsLine && speakerOk && SPEECH_LINE_END.test(rest.trim());
        if (!SPEECH_AFTER.test(rest) && !atLineEnd) continue;
        const last = match[1].trimEnd().slice(-1);
        // 長い発言は文末の側だけを引用に添える
        const shown = Math.min(match[0].length, 40);
        const entry = { quote: excerpt(originalLines[lineIndex], end - shown, shown, 6), page: pageForUnit(report, range.internal_id) };
        if (last === '。') withPeriod.push(entry);
        else if (!/[！？!?…‥」』）)、]/.test(last)) without.push(entry);
      }
    });
  }
  if (!withPeriod.length || !without.length) return;
  const shown = [...withPeriod.slice(0, 2), ...without.slice(0, 2)];
  add(issues, 'SR-NOTATION-INCONSISTENT', 'document', '発言を引用したかぎかっこの中で、文末に句点（。）を付けた所と付けていない所が混ざっています。', 'どちらかにそろえてください。', shown.map((entry) => entry.quote), shown.map((entry) => entry.page));
}

// 記入範囲のフォントと文字の大きさ。基準は様式の ＭＳ ゴシックと、厚生労働省の作成要領の12ポイント。
// 様式に元からある注意書き(10.5pt)やラベル(10pt)は記入範囲ではないので対象外(docs/REQUIREMENTS.md D11)
function checkFormatting(report, issues) {
  const { font, size, decoration } = inspectPhysicianFormatting(report);
  const quotesOf = (segments) => segments.slice(0, 3).map((segment) => excerpt(segment.unitText, segment.start, Math.min(segment.end - segment.start, 30), 10));
  const pagesOf = (segments) => segments.slice(0, 3).map((segment) => pageForUnit(report, segment.internalId));
  if (font.segments.length) {
    const names = [...font.values].join('、');
    // 出典にフォントの決まりはなく、様式の字体にそろえる推奨基準として持つ
    add(issues, 'CL-FONT-MISMATCH', 'document', `${EXPECTED_FONT_LABEL}以外のフォント（${names}）の文字が${font.segments.length}か所あります。`, `その文字を選んで、フォントを${EXPECTED_FONT_LABEL}にそろえてください。ほかの文書から貼り付けた文字は、元のフォントのまま残ることがあります。`, quotesOf(font.segments), pagesOf(font.segments));
  }
  if (size.segments.length) {
    const sizes = [...size.values].sort((a, b) => a - b).map((halfPoints) => `${halfPoints / 2}ポイント`).join('、');
    add(issues, 'KH-DOCUMENT-FORMAT', 'document', `12ポイント以外の大きさ（${sizes}）の文字が${size.segments.length}か所あります。`, 'その文字を選んで、文字の大きさを12ポイントにそろえてください。', quotesOf(size.segments), pagesOf(size.segments));
    withBasis(issues, '原則として文書作成ソフト等で作成(やむを得ない場合は手書き可。A4縦向き横書き、12ポイント、1行35〜40字・1ページ35〜40行程度)', { document: '記述上の配慮', section: '作成手段' });
  }
  if (decoration.segments.length) {
    // 出典に太字などの決まりはなく、様式の記入欄の書式にそろえる推奨基準として持つ
    const kinds = DECORATION_KEYS.filter((key) => decoration.values.has(key));
    const names = kinds.map((key) => DECORATION_LABELS[key]).join('・');
    // 見出しの段落や注書きの段落に続けて書くと、その書式のまま書かれる。当てはまる書式のときだけ添える
    const cause = kinds.includes('bold') ? '見出しの段落に続けて書くと、太字のままになります。' : kinds.includes('italic') ? '斜字体の注書きの段落に書くと、斜字体のままになります。' : '';
    add(issues, 'CL-TEXT-DECORATION', 'document', `${names}の文字が${decoration.segments.length}か所あります。`, `その文字を選んで、${names}を外してください。${cause}`, quotesOf(decoration.segments), pagesOf(decoration.segments));
  }
}

module.exports = { checkWording, checkFormatting };
