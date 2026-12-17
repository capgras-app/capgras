'use strict';

// 行動制限の記載チェック(⑩の設問と本文、開始・解除の日時、告示の理由の文言、解除の理由)

const { add } = require('./issues');
const { coverMarks } = require('../docx/covermarkers');
const { LEGAL_REASON, reasonKey, reasonsIn } = require('./legalreason');
const { admissionSpan } = require('./coverfields');
const { meaningfulText, questionRef } = require('./legalrows');
const { bodyDateTokens, bodyParagraphs } = require('./bodytext');

// 本文の隔離・身体的拘束の解除が、入院日や、どの開始よりも前(E201)。
// 見るのは＜入院時の状況＞＜入院後経過＞の文。出来事の日付は、同じ文の中でその語より前にある最後の日付(時刻があれば時刻も)。
// 文に日付がなく「同日」「同時刻」があれば前の文の日付を使う。日付から出来事までの間に「翌日」「2日後」「その後」などが
// あるとき、日付の分からないときは確かめない。月日だけの日付の年は⑥の入院期間から補い、決まらなければ確かめない。
// 隔離と身体的拘束は別々に見る。複数回あるときは、どの開始よりも前の解除だけを出す(誤った対にしないため)。
// 行わなかった・まだの開始・解除(「解除することはできなかった」「解除せず」「解除を検討」など)は出来事にしない。
// 語のあと、次の読点か文の終わりまでに打ち消し・予定の言い方があれば外す
const RESTRAINT_EVENT = /(隔離|身体的拘束|拘束)(?:を|は|も|の)?(開始|解除)/g;
const RESTRAINT_NOT_DONE = /な(?:かっ|い|く|し)|ず|せん|ぬ|見送|見合わ|検討|予定|方針|目標|目指|可否|基準|条件|困難|延期|よう|たい|べき|至らな|試み|考慮|向け/;

function restraintEvents(report, span) {
  const events = [];
  for (const id of ['on_admission', 'post_admission']) {
    const section = report.body?.sections?.[id];
    if (!section?.present) continue;
    // 前の欄の日付は引き継がない
    /** @type {{iso: string, minutes: number|null}|null} */
    let previous = null;
    const text = String(section.physician_text || section.text || '').normalize('NFKC');
    for (const sentence of text.split(/[。\n]/)) {
      const tokens = bodyDateTokens(sentence, span);
      for (const match of sentence.matchAll(RESTRAINT_EVENT)) {
        const clause = sentence.slice(match.index + match[0].length).split(/[、,]/)[0];
        if (RESTRAINT_NOT_DONE.test(clause)) continue;
        const before = tokens.filter((token) => token.at < match.index);
        const dateIndex = before.findLastIndex((token) => token.kind === 'date');
        /** @type {{iso: string, minutes: number|null}|null} */
        let when = null;
        if (dateIndex >= 0) {
          const after = before.slice(dateIndex + 1);
          if (!after.some((token) => token.kind === 'relative') && before[dateIndex].iso) {
            when = { iso: before[dateIndex].iso, minutes: after.findLast((token) => token.kind === 'time')?.minutes ?? null };
          }
        } else if (previous?.iso && !before.some((token) => token.kind === 'relative')) {
          const same = before.findLast((token) => token.kind === 'sameDay' || token.kind === 'sameTime');
          if (same) {
            const time = before.filter((token) => token.at > same.at).findLast((token) => token.kind === 'time');
            when = { iso: previous.iso, minutes: time ? time.minutes : (same.kind === 'sameTime' ? previous.minutes : null) };
          }
        }
        // 日付の分からない出来事も残す(日付の分からない開始があれば、どの開始よりも前かを確かめないため)
        events.push({ type: match[1] === '隔離' ? '隔離' : '身体的拘束', kind: match[2], section: id, ...(when || { iso: null, minutes: null }) });
      }
      // 次の文の「同日」「同時刻」のために、この文の最後の日付と時刻を覚える
      const lastDate = tokens.findLastIndex((token) => token.kind === 'date');
      if (lastDate >= 0) {
        const rest = tokens.slice(lastDate + 1);
        const time = rest.findLast((token) => token.kind === 'time');
        // 最後の日付のあとに「翌日」などがあれば、その文の終わりの日は分からない
        previous = tokens[lastDate].iso && !rest.some((token) => token.kind === 'relative') ? { iso: tokens[lastDate].iso, minutes: time ? time.minutes : null } : null;
      } else if (tokens.some((token) => token.kind === 'relative')) {
        previous = null;
      } else if (previous && tokens.some((token) => token.kind === 'sameDay' || token.kind === 'sameTime')) {
        // 語の出てくる順に時刻を追う: 時刻はその時刻、「同時刻」は前の時刻のまま、時刻のない「同日」は時刻を分からなくする
        let minutes = previous.minutes;
        for (const token of tokens) {
          if (token.kind === 'time') minutes = token.minutes;
          else if (token.kind === 'sameDay') minutes = null;
        }
        previous = { iso: previous.iso, minutes };
      } else if (tokens.some((token) => token.kind === 'time')) {
        // 日付のない時刻(「入院当日の21時30分」など)は、どの日か分からないので、続く「同時刻」を確かめない
        previous = null;
      }
    }
  }
  return events;
}

function shownWhen(event) {
  if (event.minutes === null) return event.iso;
  return `${event.iso} ${Math.floor(event.minutes / 60)}時${String(event.minutes % 60).padStart(2, '0')}分`;
}
function isEarlier(a, b) {
  return a.iso < b.iso || (a.iso === b.iso && a.minutes !== null && b.minutes !== null && a.minutes < b.minutes);
}

function checkRestraintReleaseOrder(report, issues) {
  const marks = coverMarks(report.definition);
  const span = admissionSpan(report.cover);
  if (!span) return;
  const events = restraintEvents(report, span);
  for (const type of ['隔離', '身体的拘束']) {
    const starts = events.filter((event) => event.type === type && event.kind === '開始');
    const startsKnown = starts.length > 0 && starts.every((start) => start.iso);
    for (const release of events.filter((event) => event.type === type && event.kind === '解除' && event.iso)) {
      /** @type {string|null} */
      let message = null;
      if (release.iso < span.start) message = `本文の${type}の解除（${shownWhen(release)}）が、表紙${marks.admissions}の入院日（${span.start}）より前です。`;
      else if (startsKnown && starts.every((start) => isEarlier(release, start))) message = `本文の${type}の解除（${shownWhen(release)}）が、${type}の開始（${shownWhen(starts[0])}）より前です。`;
      if (!message) continue;
      add(issues, 'CL-RESTRAINT-RELEASE-ORDER', `body.${release.section}`, message, `${type}の開始と解除の日時を診療録と比べ、月・日・時刻の書き間違いを直してください。`);
    }
  }
}

// ＜行動制限＞セクションの設問は表紙⑩の種別と機械的に照合できる。
// - 実施している種別に対応する設問が未チェック → チェック漏れ
// - 実施していない種別の設問にチェック → 誤チェック
// 実施時間に依存する設問(12時間以内/超の隔離等)は空欄の妥当性を判定できないため、
// 誤チェック検出のみ行う(blankCheck: false)。該当性の判断が必要な残りはAI添削(法規パス)が確認する。
const RESTRAINT_ROW_RULES = [
  { pattern: /電話又は面会/, types: ['電話', '面会'], blankCheck: true },
  { pattern: /隔離、身体的拘束又は任意入院者の開放処遇の制限/, types: ['隔離', '拘束', '開放処遇'], blankCheck: true },
  { pattern: /診療録への記載/, types: null, blankCheck: true }, // null = いずれかの行動制限があれば該当
  { pattern: /12時間を超えない隔離/, types: ['隔離'], blankCheck: false },
  { pattern: /12時間を超える隔離又は身体的拘束/, types: ['隔離', '拘束'], blankCheck: false },
  { pattern: /毎日1回以上の診察/, types: ['隔離'], blankCheck: true },
  { pattern: /頻回の診察/, types: ['拘束'], blankCheck: true },
  { pattern: /開放処遇の制限を実施した場合、その判断/, types: ['開放処遇'], blankCheck: true },
  { pattern: /72時間以内に指定医による診察/, types: ['開放処遇'], blankCheck: true },
];
const RESTRAINT_TYPE_LABELS = { '電話': '電話の制限', '面会': '面会の制限', '隔離': '隔離', '拘束': '身体的拘束', '開放処遇': '任意入院者の開放処遇の制限' };

function checkRestraintRows(report, issues) {
  const marks = coverMarks(report.definition);
  const section = report.legal.find((item) => item.id === 'legal_restraint' && item.present);
  if (!section) return;
  const selected = report.cover?.restraints?.selected || [];
  const selectedTypes = new Set(Object.keys(RESTRAINT_TYPE_LABELS).filter((type) => selected.some((label) => label.includes(type))));
  // ⑩で「有」なのに種類が空欄なら CL-RESTRAINT-TYPE-BLANK で指摘済み。どの設問が該当するかは分からないため、
  // 設問ごとの誤チェックは出さない(同じ原因の指摘が設問の数だけ重なるため)。
  // ⑩を読めない(有・無も種類も読めない、または解析不能)ときも、誤チェックと確定しない。
  const restraints = report.cover?.restraints || {};
  const typeUnknown = (Boolean(restraints.has_restraint) && selected.length === 0)
    || restraints.confidence === '解析不能'
    || (!restraints.has_restraint && !restraints.no_restraint);
  for (const row of section.rows) {
    const prompt = String(row.prompt || '').normalize('NFKC').replace(/\s+/g, '');
    if (!prompt) continue;
    const rule = RESTRAINT_ROW_RULES.find((candidate) => candidate.pattern.test(prompt));
    if (!rule) continue;
    const applicable = rule.types === null ? selectedTypes.size > 0 : rule.types.some((type) => selectedTypes.has(type));
    const hasEntry = row.checked.length > 0 || Boolean(meaningfulText(row.free_text, report.definition));
    if (applicable && rule.blankCheck && !hasEntry) {
      const typeLabel = rule.types === null ? [...selectedTypes].map((type) => RESTRAINT_TYPE_LABELS[type]).join('・') : rule.types.filter((type) => selectedTypes.has(type)).map((type) => RESTRAINT_TYPE_LABELS[type]).join('・');
      add(issues, 'CL-LEGAL-CHECKBOX-BLANK', section.id, `${questionRef(row.prompt)}のチェック・記入が見つかりません（表紙${marks.restraints}で${typeLabel}を選んでいます）。`, '当てはまる選択肢にチェックし、続く欄に必要なことを記入してください。');
    }
    if (!applicable && !typeUnknown && row.checked.length > 0) {
      const names = (rule.types || []).map((type) => RESTRAINT_TYPE_LABELS[type]);
      const expected = rule.types === null ? '行動制限を1つも' : (names.length > 1 ? `${names.join('・')}の${names.length === 2 ? 'どちらも' : 'どれも'}` : `${names[0]}を`);
      add(issues, 'CL-LEGAL-CHECKBOX-MISMATCH', section.id, `${questionRef(row.prompt)}にチェックがありますが、表紙${marks.restraints}で${expected}選んでいません。`, `実施していない行動制限の設問のチェックを外すか、表紙${marks.restraints}の選び間違いを直してください。`);
    }
  }
}

// 隔離・身体的拘束を行った症例で、その理由が様式25/26の法定文言に沿って
// 記載されているかを確認する(緩め判定: 明らかな不一致のみ)。
// 法定文言に特有のアンカー語が本文・関係法規のどこにも見当たらない場合は、
// 「法定文言を使っていない/別の理由を書いている」明らかな不一致として指摘する。
// 「著しく」の追加など、法定文言を認識できる範囲の言い換えは指摘しない。
// 本文と関係法規欄の自由記載のそれぞれで探す(処遇制限の理由は関係法規欄と本文の両方に書く。
// 以前は医師が書いた部分のどこか1か所にあれば通し、本文の理由を書き換えても関係法規欄の文言で通っていた)
// 目印の一語ではなく告示の理由を「ほぼそのまま」書いたか(REASON_CLAUSES の parts がすべてあるか)で見る
// ようにした。本文は開始の文(＜入院時の状況＞＜入院後経過＞で「隔離を開始」「隔離を行」など。その文に理由の語がなければ前の文も)
// を見る(解除の文に別の理由を告示どおりに書いて通っていた)。開始の文が見つからなければ本文全体で見る。
// 関係法規欄は＜行動制限＞の自由記載のうち、その種類の語(隔離・拘束)を含む行を見る(なければ自由記載全体)
function checkLegalReasonWording(report, issues) {
  const text = report.diff?.physicianText || '';
  const bodyText = bodyParagraphs(report).join('\n');
  // 関係法規欄は＜行動制限＞の自由記載だけを見る(ほかの欄の文言で通さない)
  const legalLines = (report.legal || []).filter((section) => section.present && section.id === 'legal_restraint')
    .flatMap((section) => (section.rows || []).flatMap((row) => String(row.free_text || '').split(/\n/)))
    .filter((line) => line.trim());
  for (const [type, spec] of Object.entries(LEGAL_REASON)) {
    if (!restraintPresent(report, type, text)) continue;
    const places = [];
    // 本文・関係法規欄の自由記載が読めないときは、その場所を確かめない
    const sentences = restraintReasonSentences(report, type);
    const bodyReason = sentences.starts.length ? reasonGroup(type, sentences.starts) : bodyText;
    if (bodyReason.trim()) places.push({ label: '本文', section: 'body', text: bodyReason });
    const word = type === '隔離' ? '隔離' : '拘束';
    const legalTyped = legalLines.filter((line) => line.includes(word));
    const legalReason = (legalTyped.length ? legalTyped : legalLines).join('\n');
    if (legalReason.trim()) places.push({ label: '関係法規欄', section: 'legal_restraint', text: legalReason });
    for (const place of places) {
      const found = reasonsIn(type, place.text);
      if (found.full.length) continue;
      const near = found.nearest;
      const missing = near ? near.parts.filter((part) => !reasonKey(place.text).includes(reasonKey(part))) : [];
      add(issues, 'CL-LEGAL-REASON-WORDING', place.section,
        near
          ? `${place.label}の${type}の理由が、${spec.form}の${near.label}の文をほぼそのまま抜き出した形になっていません（足りない部分：「${missing.join('」「')}」）。`
          : `${place.label}の${type}の理由が、${spec.form}の文言どおりに記載されていない可能性があります。`,
        near
          ? `${spec.form}の${near.label}の文（「${near.text}」）を、本文と関係法規欄の両方にほぼそのまま記載してください。カルテや告知文書の記載は誤っていることがあるので、告示の原文と比べ、違っていれば原文に合わせてください。`
          : `${spec.form}の文言（例：「${spec.clauses[0]}」）どおりに、本文と関係法規欄の両方に記載してください。カルテや告知文書の記載は誤っていることがあるので、告示の原文と比べ、違っていれば原文に合わせてください。`);
    }
    checkRestraintReleaseReason(type, sentences, issues);
  }
}

// 本文の＜入院時の状況＞＜入院後経過＞から、その種類の開始と解除の文を取る(行わなかった・予定の開始・解除は除く。
// CL-RESTRAINT-RELEASE-ORDER と同じ RESTRAINT_NOT_DONE)。1つの文が開始と解除の両方に入ることがある
const RESTRAINT_REASON_EVENT = /(隔離|身体的拘束|拘束)(?:を|は|も|の)?(開始|解除|行|実施)/g;
function restraintReasonSentences(report, type) {
  const starts = [];
  const releases = [];
  for (const id of ['on_admission', 'post_admission']) {
    const section = report.body?.sections?.[id];
    if (!section?.present) continue;
    const sentences = String(section.physician_text || section.text || '').split(/[。\n]/).filter((sentence) => sentence.trim());
    // 1つの文に開始と解除が続くとき(「…のため隔離を開始し、その後…のため隔離を解除した」)は、出来事ごとに、前の出来事の語の
    // 後ろからその語までを理由の範囲にする(解除の理由で開始の理由を通さないため)。前の文を足すのは
    // 文の最初の出来事だけ。語(隔離・拘束・開始・解除など)は NFKC で変わらないので、原文のまま探す
    // 理由の範囲の区切りは、種類を問わずすべての出来事で動かす(身体的拘束の理由を隔離の理由に混ぜない)。打ち消し・予定は、
    // 語のあと次の読点・次の出来事・「たが」までで見る(「開始したが…なくなったため解除した」の後ろの語を開始の打ち消しに
    // しない)
    sentences.forEach((sentence, index) => {
      const matches = [...sentence.matchAll(RESTRAINT_REASON_EVENT)];
      let from = 0;
      matches.forEach((match, at) => {
        const end = match.index + match[0].length;
        const next = at + 1 < matches.length ? matches[at + 1].index : sentence.length;
        const after = sentence.slice(end, next).split(/[、,]|たが/)[0].normalize('NFKC');
        const same = (match[1] === '隔離' ? '隔離' : '身体的拘束') === type;
        if (same && !RESTRAINT_NOT_DONE.test(after)) {
          const row = { section: id, sentence: sentence.slice(from, end).replace(/^[、,\s]+/, '').trim(), previous: from === 0 && index > 0 ? sentences[index - 1] : '' };
          (match[2] === '解除' ? releases : starts).push(row);
        }
        from = end;
      });
    });
  }
  return { starts, releases };
}

// 文の集まりの理由の文。文に理由の語が1つもなければ前の文も入れる(「…のため隔離が必要と判断した。同日隔離を開始した」)
function reasonGroup(type, rows) {
  return rows.map((row) => {
    const found = reasonsIn(type, row.sentence);
    return found.full.length || found.keyed.length || !row.previous ? row.sentence : `${row.previous}。${row.sentence}`;
  }).join('\n');
}

// 解除の理由が開始の理由と違う。開始の理由は、開始の文に告示どおりに書いた理由、なければ書こうとした
// と読める理由(keys)。解除の文に告示どおりに書いた理由があれば、それが開始の理由のどれでもないときに出す。告示どおりの理由が
// なければ、書こうとしたと読める理由がどれも開始の理由に当たらないときに出す。開始・解除の理由が読めなければ確かめない
function checkRestraintReleaseReason(type, sentences, issues) {
  if (!sentences.starts.length || !sentences.releases.length) return;
  // 開始の文ごとに、告示どおりの理由か、なければ読める理由を決めてからまとめる(複数回の隔離で、1回目の告示どおりの理由が
  // 2回目の読める理由を消さないため)
  const startClauses = [...new Set(sentences.starts.flatMap((row) => {
    const found = reasonsIn(type, reasonGroup(type, [row]));
    return found.full.length ? found.full : found.keyed;
  }))];
  if (!startClauses.length) return;
  const startNames = startClauses.map((clause) => `${clause.label}「${clause.text}」`).join('・');
  for (const row of sentences.releases) {
    const found = reasonsIn(type, reasonGroup(type, [row]));
    const other = found.full.length
      ? found.full.filter((clause) => !startClauses.includes(clause))
      : (found.keyed.length && found.keyed.every((clause) => !startClauses.includes(clause)) ? found.keyed : []);
    if (!other.length) continue;
    add(issues, 'CL-RESTRAINT-RELEASE-REASON', `body.${row.section}`,
      `本文の${type}の解除の理由が告示の${other.map((clause) => clause.label).join('・')}に当たり、開始の理由（告示の${startClauses.map((clause) => clause.label).join('・')}）と違います。`,
      `開始の理由（${startNames}）に当たる状態が改善したことを、解除の理由に記載してください。${type}の解除は、開始の理由とした状態がなくなったことを理由にします。`,
      [row.sentence.slice(0, 40)]);
  }
}

function restraintPresent(report, type, text) {
  const selected = report.cover?.restraints?.selected || [];
  if (type === '隔離') return selected.some((label) => label.includes('隔離')) || /隔離を(?:行|開始|実施|継続)/.test(text) || text.includes('隔離を行う旨');
  return selected.some((label) => label.includes('拘束')) || /(?:身体的)?拘束を(?:行|開始|実施|継続)/.test(text);
}

module.exports = { checkRestraintReleaseOrder, RESTRAINT_ROW_RULES, checkRestraintRows, checkLegalReasonWording };
