'use strict';

// AI 指摘の検証 — D13(ハルシネーション対策)。
// 指摘の点の番号が送った確かめる点にあるか、箇所・引用が対象レポートにあるかを確かめる(validateAiReview)。
// 確認できないものは破棄せず「根拠未確認(verify)」に降格し、必須は推奨へ格下げする。
// 表示側で「参考意見(AI)」かつ「根拠未確認」を明示できるよう source/verify を付す。
// rule_id と basis(根拠の基準文)を評価基準の文と照らしていた古い検証は、消した。

const SEVERITIES = new Set(['must', 'should', 'info']);
const SEVERITY_RANK = { should: 1, must: 2 };

// 照合の正規化(lib/shared/text-match.js)と「判断できない」一覧の鍵(lib/shared/finding-merge.js)は画面と共用
const { normalizeForMatch } = require('../shared/text-match');
const { notAssessableKey } = require('../shared/finding-merge');
const { BROAD_POINT_ITEMS, splitGroupName } = require('./aiplan');
const { LIFE_HISTORY_OMITTED } = require('../mask/lifehistory');
const { NOTE_MARKER } = require('../mask/templatenotes');
// 送らない節の置き換えの文。送る文に実在するが、レポートの記載ではないので引用として認めない。
// 一部だけを引いた引用も認めないよう、送った文から置き換えの文を除いた文にも引用があるかで見る
// アプリが送る文に入れた置き換えの文(医師が書いた文ではない)。引用の根拠にさせない
const APP_PLACEHOLDERS = [LIFE_HISTORY_OMITTED, NOTE_MARKER];
const withoutOmitted = (text) => APP_PLACEHOLDERS.reduce((result, placeholder) => result.split(placeholder).join('\n'), String(text));

function toQuoteArray(quote) {
  if (Array.isArray(quote)) return quote.filter((q) => typeof q === 'string' && q.trim());
  return typeof quote === 'string' && quote.trim() ? [quote] : [];
}

// AI の出力(JSON を取り出したもの)を、まとまりの判定(groups)と指摘(findings)に分ける。どの実行方式にも共通
// 形の崩れは捨てずに印を残し、validateAiReview が扱う:
// - findings がないときは指摘なしとして空、あるのに配列でない(形が崩れた)ときは null にし、検証で「点検が終わっていない」にする
// - groups はまとまりごとの判定。キーがない出力(AI の書き漏れ)は null にし、検証で「点検が終わっていない」にする
function splitAiOutput(parsed) {
  return {
    findings: Array.isArray(parsed?.findings) ? parsed.findings : (parsed?.findings === undefined ? [] : null),
    groups: Array.isArray(parsed?.groups) ? parsed.groups : null,
  };
}

// 正規化した引用がこれより短いときは、その箇所の文の中で1か所に決まるときだけ根拠を確かめたとみなす。
// 指示文は 20〜40字の引用を求めている(prompts/出力形式.md)。表紙の欄の短い値(ICD コード・「☑有」など)は欄の中で1か所なら通る
const MIN_QUOTE_LENGTH = 8;

function countInText(text, quote) {
  const haystack = normalizeForMatch(text);
  const needle = normalizeForMatch(quote);
  if (!needle) return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) count += 1;
  return count;
}

function quoteExistsInReport(reportText, quote) {
  const normalizedQuote = normalizeForMatch(quote);
  return normalizedQuote.length >= 2 && normalizeForMatch(reportText).includes(normalizedQuote);
}

// 出力の検証。送ったまとまり(plan.groups)ごとに判定がちょうど1つあるか、指摘の点の番号が送った点か、
// 引用が対象レポートにあるかを確かめる。重要度は点(生成物の判定項目の重要度)からアプリが決め、AI の申告は severity_original に残す。
// - 判定がないまとまり・判定が食い違って重なったまとまり・「問題あり」なのに指摘がないまとまりは、黙って捨てずに
//   「点検が終わっていない」(unfinished)に残す。
// - 送っていない点の番号の指摘、引用・箇所を確かめられない指摘は「根拠未確認」(verify)にし、必須は推奨へ下げる。
// - 「判断できない」は利用者が原本で確かめる一覧(notAssessable)に、まとまりの名前と理由で出す。
const GROUP_STATUSES = new Set(['問題あり', '問題なし', '該当しない', '判断できない']);

/**
 * @param {any} ai
 * @param {{plan?: any, passId?: string|null, reportText?: string, unnumberedReportText?: string, validSectionIds?: any,
 *   sectionTexts?: any, sectionAliases?: any, sectionCountTexts?: any}} [options]
 *   unnumberedReportText は送った全文から自動の段落番号を除いた文(番号を飛ばして段落をまたいだ引用を照らす。送らない)
 */
function validateAiReview(ai, {
  plan, passId = plan?.id || null, reportText = '', unnumberedReportText = '', validSectionIds = null, sectionTexts = null,
  sectionAliases = null, sectionCountTexts = null,
} = {}) {
  const groups = Array.isArray(plan?.groups) ? plan.groups : [];
  const groupByNumber = new Map(groups.map((group) => [group.number, group]));
  const pointByNumber = new Map(groups.flatMap((group) => group.points.map((point) => [point.number, { point, group }])));
  const allowedSections = validSectionIds ? new Set(validSectionIds) : null;
  // findings が配列でない(形が崩れた)ときは、指摘を返したかどうか分からないので、すべてのまとまりを終わっていない扱いにする
  // 指摘の配列の要素がオブジェクトでないもの(null など)があれば、読めない指摘があったので形が崩れたとみなす
  // 項目の型が崩れた指摘(message・point が文字列でない、also_points が配列でない など)も、読めない指摘として同じに扱う
  // (崩れた指摘でまとまりを閉じない)
  const isText = (value) => typeof value === 'string';
  const readable = (item) => item && typeof item === 'object' && !Array.isArray(item)
    && isText(item.message) && isText(item.point)
    && (item.also_points === undefined || (Array.isArray(item.also_points) && item.also_points.every(isText)))
    && (item.quote === undefined || isText(item.quote) || (Array.isArray(item.quote) && item.quote.every(isText)))
    && ['section_id', 'suggestion', 'severity'].every((key) => item[key] === undefined || item[key] === null || isText(item[key]));
  const findingsBroken = (ai?.findings != null && !Array.isArray(ai.findings))
    || (Array.isArray(ai?.findings) && ai.findings.some((item) => !readable(item)));
  const findingsMissing = ai?.findings === null;

  // まとまりの判定。同じ番号が2回以上あれば、同じ判定なら理由をつなぎ、違えば食い違いにする
  const states = new Map();
  const conflicts = new Set();
  const duplicates = new Set();
  const unknownGroups = [];
  for (const entry of Array.isArray(ai?.groups) ? ai.groups : []) {
    const number = Number(entry?.group);
    const status = String(entry?.status || '').trim();
    if (!groupByNumber.has(number) || !GROUP_STATUSES.has(status)) { unknownGroups.push(entry); continue; }
    const reason = String(entry?.reason || '').trim();
    const previous = states.get(number);
    if (!previous) { states.set(number, { status, reason }); continue; }
    duplicates.add(number);
    if (previous.status !== status) conflicts.add(number);
    else if (reason && !previous.reason.includes(reason)) previous.reason = [previous.reason, reason].filter(Boolean).join(' ／ ');
  }

  // 指摘
  const findings = [];
  // 指摘が当たる点(point と also_points)を持つまとまり。ここにあるまとまりだけが「問題あり」で閉じられる
  const findingGroups = new Set();
  const pointKey = (value) => String(value || '').normalize('NFKC').trim();
  for (const finding of Array.isArray(ai?.findings) ? ai.findings.filter(readable) : []) {
    const message = finding.message.trim();
    if (!message) continue;
    const reasons = [];
    const pointNumber = pointKey(finding.point);
    const hit = pointByNumber.get(pointNumber);
    if (!hit) reasons.push('点の番号を送った確かめる点に確認できない');
    // 同じ1つの欠陥が当たるほかの点。送った点だけを採り、送っていない番号は記録だけする
    const alsoNumbers = [...new Set((finding.also_points || []).map(pointKey).filter((number) => number && number !== pointNumber))];
    const alsoHits = alsoNumbers.map((number) => pointByNumber.get(number)).filter(Boolean);
    const ignoredAlso = alsoNumbers.filter((number) => !pointByNumber.has(number));
    const hits = [hit, ...alsoHits].filter(Boolean);
    for (const entry of hits) findingGroups.add(entry.group.number);
    // 箇所は、AI が日本語の見出しで書いたとき(legal_医療保護入院 など)に読み替える
    const writtenSection = String(finding?.section_id || 'document').trim() || 'document';
    const sectionId = allowedSections && !allowedSections.has(writtenSection) ? resolveSectionAlias(writtenSection, allowedSections, sectionAliases) : writtenSection;
    if (allowedSections && !allowedSections.has(sectionId)) reasons.push('section_idを対象レポートに確認できない');
    const quotes = toQuoteArray(finding?.quote);
    // 引用は、その箇所の文で照らす。箇所の文が空(中身が下の節に分かれた現病歴など)か、箇所が分からないときは、送った全文で照らす。
    // 引用がない・どれか1つでも見つからない引用は、根拠未確認にする(以前の検証はどれか1つあれば通した)
    const sectionText = sectionTexts && Object.hasOwn(sectionTexts, sectionId) ? String(sectionTexts[sectionId] || '') : '';
    const quoteSource = sectionText.trim() ? sectionText : String(reportText || '');
    // 箇所の文に見つからなくても、送った全文のどこかにあれば実在する引用とみなす(関係法規欄の文を本文の箇所として挙げた
    // ときなど。中身の正しい指摘が根拠未確認で軽くならないように)。逆に、箇所の文にあっても送った全文にない引用は
    // 実在とみなさない(AI が見ていない文。関係法規欄の節の文を足したときに決めた)。
    // 送った全文がないとき(検証だけを試すとき)は箇所の文で照らす
    const sent = String(reportText || '');
    const unnumbered = String(unnumberedReportText || '');
    const exists = (quote) => (sent.trim()
      ? quoteExistsInReport(sent, quote) || (unnumbered.trim() !== '' && quoteExistsInReport(unnumbered, quote))
      : quoteExistsInReport(quoteSource, quote));
    // 短い引用は、挙げた箇所の文の中で1か所に決まるときだけ通す。箇所の文にない(別の箇所の文を挙げた)・箇所の文が空のときは、
    // 照らした文(送った全文)の中で1か所かを見る。数える用の文(sectionCountTexts。表紙全体の文から同じセルの欄の重なりを
    // 除いたもの)があれば、箇所の文の代わりにそれで数える
    const countText = sectionCountTexts && Object.hasOwn(sectionCountTexts, sectionId) ? String(sectionCountTexts[sectionId] || '') : sectionText;
    const ambiguousShort = (quote) => {
      if (normalizeForMatch(quote).length >= MIN_QUOTE_LENGTH) return false;
      const scope = sectionText.trim() && quoteExistsInReport(sectionText, quote) ? countText : (sent.trim() ? sent : quoteSource);
      // 送った全文で数えるときは、番号を除いた文に引用があればその文で数える(正規化で番号の字と次の段落の頭がつながり、
      // ない一致が生まれるため)。番号を含めた引用だけ、送った全文で数える
      if (scope === sent && unnumbered.trim() && quoteExistsInReport(unnumbered, quote)) return countInText(unnumbered, quote) !== 1;
      return countInText(scope, quote) !== 1;
    };
    if (!quoteSource.trim()) reasons.push('引用を照らす対象レポートの文がない');
    else if (!quotes.length || !quotes.every(exists)) reasons.push('引用(quote)を対象レポートに確認できない');
    else if (APP_PLACEHOLDERS.some((placeholder) => sent.includes(placeholder)) && !quotes.every((quote) => quoteExistsInReport(withoutOmitted(sent), quote) || (unnumbered.trim() !== '' && quoteExistsInReport(withoutOmitted(unnumbered), quote)))) {
      reasons.push('アプリが入れた置き換えの文(送っていない節・様式の注書き)を引用している');
    }
    else if (quotes.some(ambiguousShort)) reasons.push('引用が短く、箇所の中の1か所に決まらない');
    // 引用が実在しても、挙げた箇所の文になかったものは記録する(根拠未確認にはしない。箇所の挙げ違いと分けるため)
    const elsewhere = Boolean(sectionText.trim()) && quotes.length > 0 && quotes.every(exists) && !quotes.every((quote) => quoteExistsInReport(sectionText, quote));
    const rawSeverity = SEVERITIES.has(finding?.severity) ? finding.severity : null;
    // 重要度は、当たる点(point と also_points)のうちいちばん重いもので決める(必須の点の欠陥を推奨の点にまとめても
    // 軽くならない)。送っていない点しかなければ決められないので、推奨を上限にする
    const decided = hits.length
      ? hits.map((entry) => entry.point.severity).reduce((heaviest, severity) => (SEVERITY_RANK[severity] > SEVERITY_RANK[heaviest] ? severity : heaviest))
      : 'should';
    const verify = reasons.length > 0;
    const main = hits[0]?.point;
    findings.push({
      source: 'ai',
      rule_id: hits.length ? [...new Set(hits.flatMap((entry) => entry.point.items))].join('、') : 'AI-未設定',
      rule_label: main ? main.label : null,
      point: pointNumber || null,
      also_points: alsoHits.map((entry) => entry.point.number),
      also_points_unknown: ignoredAlso,
      group: hits[0] ? hits[0].group.number : null,
      layer: hits.length ? Math.min(...hits.map((entry) => entry.point.layer)) : 0,
      severity: verify ? downgrade(decided) : decided,
      severity_original: rawSeverity,
      severity_adjusted: rawSeverity !== decided,
      severity_adjustment_reason: hits.length ? '重要度は確かめる点からアプリが決める(当たる点のうちいちばん重いもの)' : '確かめる点が分からないので推奨まで',
      section_id: sectionId,
      message,
      suggestion: String(finding?.suggestion || '').trim(),
      basis: [...new Set(hits.map((entry) => entry.point.basis))].join('／'),
      basis_source: main ? main.source : null,
      basis_parts: main ? basisParts([main]) : [],
      basis_others: otherSources(main, hits.slice(1).map((entry) => entry.point)),
      quote: quotes,
      quote_outside_section: elsewhere,
      verify,
      verify_reasons: reasons,
    });
  }

  // まとまりごとの状態と、点検が終わっていないもの
  const groupStates = [];
  const unfinished = [];
  const notAssessable = [];
  for (const group of groups) {
    const state = states.get(group.number);
    let status = state?.status || null;
    /** @type {string|null} */
    let note = null;
    if (findingsBroken || findingsMissing) {
      status = null;
      note = 'AIの返答の形式が崩れていて、指摘を読み取れなかったため';
    } else if (conflicts.has(group.number)) {
      status = null;
      note = 'AIの判定が互いに矛盾しているため';
    } else if (!state) {
      note = 'AIから判定が返ってこなかったため';
    } else if (status === '問題あり' && !findingGroups.has(group.number)) {
      // 指摘の point にも also_points にもこのまとまりの点がない。理由の文で別の指摘を指していても閉じない
      // (理由の文から番号を拾うと、関係のない番号でも閉じてしまうため)
      status = null;
      note = 'AIの判定は「問題あり」でしたが、対応する指摘がないため';
    } else if (status !== '問題あり' && findingGroups.has(group.number)) {
      // 指摘は具体的な中身があるので残し、まとまりは問題ありとして数える(判定の食い違いは記録する)
      note = `AIの判定(${status})と指摘が食い違う`;
      status = '問題あり';
    } else if (duplicates.has(group.number)) {
      note = 'AIが同じまとまりの判定を2回以上返した(同じ判定なので理由をつないだ)';
    }
    const items = [...new Set(group.points.flatMap((point) => point.items))];
    const reason = state?.reason || '';
    groupStates.push({ pass_id: passId, group: group.number, name: group.name, status, reason, note, items });
    if (!status) {
      unfinished.push({ pass_id: passId, group: group.number, name: group.shownName || group.name, reason: note, items });
      continue;
    }
    // 判断できないまとまりと、問題ありのまとまりの理由に書かれた判断できない点は、利用者が原本で確かめる一覧へ
    // 問題ありの理由のうち、確かめられなかった点を書いたもの(「判断できない」「確かめられない」など)だけを一覧に出す。
    // 問題の説明だけの理由は出さない
    const uncheckedReason = /判断でき|確かめられ|確認でき|分からな|わからな|不明/.test(reason);
    if (status === '判断できない' || (status === '問題あり' && reason && uncheckedReason)) {
      notAssessable.push({
        // 一覧の重複排除は rule_id と basis で行うので、回とまとまりを basis の頭に入れて、回・まとまりごとに分ける
        rule_id: items.join('、'),
        rule_label: groupLabel(group.shownName || group.name),
        basis: `回 ${passId} まとまり ${group.number}: ${group.points.map((point) => point.basis).join('／')}`,
        reason: status === '判断できない' ? (reason || 'AIが理由を返しませんでした。') : `指摘とは別に、AIが判断できなかった点：${reason}`,
        group: group.number,
        pass_id: passId,
        partial: status === '問題あり',
      });
    }
  }
  return { findings, groupStates, unfinished, notAssessable, unknownGroups, findingsBroken: findingsBroken || findingsMissing };
}

// AI が書いた箇所の名前を、送った名前の一覧(prompts/出力形式.md の {{箇所の名前}})に読み替える。読み替えられなければそのまま返す。
// - 日本語の見出しで書いた名前(legal_医療保護入院・body.入院後経過 など)
// - 一覧の書き方のまま、かっこごと写した名前(body.post_admission(＜入院後経過＞))
// - 見出しだけの名前(＜入院後経過＞・＜医療保護入院＞・表紙・全体)。本文と関係法規欄の両方に同じ見出しがあれば読み替えない
const SECTION_WORDS = Object.freeze({ 表紙: 'cover', 全体: 'document' });
function resolveSectionAlias(written, allowedSections, sectionAliases) {
  const key = (value) => String(value || '').normalize('NFKC').replace(/[\s<>＜＞【】()（）]/g, '');
  const aliases = sectionAliases || {};
  // かっこの中の見出しが、その名前の見出しと合うときだけ読み替える(body.post_admission(＜医療保護入院＞) のような
  // 食い違った組は読み替えず、根拠未確認に残す)
  const withParen = /^([A-Za-z_.]+)\s*\((.*)\)$/.exec(written.normalize('NFKC'));
  if (withParen) {
    const [, id, inner] = withParen;
    const innerKey = key(inner);
    const sameHeading = aliases[`body.${innerKey}`] === id || aliases[`legal_${innerKey}`] === id || SECTION_WORDS[innerKey] === id;
    return allowedSections.has(id) && sameHeading ? id : written;
  }
  const whole = key(written);
  if (aliases[whole]) return aliases[whole];
  if (SECTION_WORDS[whole] && allowedSections.has(SECTION_WORDS[whole])) return SECTION_WORDS[whole];
  if (/^[A-Za-z]/.test(whole)) return written;
  const candidates = [...new Set([aliases[`body.${whole}`], aliases[`legal_${whole}`]].filter(Boolean))];
  return candidates.length === 1 ? candidates[0] : written;
}

// まとまりの名前(「資料: 論点」)を画面の名前にする。論点がないときは資料名だけ
// 画面の「根拠・詳細」で出典ごとに段を分けるための形。点を出典(資料 › 論点)ごとにまとめ、渡した順に並べる(指摘では主な点だけを渡す)。
// 記載チェックと分担して欄全体を確かめる点のうち判定項目の多いもの(関係法規欄の全体など)は、指摘と関係のない文まで
// 並ぶので、何を確かめる点かの閲覧用の文(表示文)があればそれを出し、なければ文を出さず項目の数だけを持つ(omitted。画面は出典だけを出す)。basis(つないだ文)は記録・重複の判定のためにそのまま残す
function basisParts(points) {
  const parts = [];
  for (const point of points) {
    const source = point.source || null;
    const key = source ? [source.document, source.section].join('|') : '';
    let part = parts.find((entry) => entry.key === key);
    if (!part) { part = { key, source, texts: [], omitted: 0 }; parts.push(part); }
    if (point.origin === '両方の見ない部分' && (point.items || []).length >= BROAD_POINT_ITEMS && !point.displayed) {
      part.omitted += point.items.length;
      continue;
    }
    for (const text of Array.isArray(point.basisTexts) && point.basisTexts.length ? point.basisTexts : [point.basis]) {
      // 資料の太字の印(**)は、画面では記号のまま出るので外す。利用者が書いた追加ルールの文は、記号も中身なので残す
      const shown = point.origin === '追加ルール' ? text : String(text || '').replace(/\*\*/g, '');
      for (const line of basisLines(shown)) if (!part.texts.includes(line)) part.texts.push(line);
    }
  }
  return parts.map(({ source, texts, omitted }) => ({ source, texts: sharedPrefixOnce(texts), omitted }));
}

// 画面の「根拠・詳細」の「ほかの根拠」に名前だけを並べる出典。同じ欠陥が当たるほかの点(also_points)の根拠の文まで並べると、
// 指摘と関係の薄い文が長く続き、主な点の根拠を探しにくくなるため、文は出さない(文は評価基準の画面で読める)。
// 主な点と同じ出典と、出典の分からない点は名前が増えないので並べない
function otherSources(main, points) {
  const key = (source) => [source.document, source.section].join('|');
  const seen = new Set(main?.source ? [key(main.source)] : []);
  const sources = [];
  for (const point of points) {
    const source = point.source;
    if (!source || !(source.document || source.section) || seen.has(key(source))) continue;
    seen.add(key(source));
    sources.push(source);
  }
  return sources;
}

// 画面の「根拠・詳細」で1行ずつ出す単位。資料の箇条書き(「 - ア …」)と注(「※1 …」)は、台帳で1行につながっているので、
// 行に分け直す(つながったままだと、ア〜オの要件や注がどこで切れるか読み取れないため)。文そのものは変えない
function basisLines(text) {
  return String(text || '').split(/(?<![0-9A-Za-z])\s+-\s+(?![0-9A-Za-z])|\s+(?=※)/).map((line) => line.trim()).filter(Boolean);
}

// 同じ出典の根拠の文が3つ以上、同じ長い書き出し(「医療保護入院で、2024年4月1日に入院中か同日以後に入院した者の場合」など)で
// 始まるときは、書き出しを1回だけ出し、残りを「…」で続ける(同じ前置きを何度も読ませないため)
const SHARED_PREFIX_MIN = 20;
function sharedPrefixOnce(texts) {
  if (texts.length < 3) return texts;
  let prefix = texts[0];
  for (const text of texts.slice(1)) {
    let length = 0;
    while (length < prefix.length && length < text.length && prefix[length] === text[length]) length += 1;
    prefix = prefix.slice(0, length);
  }
  // 読点か「場合」の所でだけ切る(数字や語の途中で切ると、続きの行が読めなくなるため)
  const comma = prefix.lastIndexOf('、') + 1;
  const head = comma >= SHARED_PREFIX_MIN ? prefix.slice(0, comma) : (/場合$/.test(prefix) ? prefix : '');
  if (head.length < SHARED_PREFIX_MIN || texts.some((text) => text.length <= head.length)) return texts;
  return [head, ...texts.map((text) => `…${text.slice(head.length)}`)];
}

function groupLabel(name) {
  const { document, section } = splitGroupName(name);
  if (!section) return document || '';
  return document ? `${document}・${section}` : section;
}

function downgrade(severity) { return severity === 'must' ? 'should' : severity; }

module.exports = {
  basisParts,
  groupLabel,
  normalizeForMatch,
  notAssessableKey,
  quoteExistsInReport,
  splitAiOutput,
  validateAiReview,
};
