'use strict';
// 指摘のスキップ(その場の1行・元に戻す・スキップした指摘の折りたたみ)。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

// 元の順序で短い行に置き換え、無関係なクリックやフォーカス移動で読む位置を変えない。
function placeSkipNotice(allFindings, kept, kind) {
  if (fileState.skippedHidden[kind]) return [...kept];
  const keptSet = new Set(kept);
  return allFindings.map((finding) => keptSet.has(finding) ? finding : { ...finding, skipNotice: true });
}

function makeSkipNoticeRow(entry) {
  const findings = entry.items || [entry];
  const first = findings[0];
  const label = `${first.rule_label || '指摘'}${findings.length > 1 ? `（${findings.length}件）` : ''}`;
  const row = document.createElement('div');
  row.className = 'skip-notice';
  row.dataset.skipKey = first.skip_key;
  const text = document.createElement('span');
  text.className = 'skip-notice-text';
  const name = Object.assign(document.createElement('strong'), { textContent: label });
  // Wordに入らないことは、押す前のツールチップと一覧の先頭の操作行で示すので、行ごとには繰り返さない
  text.append(name, 'をスキップしました。');
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.className = 'undo-link';
  undo.textContent = '元に戻す';
  undo.setAttribute('aria-label', `「${label}」のスキップを元に戻す`);
  undo.addEventListener('click', () => setFindingSkipped(findings, false, { label }));
  row.append(text, undo);
  return row;
}

// スキップがある一覧の先頭に置く行。押した場所で変化が見えるよう、隠したら同じ場所が
// スキップした指摘の折りたたみに変わる(一覧の末尾には移さない)
function makeSkipControls(kind, keptCount, skipped) {
  const heading = keptCount ? `スキップ ${skipped.length}件` : `指摘はすべてスキップしました（${skipped.length}件）`;
  if (fileState.skippedHidden[kind]) return makeSkippedList(skipped, kind, keptCount ? `スキップした指摘 ${skipped.length}件` : heading);
  const row = document.createElement('div');
  row.className = 'skip-controls';
  const text = document.createElement('span');
  text.append(heading, Object.assign(document.createElement('span'), { className: 'skipped-note', textContent: '・ Wordのコメントには含めません' }));
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button secondary compact';
  button.textContent = '一覧から隠す';
  button.setAttribute('aria-label', `${kind === 'ai' ? 'AI添削' : '記載チェック'}の一覧からスキップ済みを隠す`);
  button.addEventListener('click', () => {
    fileState.skippedHidden[kind] = true;
    // もう見なくてよいので集めるのだから、集めた直後は閉じておく(前に開いていても)
    skippedListOpen[kind] = false;
    if (kind === 'local') renderFindings(fileState.localFindings);
    else renderAiFindings(fileState.lastAiData, { scroll: false, displayOnly: true });
    // 操作位置は、同じ場所に現れた折りたたみの見出しへ移す
    document.querySelector(`#${kind === 'ai' ? 'ai-findings-list' : 'findings-list'} > .skipped-findings > summary`)?.focus({ preventScroll: true });
  });
  row.append(text, button);
  return row;
}

// スキップ: 利用者が気にしなくてよいと判断した指摘を元の場所で短い行にし、
// 件数のまとめと Word の保存から外す。重要度などの中身は変えず、「元に戻す」で取り消せる
function splitSkippedFindings(findings) {
  const kept = [];
  const skipped = [];
  for (const finding of findings) (finding.skip_key && skippedKeys.has(finding.skip_key) ? skipped : kept).push(finding);
  return { findings: kept, skipped };
}

// findings は1件、または1枚にまとめた指摘の全件(まとめてスキップ・元に戻す)
// label は読み上げと1行に使う名前。1行の「元に戻す」からは、スキップしたときの名前を渡す
function setFindingSkipped(findings, skip, { label: givenLabel = null } = {}) {
  const list = [findings].flat();
  const keys = list.map((finding) => finding.skip_key).filter(Boolean);
  if (!keys.length) return;
  for (const key of keys) {
    if (skip) skippedKeys.add(key);
    else skippedKeys.delete(key);
  }
  // スキップしたら、その場に1行を残して「元に戻す」へ操作位置を移す。元に戻したら1行は要らない
  const [first] = list;
  const label = givenLabel || `${first.rule_label || '指摘'}${list.length > 1 ? `（${list.length}件）` : ''}`;
  const kind = first.source === 'ai' ? 'ai' : 'local';
  if (skip) fileState.skippedHidden[kind] = false;
  renderFindings(fileState.localFindings);
  if (fileState.lastAiData) renderAiFindings(fileState.lastAiData, { scroll: false });
  if (skip) {
    elements.skipLive.textContent = `「${label}」をスキップしました。Wordのコメントには含めません。`;
    document.querySelector(`[data-skip-key="${keys[0]}"] .undo-link`)?.focus({ preventScroll: true });
  } else {
    elements.skipLive.textContent = `「${label}」を元に戻しました。`;
    // 戻した指摘の「スキップ」へ操作位置を移す
    document.querySelector(`[data-skip-key="${keys[0]}"] .skip-button`)?.focus({ preventScroll: true });
  }
  // 保存したあとにスキップを変えたら、保存済みの Word と画面がずれるので保存し直しを促す
  if (document.getElementById('step3-card')?.dataset.state === 'done') {
    setStepState(3, 'ready');
    setExportNote(SKIP_CHANGED_NOTE);
  }
}

const SKIP_CHANGED_NOTE = 'スキップの指定を変更したため、もう一度保存してください。';

// いま画面に出ている指摘のうち、スキップしたものの鍵(並びをそろえる)
function currentSkippedKeys() {
  const shown = new Set([...fileState.localFindings, ...fileState.aiFindings].map((finding) => finding.skip_key).filter(Boolean));
  return [...skippedKeys].filter((key) => shown.has(key)).sort();
}

// 繰り返す操作にツールチップを重ねず、一覧冒頭の共通説明を読み上げにも結び付ける。
function makeSkipButton(findings, text = 'スキップ', spoken = `「${findings.rule_label || '指摘'}」をスキップ`) {
  const wrapper = document.createElement('span');
  wrapper.className = 'skip-action';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'skip-button';
  button.append(Object.assign(document.createElement('span'), { className: 'skip-label', textContent: text }));
  button.setAttribute('aria-label', spoken);
  button.setAttribute('aria-describedby', 'skip-explanation');
  button.addEventListener('click', () => setFindingSkipped(findings, true));
  // 押す前に何が起きるかを示す。読み上げは aria-describedby の説明で伝えるので、見える文は読ませない
  const tip = Object.assign(document.createElement('span'), { className: 'help-tip-text skip-tip', textContent: 'Wordのコメントに含めません' });
  tip.setAttribute('aria-hidden', 'true');
  wrapper.append(button, tip);
  return wrapper;
}

// 根拠・詳細の折りたたみと「スキップ」を最後の1行に並べる(全部読んでからスキップするかを決めるため。
// 折りたたみを開いても、ボタンは右上に残る)
function appendFindingFoot(article, finding) {
  const foot = document.createElement('div');
  foot.className = 'finding-foot';
  appendRuleDetails(foot, finding);
  if (!finding.skip_key) {
    if (foot.childElementCount) article.append(foot);
    return;
  }
  if (foot.childElementCount) {
    foot.append(makeSkipButton(finding));
    article.append(foot);
  } else {
    appendSkipToLastRow(article, makeSkipButton(finding));
  }
}

// 根拠・詳細がないときは、スキップだけの行を作らず、いまの最後の行(改善案など)の右端に置く
// (スキップを隠している間に、指摘の下が空いて見えないように。最後の行の右端という場所は変えない)
function appendSkipToLastRow(article, skipAction) {
  const last = article.lastElementChild;
  const row = document.createElement('div');
  row.className = 'finding-foot is-tail';
  if (last) row.append(last);
  row.append(skipAction);
  article.append(row);
}

// 「元に戻す」で一覧を描き直しても、開いていた折りたたみは開いたままにする
const skippedListOpen = { local: false, ai: false };
function makeSkippedList(findings, kind, heading) {
  const details = document.createElement('details');
  details.className = 'skipped-findings';
  details.open = skippedListOpen[kind];
  details.addEventListener('toggle', () => { skippedListOpen[kind] = details.open; });
  const summary = document.createElement('summary');
  // 閉じたままでも、スキップするとWordから外れることが保存の前に分かるよう、見出しの横に添える
  const note = Object.assign(document.createElement('span'), { className: 'skipped-note', textContent: '・ Wordのコメントには含めません' });
  summary.append(heading, note);
  const list = document.createElement('ul');
  // 1枚にまとめた指摘は、ここでも1行にまとめ、「元に戻す」で全件を戻す
  for (const entry of mergeFieldFindings(findings)) {
    const finding = entry.items ? entry.items[0] : entry;
    const item = document.createElement('li');
    const text = document.createElement('div');
    text.className = 'skipped-text';
    const severityValue = severity[finding.severity] || severity.should;
    const head = document.createElement('div');
    head.className = 'finding-badges';
    head.append(makeBadge(severityValue.label, severityValue.className), ...makeFindingMeta(finding).slice(0, 1));
    const messageText = entry.items
      ? `${MERGED_FINDING_TEXT[finding.rule_id].message.replace(/。$/, '')}（${entry.items.map((field) => field.field_label).join('、')}）`
      : finding.message;
    const message = Object.assign(document.createElement('p'), { className: 'skipped-message', textContent: messageText });
    text.append(head, message);
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'undo-link';
    undo.textContent = '元に戻す';
    undo.setAttribute('aria-label', `「${finding.rule_label || '指摘'}」のスキップを元に戻す`);
    undo.addEventListener('click', () => setFindingSkipped(entry.items || finding, false));
    item.append(text, undo);
    list.append(item);
  }
  details.append(summary, list);
  return details;
}
