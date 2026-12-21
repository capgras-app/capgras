'use strict';
// 指摘一覧の描画(まとまり・1枚にまとめる指摘・根拠・件数のまとめ・AIの指摘の1枚)。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

// 文言の決まった文(記載チェックの指摘の文・改善案、評価基準の根拠)を1文ずつに分ける。文の途中で折り返すと
// 読みにくいため(docs/画面/指摘一覧.md)。括弧の中の「。」(引用など)では分けない。AIが書いた文には使わない
const SENTENCE_OPEN = '「『（(【［[';
const SENTENCE_CLOSE = '」』）)】］]';
function splitSentences(text) {
  const value = String(text ?? '');
  const sentences = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (SENTENCE_OPEN.includes(char)) depth += 1;
    else if (SENTENCE_CLOSE.includes(char)) depth = Math.max(0, depth - 1);
    else if (char === '。' && depth === 0 && index + 1 < value.length) {
      sentences.push(value.slice(start, index + 1));
      start = index + 1;
    }
  }
  sentences.push(value.slice(start));
  return sentences.map((sentence) => sentence.trim()).filter(Boolean);
}

// 文を element の末尾に足す(文字は textContent と同じく文字列として入れる)。文節での折り返し(CSS の auto-phrase)は
// 「①→②→…→⑩の」のような矢印でつながった並びを1つの文節とみなして途中で折らず、並びごと次の行へ送るため、
// 行に余白があっても前後の文が短く折れる。矢印の後ろでは改行してよいことにする(<wbr>)
function appendBreakableText(element, text) {
  String(text ?? '').split(/(?<=→)/).forEach((part, index) => {
    if (index) element.append(document.createElement('wbr'));
    element.append(part);
  });
  return element;
}

// 1文ずつ改行して、element の中身を入れ替える
function appendSentences(element, text) {
  element.replaceChildren();
  splitSentences(text).forEach((sentence, index) => {
    if (index) element.append(document.createElement('br'));
    appendBreakableText(element, sentence);
  });
  return element;
}

// 表紙の欄の番号(①〜⑳と、⑦-2 のような枝番)。AI は「⑦－2」のように全角の線で書くことがあるので、線の形は問わない
const FIELD_NUMBER = /([①-⑳])(?:\s*[-－ー‐‑‒–—―−ｰ]\s*([0-9０-９])(?![0-9０-９]))?/g;
const FIELD_OPEN = '(（';
const FIELD_CLOSE = ')）';
const FIELD_AFTER_NUMBER = '(（のにをもはがとや・、。／';
// 欄を太字にする長さの上限。これより長い区切りは、欄の名前でなく文の続きまで含むので、番号だけを太字にする
const FIELD_SEGMENT_MAX = 60;

function fieldKey(circled, branch) {
  return branch ? `${circled}-${String(branch).replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))}` : circled;
}

// 指摘の文・改善案・引用に出てくる欄の番号
function fieldNumbersIn(texts) {
  const keys = new Set();
  for (const text of texts) for (const match of String(text ?? '').matchAll(FIELD_NUMBER)) keys.add(fieldKey(match[1], match[2]));
  return keys;
}

// 根拠の文のうち、keys の欄の番号から始まる欄の名前の位置。括弧の外の「、」「。」「・」「／」・「の全て」・次の欄の番号の手前か、欄の名前の後ろの括弧の閉じまで
function fieldRanges(text, keys) {
  const ranges = [];
  for (const match of text.matchAll(FIELD_NUMBER)) {
    if (!keys.has(fieldKey(match[1], match[2]))) continue;
    const start = match.index;
    const numberEnd = start + match[0].length;
    let depth = 0;
    let end = numberEnd;
    // 番号のすぐ後ろが括弧・助詞・区切りなら、続くのは欄の名前でなく文の補足や続きなので、番号だけにする
    const numberOnly = FIELD_AFTER_NUMBER.includes(text[numberEnd] ?? '');
    while (!numberOnly && end < text.length) {
      const char = text[end];
      if (FIELD_OPEN.includes(char)) depth += 1;
      else if (FIELD_CLOSE.includes(char)) {
        // 番号が括弧の中にあるときは、その括弧の閉じで欄の名前が終わる
        if (depth === 0) break;
        depth -= 1;
        // 欄の名前の後ろの括弧(氏名、指定医番号など)が閉じたら、そこで欄の名前が終わる
        if (depth === 0) { end += 1; break; }
      } else if (depth === 0 && ('、。・／'.includes(char) || text.startsWith('の全て', end) || /[①-⑳]/.test(char))) break;
      end += 1;
    }
    if (ranges.length && start < ranges.at(-1).end) continue;
    ranges.push({ start, end: numberOnly || end - start > FIELD_SEGMENT_MAX ? numberEnd : end });
  }
  return ranges;
}

// 1文ずつ改行し、keys の欄を本文の色の太字にする(文は1字も変えない。指摘に出てくる欄を長い列挙の中から探す手間を省くため)
function appendSentencesWithFields(element, text, keys) {
  if (!keys.size) return appendSentences(element, text);
  element.replaceChildren();
  splitSentences(text).forEach((sentence, index) => {
    if (index) element.append(document.createElement('br'));
    let at = 0;
    for (const { start, end } of fieldRanges(sentence, keys)) {
      if (start > at) appendBreakableText(element, sentence.slice(at, start));
      element.append(Object.assign(document.createElement('span'), { className: 'basis-field', textContent: sentence.slice(start, end) }));
      at = end;
    }
    if (at < sentence.length) appendBreakableText(element, sentence.slice(at));
  });
  return element;
}

function renderFindings(allFindings) {
  const { findings, skipped } = splitSkippedFindings(allFindings);
  const counts = { must: 0, should: 0 };
  for (const finding of findings) counts[finding.severity] = (counts[finding.severity] || 0) + 1;
  renderFindingSummary(elements.findingSummary, elements.findingTotal, findings.length, counts, 0, skipped.length);
  elements.jumpLocalCount.textContent = `${findings.length}件`;
  elements.findingsList.replaceChildren();
  if (!allFindings.length) {
    elements.findingsList.append(makeEmptyFindings('記載チェックの指摘はありません'));
    return;
  }
  if (skipped.length) elements.findingsList.append(makeSkipControls('local', findings.length, skipped));
  elements.findingsList.append(...renderFindingGroups(placeSkipNotice(allFindings, findings, 'local'),
    (entry) => (entry.items ? renderMergedFinding(entry) : renderFinding(entry))));
}

// まとまりは文書の上から(サーバーが付ける section_order)、まとまりの中は 必須→推奨 の順
// (Word を上から直していく流れに合わせる。記載チェックとAIの指摘で同じ。docs/画面/指摘一覧.md)
function renderFindingGroups(entries, renderOne) {
  const documentOrder = (finding) => (Number.isFinite(finding.section_order) ? finding.section_order : Number.MAX_SAFE_INTEGER);
  const sorted = [...entries].sort((left, right) => documentOrder(left) - documentOrder(right)
    || (severity[left.severity]?.rank ?? 9) - (severity[right.severity]?.rank ?? 9));
  const groups = new Map();
  for (const finding of sorted) {
    const section = finding.section || finding.section_id || '文書全体';
    if (!groups.has(section)) groups.set(section, []);
    groups.get(section).push(finding);
  }
  return [...groups].map(([section, groupFindings]) => {
    const group = document.createElement('section');
    group.className = 'finding-group';
    const heading = document.createElement('h4');
    // 件数は見出しの名前と分けて、灰色の補足で添える
    const groupCount = document.createElement('span');
    groupCount.className = 'group-count';
    groupCount.textContent = `${groupFindings.filter((entry) => !entry.skipNotice).length}件${groupFindings.some((entry) => entry.skipNotice) ? `・スキップ ${groupFindings.filter((entry) => entry.skipNotice).length}件` : ''}`;
    heading.dataset.section = section;
    heading.append(...groupHeadingParts(section), groupCount);
    group.append(heading, ...mergeFieldFindings(groupFindings).map((entry) => ((entry.skipNotice || entry.items?.[0].skipNotice) ? makeSkipNoticeRow(entry) : renderOne(entry))));
    return group;
  });
}

// まとまりの見出しは「表紙 › ⑩行動制限」のように、文書のどの部分かを灰色の普通の太さで前に置き、欄の名前だけを太字にする
// (部分と欄の名前が同じ太さで続くと1つの語に読め、「本文」だけのまとまりと「本文 文字数欄」の境が分かりにくかったため)。
// 部分だけの名前のまとまり(性別・本文全体の指摘など)は「本文 › 本文全体」とする
const GROUP_HEADING_PARTS = ['表紙', '関係法規', '本文'];
function groupHeadingParts(section) {
  const space = section.indexOf(' ');
  const part = GROUP_HEADING_PARTS.includes(section) ? section : (space > 0 ? section.slice(0, space) : '');
  if (!GROUP_HEADING_PARTS.includes(part)) return [section];
  const partLabel = document.createElement('span');
  partLabel.className = 'group-part';
  partLabel.textContent = part;
  const separator = document.createElement('span');
  separator.className = 'group-separator';
  separator.setAttribute('aria-hidden', 'true');
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  separator.innerHTML = SEPARATOR_ICON;
  return [partLabel, separator, part === section ? `${section}全体` : section.slice(space + 1)];
}

// 同じ基準で欄だけが違う指摘は1枚にまとめ、欄の名前を札で並べる(表紙の記載漏れが10件並び
// 一覧が長くなっていた)。まとめるのはここに文を用意した基準だけで、サーバーが欄の名前(field_label)を付けたもの。
// Word のコメントは欄ごとのまま(画面の表示だけをまとめる)
const MERGED_FINDING_TEXT = {
  'CL-COVER-BLANK': { message: '次の欄が記載されていないか、読み取れません。', suggestion: '記載されていない場合は、その欄に記載してください。記載済みの場合は、今の表紙の内容を、未記入の様式に転記してください。表の行・欄や書き方が元の様式と異なると、読み取れないことがあります。' },
};

function mergeFieldFindings(findings) {
  const entries = [];
  const merged = new Map();
  for (const finding of findings) {
    if (!finding.field_label || !MERGED_FINDING_TEXT[finding.rule_id]) {
      entries.push(finding);
      continue;
    }
    const key = `${finding.rule_id}|${finding.severity}|${Boolean(finding.skipNotice)}`;
    if (!merged.has(key)) {
      const entry = { items: [] };
      merged.set(key, entry);
      entries.push(entry);
    }
    merged.get(key).items.push(finding);
  }
  // 1件だけなら普段の形のまま
  return entries.map((entry) => (entry.items?.length === 1 ? entry.items[0] : entry));
}

function renderMergedFinding({ items }) {
  const [first] = items;
  const text = MERGED_FINDING_TEXT[first.rule_id];
  const article = document.createElement('article');
  article.className = 'finding';
  if (first.skip_key) article.dataset.skipKey = first.skip_key;
  const badges = document.createElement('div');
  badges.className = 'finding-badges';
  const severityValue = severity[first.severity] || severity.should;
  const [name, meta] = makeFindingMeta(first);
  const where = `${items.length}か所`;
  if (meta) meta.textContent += ` ・ ${where}`;
  badges.append(makeBadge(severityValue.label, severityValue.className), name,
    meta || Object.assign(document.createElement('span'), { className: 'finding-meta', textContent: where }));
  const message = appendSentences(Object.assign(document.createElement('p'), { className: 'finding-message' }), text.message);
  const fields = document.createElement('ul');
  fields.className = 'field-tags';
  fields.setAttribute('aria-label', '対象の欄');
  for (const finding of items) fields.append(Object.assign(document.createElement('li'), { textContent: finding.field_label }));
  article.append(badges, message, fields, makeSuggestion(text.suggestion, { sentences: true }));
  const keys = items.filter((finding) => finding.skip_key);
  if (keys.length) appendSkipToLastRow(article, makeSkipButton(items, `${items.length}件をスキップ`, `「${first.rule_label || '指摘'}」${items.length}件をスキップ`));
  return article;
}

// incomplete: 失敗した回があるときは「問題なし」の印を付けず、灰色の文にする(上の失敗の帯と食い違わないように)
function makeEmptyFindings(text, { incomplete = false } = {}) {
  const empty = document.createElement('div');
  empty.className = incomplete ? 'empty-findings incomplete' : 'empty-findings';
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  if (!incomplete) empty.innerHTML = CHECK_ICON;
  empty.append(text);
  return empty;
}

// 引用の帯。引用がなければ何も足さない
function appendQuotes(article, finding) {
  const quotes = Array.isArray(finding.quote) ? finding.quote : (finding.quote ? [finding.quote] : []);
  if (!quotes.length) return;
  const quoteBlock = document.createElement('div');
  quoteBlock.className = 'finding-quotes';
  for (const text of quotes) {
    const q = document.createElement('blockquote');
    q.textContent = text;
    quoteBlock.append(q);
  }
  article.append(quoteBlock);
}

function renderFinding(finding) {
  const article = document.createElement('article');
  article.className = 'finding';
  if (finding.skip_key) article.dataset.skipKey = finding.skip_key;
  const badges = document.createElement('div');
  badges.className = 'finding-badges';
  const severityValue = severity[finding.severity] || severity.should;
  badges.append(makeBadge(severityValue.label, severityValue.className), ...makeFindingMeta(finding));
  const message = document.createElement('p');
  message.className = 'finding-message';
  appendSentences(message, finding.message);
  article.append(badges, message);
  appendQuotes(article, finding);
  // 改善案がなければ行を出さない(AIの指摘とそろえる)
  if (finding.suggestion) article.append(makeSuggestion(finding.suggestion, { sentences: true }));
  appendFindingFoot(article, finding);
  return article;
}

// 基準ID(rule_id)は画面に出さない。利用者が使う場面がないため
function appendRuleDetails(article, finding) {
  if (!finding.basis) return;
  const details = document.createElement('details');
  details.className = 'rule-details';
  const summary = document.createElement('summary');
  summary.textContent = '根拠・詳細';
  details.append(summary);
  // AIの指摘は、主な点の根拠を出典ごとの段で出す(出典を太字の1行目、根拠の文を1つずつ下に)。欄全体をまとめて確かめる点は
  // 指摘と関係のない文まで並ぶので、文を出さず出典だけを書く(docs/画面/指摘一覧.md)。basis_parts のない結果は従来の形で出す
  const sourceText = (part) => (part?.source ? [part.source.document, part.source.section].filter(Boolean).join(' › ') : '');
  const parts = Array.isArray(finding.basis_parts) ? finding.basis_parts.filter((part) => part?.texts?.length || (part?.omitted > 0 && sourceText(part))) : [];
  // 同じ欠陥が当たるほかの点は、出典の名前だけを最後の1行に並べる(文まで並べると、主な点の根拠を探しにくくなるため)
  const others = Array.isArray(finding.basis_others) ? [...new Set(finding.basis_others.map((source) => sourceText({ source })).filter(Boolean))] : [];
  if (parts.length || others.length) {
    const wrap = Object.assign(document.createElement('div'), { className: 'basis-parts' });
    // 表紙の決まりは欄を1文に並べて長いので、指摘に出てくる欄を太字にする
    const quotes = Array.isArray(finding.quote) ? finding.quote : [finding.quote];
    const fields = fieldNumbersIn([finding.message, finding.suggestion, ...quotes]);
    for (const part of parts) {
      const block = document.createElement('p');
      block.className = 'basis-part';
      const where = sourceText(part);
      if (where) block.append(Object.assign(document.createElement('span'), { className: 'basis-source', textContent: where }));
      // 表紙の決まりは、日付の一致など表紙でない見出しの下にもあるので、根拠の文でも見る
      for (const text of part.texts || []) block.append(appendSentencesWithFields(Object.assign(document.createElement('span'), { className: 'basis-text' }), text, (where + text).includes('表紙') ? fields : new Set()));
      wrap.append(block);
    }
    if (others.length) wrap.append(Object.assign(document.createElement('p'), { className: 'basis-others', textContent: `ほかの根拠：${others.join('、')}` }));
    details.append(wrap);
  } else if (finding.basis) {
    const basis = document.createElement('p');
    // 出典(どの評価基準のどの見出しか)が分かれば添える。丸数字だけでは何の項目番号か分からないため
    const source = finding.basis_source;
    const where = source ? [source.document, source.section].filter(Boolean).join(' › ') : '';
    // 「根拠・詳細」を開いた中なので「根拠：」は付けない。1行目に出典(太字)、2行目に根拠の本文
    if (where) {
      const label = Object.assign(document.createElement('span'), { className: 'basis-source', textContent: where });
      basis.append(label, appendSentences(Object.assign(document.createElement('span'), { className: 'basis-text' }), finding.basis));
    } else {
      appendSentences(basis, finding.basis);
    }
    details.append(basis);
  }
  article.append(details);
}

// 評価基準名は黒の太字(14px)、ページは補足の文字で並べる。層の名前(公的基準・推奨基準)は出さない:
// 直す強さは重要度で分かり、AIの指摘の出典は「根拠・詳細」で読めるため(docs/画面/指摘一覧.md)
function makeFindingMeta(finding) {
  const label = finding.rule_label || '評価基準に基づく指摘';
  const name = Object.assign(document.createElement('span'), { className: 'finding-name', textContent: label });
  if (!Number.isInteger(finding.page)) return [name];
  // 引用が2つ以上のページにわたる指摘(表記ゆれなど)は、どのページも並べる。最初のページだけでは離れた所の引用を探せないため
  const pages = Array.isArray(finding.pages) && finding.pages.length > 1 && finding.pages.every(Number.isInteger) ? finding.pages : [finding.page];
  const meta = Object.assign(document.createElement('span'), { className: 'finding-meta', textContent: `${pages.map((page) => `p.${page}`).join('、')}付近` });
  return [name, meta];
}

// 「改善案」は左の列、文は右の列に置く。折り返した行も本文の書き出しにそろう(docs/画面/指摘一覧.md)
// sentences: 文言の決まった改善案(記載チェック)は1文ずつ改行する。AIが書いた改善案はそのまま出す
function makeSuggestion(text, { sentences = false } = {}) {
  const suggestion = document.createElement('p');
  suggestion.className = 'suggestion';
  const label = document.createElement('strong');
  label.textContent = '改善案';
  const body = document.createElement('span');
  if (sentences) appendSentences(body, text);
  else appendBreakableText(body, text);
  suggestion.append(label, body);
  return suggestion;
}

// 件数のまとめ: 総数は一覧の見出しの横に出し、ここには重要度の内訳(0件も出す。0件は灰)を並べる。
// 根拠未確認は総数の内数なので「うち」として2行目に出す
function renderFindingSummary(container, totalElement, total, counts, unverifiedCount, skippedCount = 0) {
  totalElement.textContent = skippedCount ? `表示中 ${total}件・スキップ ${skippedCount}件` : `${total}件`;
  const row = document.createElement('div');
  row.className = 'summary-row';
  row.append(...Object.entries(severity).map(([key, value]) => makeBadge(`${value.label} ${counts[key] || 0}`, `${value.className}${counts[key] ? '' : ' is-zero'}`)));
  container.replaceChildren(row);
  if (unverifiedCount) {
    const note = document.createElement('p');
    note.className = 'summary-note';
    note.textContent = `うち根拠が見つからない ${unverifiedCount}件`;
    container.append(note);
  }
}

// 同じ指摘をまとめる決まりと「判断できない」一覧の鍵は、サーバーと共用の lib/shared/finding-merge.js にある(サーバーが /finding-merge.js として配り、index.html が先に読む)。
// 画面の一覧と保存した Word で件数・重要度が食い違わないよう、ここに写しを置かない
function mergeFindingsByPriority(findings) {
  return window.FindingMerge.mergeFindings(findings);
}

function notAssessableKey(item) {
  return window.FindingMerge.notAssessableKey(item);
}

function renderAiFinding(finding) {
  const article = document.createElement('article');
  article.className = 'finding';
  if (finding.skip_key) article.dataset.skipKey = finding.skip_key;
  const badges = document.createElement('div');
  badges.className = 'finding-badges';
  const severityValue = severity[finding.severity] || severity.should;
  // AIの指摘だけの一覧なので「AI」の印は付けない(見出しと注意書きで示す)
  badges.append(makeBadge(severityValue.label, severityValue.className));
  if (finding.verify) badges.append(makeHelpBadge('根拠が見つからない', 'badge verify', 'AIが挙げた根拠や引用がレポートに見つからないため、AIの誤認の可能性があります'));
  badges.append(...makeFindingMeta(finding));
  const message = document.createElement('p');
  message.className = 'finding-message';
  appendBreakableText(message, finding.message);
  article.append(badges, message);
  appendQuotes(article, finding);
  if (finding.suggestion) article.append(makeSuggestion(finding.suggestion));
  appendFindingFoot(article, finding);
  return article;
}
