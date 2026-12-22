'use strict';
// AI添削(送信内容の確認・2パスの実行と進み具合・結果の統合・エラーの表示)。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

elements.aiButton.addEventListener('click', () => openAiPreview());
elements.aiModalClose.addEventListener('click', closeAiModal);
elements.aiModalCancel.addEventListener('click', closeAiModal);
elements.aiModal.addEventListener('click', (event) => { if (event.target === elements.aiModal) closeAiModal(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !elements.aiModal.hidden) closeAiModal(); });
elements.aiModalAck.addEventListener('change', () => { if (elements.aiModalAck.checked) setAckRequired(false); });
elements.aiModalAgeAck.addEventListener('change', () => { if (elements.aiModalAgeAck.checked) setAgeAckRequired(false); });
elements.aiModalRun.addEventListener('click', () => {
  // 生育・生活歴の設定を切り替えている間と、送らない設定で節の範囲を決められないときは送らない(理由はスイッチの下に出ている)
  if (lifeSettingBusy) return;
  if (aiPreviewLifeHistoryError) { showLifeHistoryError(aiPreviewLifeHistoryError); return; }
  // 確認欄が2つとも空なら、上の伏せ字の確認欄から知らせる
  const maskMissing = !aiSafe && !elements.aiModalAck.checked;
  const ageMissing = aiAgeUnknown && !elements.aiModalAgeAck.checked;
  if (maskMissing || ageMissing) {
    setAckRequired(maskMissing);
    setAgeAckRequired(ageMissing);
    showRequiredRow(maskMissing ? elements.aiModalAckRow : elements.aiModalAgeAckRow, maskMissing ? elements.aiModalAck : elements.aiModalAgeAck);
    return;
  }
  runAiReview();
});
elements.aiCancel.addEventListener('click', () => stopAiReview());

// サーバーが決めた方式(app-siwc.js が /api/ai/provider で受け取る)。受け取る前と、通信の仕組みがない所では Codex CLI
function selectedAiProvider() {
  return siwcState.provider || 'codex';
}

// 方式の画面に出す名前。今の方式はサーバーが返した名前を使い、前の結果に残った別の方式の名前は下の表で引く
const AI_PROVIDER_NAMES = Object.freeze({ siwc: 'ChatGPT', codex: 'Codex CLI' });
function aiProviderName(provider = selectedAiProvider()) {
  if (provider === siwcState.provider && siwcState.providerName) return siwcState.providerName;
  return AI_PROVIDER_NAMES[provider] || 'AI';
}

// 推奨基準を AI 添削に使うか(評価基準の画面のスイッチ。サーバーの 設定.json)。送信内容の確認ではサーバーが設定を読んで使った値を返し、
// 実行ではその値を渡す(確認した内容のまま送る。確認のあとに評価基準の画面で切り替えても、この実行には効かない)。使わないときも追加ルールは送る
let aiPreviewUseRecommended = true;
const recommendedParam = (useRecommended) => (useRecommended === false ? 'off' : 'on');

// 生育・生活歴を AI 添削に送るか(この窓のスイッチ。サーバーの 設定.json)。推奨基準と同じく、確認で使った値を実行・やり直しに渡す。
// 送らない設定で節の範囲を決められないときは、確認の画面は開くが実行させない(lifeHistoryError)
let aiPreviewSendLifeHistory = true;
let aiPreviewLifeHistoryError = null;
let lifeSettingBusy = false;
const lifeHistoryParam = (send) => (send === false ? 'off' : 'on');
elements.aiModalLifeSwitch.addEventListener('click', () => toggleLifeHistory());

function query() {
  return `?provider=${encodeURIComponent(selectedAiProvider())}`;
}

async function openAiPreview() {
  if (!fileState.lastFile) return;
  // AI の方式(ChatGPT のプランか Codex CLI か)が決まるまで送らない(app-siwc.js)
  if (!siwcProviderReady()) return;
  // 準備を待つ間に別のファイルへ切り替わったら、前のファイルの送信内容は出さない(確認していない内容を送らないため)。
  // 別の確認(読み込む前・画面を離れる前)が開いたときも、重ねて開かずに捨てる。押し直せばもう一度準備する
  const { isLatest, isCurrent } = beginAiPreview();
  elements.aiError.hidden = true;
  elements.aiButton.disabled = true;
  elements.aiButtonLabel.textContent = '送信内容を準備しています…';
  try {
    const response = await fetchOrConnectionError(`/api/ai-preview${query()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: fileState.lastFileBytes,
    }, AI_CONNECTION_NEXT_STEP);
    const data = await response.json();
    if (!isCurrent()) return;
    if (!response.ok) throw userError(data.error || '送信内容のプレビューを作成できませんでした。');
    if (openDialog()) return;
    aiPreviewUseRecommended = data.useRecommended !== false;
    aiPreviewSendLifeHistory = data.sendLifeHistory !== false;
    aiPreviewLifeHistoryError = data.lifeHistoryError || null;
    // 13歳未満と分かった症例は、確認の窓を開かずに止める(確かめても送れないため)
    if (data.ageCheck?.code === 'SIWC_AGE_UNDER13') {
      showAiError(aiErrorInfo(data.ageCheck.code, data.provider || selectedAiProvider(), data.ageCheck.error));
      return;
    }
    showAiModal(data);
  } catch (error) {
    if (isCurrent()) showAiError(userErrorMessage(error, '送信内容のプレビューを作成できませんでした。'));
  } finally {
    // 古い準備は、あとから始めた準備の「準備しています…」とボタンの状態を変えない
    if (isLatest()) {
      elements.aiButton.disabled = false;
      updateStepButtons();
    }
  }
}

// 送信先と送信回数を「項目名｜値」の表にする。字数は利用者が判断に使わないため出さない(docs/画面/ダイアログ.md)
function renderSendRows(rows) {
  const items = rows.flatMap(([label, text]) => {
    const term = document.createElement('dt');
    term.textContent = label;
    const value = document.createElement('dd');
    value.textContent = text;
    return [term, value];
  });
  elements.aiModalSizes.replaceChildren(...items);
}

// 実行のボタンはいつも押せる形にし、確認欄にチェックせずに押したら、確認欄まで戻して赤い枠と文で知らせる。
// 押せないボタンは背景に溶け、本文を読むためにスクロールすると確認欄が見えず、押せない理由が分からなかったため
function setAckRequired(on) {
  elements.aiModalAckRow.classList.toggle('is-required', on);
  elements.aiModalAckError.hidden = !on;
  if (on) elements.aiModalAck.setAttribute('aria-invalid', 'true');
  else elements.aiModalAck.removeAttribute('aria-invalid');
}
function setAgeAckRequired(on) {
  elements.aiModalAgeAckRow.classList.toggle('is-required', on);
  elements.aiModalAgeAckError.hidden = !on;
  if (on) elements.aiModalAgeAck.setAttribute('aria-invalid', 'true');
  else elements.aiModalAgeAck.removeAttribute('aria-invalid');
}
function showRequiredRow(row, input) {
  row.scrollIntoView({ block: 'center' });
  input.focus({ preventScroll: true });
}

// 記載チェックの応答の名前を、送信内容の id に当てる。⑥の一部だけ読めないときと全部読めないときは、送信内容では
// 同じ id(cover.admissions)なので、全部読めないときの名前を優先する(応答では一部のほうが先に並ぶ)
function unparseableLabels(ids) {
  const byId = new Map();
  for (const item of fileState.unparseableItems || []) byId.set(String(item.id).replace(/\.incomplete$/, ''), item.label);
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

// 送信内容の確認に今出している中身(送信の直前に確認が要ると返ったとき、同じ中身で出し直すため)
let shownPreview = null;

const LEGAL_LINE_CLASSES = { heading: 'modal-legal-heading', question: 'modal-legal-question', entry: 'modal-legal-entry', none: 'modal-legal-none' };

// 区切り(lib/ai/aipreview.js の parts)ごとに組む。関係法規欄は行の種類ごとの要素にする(全角空白の字下げでは、
// 折り返した2行目以降が左端に戻り、設問の行と見分けにくいため)。区切りがないときは文のまま出す
function renderPreviewText(data) {
  const parts = Array.isArray(data.previewParts) ? data.previewParts : null;
  if (!parts || !parts.length) {
    elements.aiModalText.textContent = data.previewText || data.reportText || '（レポートを読み込めませんでした）';
    return;
  }
  const nodes = parts.map((part) => {
    const block = document.createElement('div');
    block.className = 'modal-text-part';
    if (part.kind === 'legal' && Array.isArray(part.lines)) {
      for (const line of part.lines) {
        const row = document.createElement('div');
        if (Object.hasOwn(LEGAL_LINE_CLASSES, line.kind)) row.className = LEGAL_LINE_CLASSES[line.kind];
        row.textContent = String(line.text ?? '');
        block.append(row);
      }
    } else if (Array.isArray(part.lines)) {
      // 表紙・本文は、様式の文(muted)を淡くして記入を目立たせる。改行は文字で入れる(欄は pre-wrap)
      part.lines.forEach((segments, index) => {
        if (index > 0) block.append('\n');
        for (const segment of Array.isArray(segments) ? segments : []) {
          if (segment.muted === true) {
            const span = document.createElement('span');
            span.className = 'modal-text-template';
            span.textContent = String(segment.text ?? '');
            block.append(span);
          } else {
            block.append(String(segment.text ?? ''));
          }
        }
      });
    } else {
      block.textContent = String(part.text ?? '');
    }
    return block;
  });
  elements.aiModalText.replaceChildren(...nodes);
}

function renderLifeHistorySwitch() {
  elements.aiModalLifeSwitch.setAttribute('aria-checked', String(aiPreviewSendLifeHistory));
  elements.aiModalLifeSwitch.disabled = lifeSettingBusy;
  elements.aiModalLifeState.textContent = aiPreviewSendLifeHistory ? 'オン' : 'オフ';
}

// AI添削の通信がつながらないときの次にすること。起動し直すと新しい画面が開き、読み込んだファイルは残らないため
const AI_CONNECTION_NEXT_STEP = `${window.AppName.APP_NAME}を起動し直して、ファイルをもう一度選択してください。`;

function showLifeHistoryError(message) {
  if (message) setAlertText(elements.aiModalLifeError, message);
  else elements.aiModalLifeError.textContent = '';
  elements.aiModalLifeError.hidden = !message;
  if (message) elements.aiModalLifeError.scrollIntoView({ block: 'center' });
}

// スイッチを押したら、設定を保存してから送信内容を作り直し、窓の中身を入れ替える(送る文の欄がすぐ変わる)。
// 保存できなければ元に戻して理由を出す。作り直せなければ、窓の中身が設定と食い違うので窓を閉じて理由を出す
async function toggleLifeHistory() {
  if (lifeSettingBusy || !fileState.lastFile) return;
  const previous = aiPreviewSendLifeHistory;
  const next = !previous;
  lifeSettingBusy = true;
  aiPreviewSendLifeHistory = next;
  renderLifeHistorySwitch();
  showLifeHistoryError(null);
  const { isCurrent } = beginAiPreview();
  let saved = false;
  try {
    const savedResponse = await fetchOrConnectionError('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendLifeHistory: next }),
    }, AI_CONNECTION_NEXT_STEP);
    const savedData = await savedResponse.json().catch(() => ({}));
    if (!savedResponse.ok) throw userError(savedData.error || '設定を保存できませんでした。');
    saved = true;
    const response = await fetchOrConnectionError(`/api/ai-preview${query()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: fileState.lastFileBytes,
    }, AI_CONNECTION_NEXT_STEP);
    const data = await response.json();
    // 作り直す間に窓を閉じたら、窓を開き直さない(閉じたあとに開くと、閉じた操作が効かなかったように見える)
    if (!isCurrent() || elements.aiModal.hidden) return;
    if (!response.ok) throw userError(data.error || '送信内容のプレビューを作成できませんでした。');
    aiPreviewUseRecommended = data.useRecommended !== false;
    aiPreviewSendLifeHistory = data.sendLifeHistory !== false;
    aiPreviewLifeHistoryError = data.lifeHistoryError || null;
    lifeSettingBusy = false;
    showAiModal(data, { refresh: true });
  } catch (error) {
    if (!saved) aiPreviewSendLifeHistory = previous;
    if (!isCurrent() || elements.aiModal.hidden) return;
    if (!saved) {
      showLifeHistoryError(userErrorMessage(error, '設定を保存できませんでした。'));
    } else {
      closeAiModal();
      showAiError(userErrorMessage(error, '送信内容のプレビューを作成できませんでした。'));
    }
  } finally {
    lifeSettingBusy = false;
    renderLifeHistorySwitch();
    // 作り直す間はスイッチを押せなくするので操作位置が外れる。窓が開いたままなら、スイッチへ戻す
    if (!elements.aiModal.hidden) elements.aiModalLifeSwitch.focus({ preventScroll: true });
  }
}

// 1つ目の説明の、何を送るかの文。節の範囲を決められないとき(aiPreviewLifeHistoryError)は、下の欄に生活歴を含む文が出て
// 実行も止まるので、除くとは言わない(上の文と下の欄が食い違うため)
const AI_SEND_WHAT_FULL = 'マスキング済みのレポートの全文と評価基準をAIに送信します。';
const AI_SEND_WHAT_WITHOUT_LIFE = 'マスキング済みのレポート（【生育・生活歴】の節を除く）と評価基準をAIに送信します。';

function showAiModal(data, { refresh = false } = {}) {
  elements.aiModalWhat.textContent = !aiPreviewSendLifeHistory && !aiPreviewLifeHistoryError ? AI_SEND_WHAT_WITHOUT_LIFE : AI_SEND_WHAT_FULL;
  aiSafe = data.safe !== false;
  // 送るときにサーバーが確認を求め直したとき(needs_confirmation)も、同じ表示と年齢の確認欄で開き直せるよう残す
  shownPreview = { previewText: data.previewText, previewParts: data.previewParts, legalSummarized: data.legalSummarized, reportText: data.reportText, ageCheck: data.ageCheck ?? null };
  // 表示は確認しやすい形(関係法規欄は記載した文だけ)。送る文は全文のままなので、そのときは欄の上で断る
  renderPreviewText(data);
  if (elements.aiModalTextNote) elements.aiModalTextNote.hidden = !(data.previewText && data.legalSummarized === true);
  const passes = Array.isArray(data.sizes?.passes) ? data.sizes.passes : [];
  const rows = [['送信先', aiProviderName(data.provider)]];
  if (passes.length > 1) rows.push(['送信回数', `${passes.length}回（${passes.map((pass) => pass.label).join('／')}）`]);
  renderSendRows(rows);
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : [];
  const unparseable = Array.isArray(data.unparseable) ? data.unparseable : [];
  // 送信を止めるのは伏せ字化の未解決だけ(R5)。解析不能項目は精度低下の注意にとどめ、送信は妨げない。
  elements.aiModalUnsafe.replaceChildren();
  if (unresolved.length) {
    const title = document.createElement('strong');
    title.textContent = `マスキングできていない可能性のある表現が${unresolved.length}件あります`;
    // 確かめる表現は押せない札にして1行に並べ、何を確かめるのかを指示の文と分けて見せる
    const terms = document.createElement('span');
    terms.className = 'term-chips';
    terms.append(...unresolved.map((c) => {
      const chip = document.createElement('span');
      chip.className = 'term-chip';
      chip.textContent = c.text;
      return chip;
    }));
    // 確認欄は札の真下に付け直す(作り直しで外れるため)。何を確かめるかは確認欄の文が言うので、帯に指示の文を重ねない
    elements.aiModalUnsafe.append(title, terms, elements.aiModalAckRow);
  }
  elements.aiModalUnsafe.hidden = !unresolved.length;
  // 読み取れなかった項目は送信を止めない知らせなので、伏せ字の注意とは別の帯にし、確認欄の下に出す
  elements.aiModalParse.replaceChildren();
  if (unparseable.length) {
    // 呼び方と名前の札は、記載チェックの結果の上の知らせ(app.js の renderUnparseable)とそろえる
    const noteTitle = document.createElement('strong');
    noteTitle.textContent = `読み取れなかった項目が${unparseable.length}件あります`;
    const parts = [noteTitle];
    const labels = unparseableLabels(unparseable.map(String));
    if (labels.length) {
      const list = Object.assign(document.createElement('ul'), { className: 'parse-tags' });
      list.append(...labels.map((label) => Object.assign(document.createElement('li'), { textContent: label })));
      parts.push(list);
    }
    const noteDetail = Object.assign(document.createElement('span'), { className: 'alert-line' });
    noteDetail.textContent = 'このまま送信できますが、これらの項目についての指摘は正確でないことがあります。';
    parts.push(noteDetail);
    elements.aiModalParse.append(...parts);
  }
  elements.aiModalParse.hidden = !unparseable.length;
  // 表紙から年齢を決められないときは、何を読めなかったかと、13歳以上だったことの確認欄を出す(13歳未満なら窓を開かない)
  aiAgeUnknown = data.ageCheck?.code === 'SIWC_AGE_UNKNOWN';
  elements.aiModalAge.replaceChildren();
  if (aiAgeUnknown) {
    const ageTitle = document.createElement('strong');
    ageTitle.textContent = '表紙から患者の年齢を確認できません';
    const ageLine = Object.assign(document.createElement('span'), { className: 'alert-line' });
    ageLine.textContent = siwcAgeReason(data.ageCheck.reason);
    elements.aiModalAge.append(ageTitle, ageLine, elements.aiModalAgeAckRow);
  }
  elements.aiModalAge.hidden = !aiAgeUnknown;
  elements.aiModalAgeAck.checked = false;
  setAgeAckRequired(false);
  elements.aiModalAckRow.hidden = aiSafe;
  elements.aiModalAck.checked = false;
  setAckRequired(false);
  elements.aiModalRun.disabled = false;
  renderLifeHistorySwitch();
  showLifeHistoryError(aiPreviewLifeHistoryError);
  elements.aiModal.hidden = false;
  // スイッチで作り直したときは、操作位置と見ている位置をそのままにする
  if (refresh) return;
  // 開いたときは上(説明と注意)から見せる。本文の欄に操作位置を移すと中身が下へ送られ、注意と確認欄が隠れていた
  elements.aiModal.querySelector('.modal-body').scrollTop = 0;
  elements.aiModalTitle.focus({ preventScroll: true });
}

// 閉じたら「AI添削を実行」へ戻す。実行したときは、進み具合を出す手順②の見出しへ移す(ボタンは実行中は押せないため)
function closeAiModal({ running = false } = {}) {
  elements.aiModal.hidden = true;
  const target = running || elements.aiButton.disabled ? document.getElementById('step2-title') : elements.aiButton;
  target?.focus({ preventScroll: true });
}

// AI 添削の2パス構成(D14)。法規・整合性と本文・医学的内容を並列実行し、結果を統合して表示する
// (待ち時間は遅い方のパスだけになる。利用枠の消費は順次実行と同じ2回分)。
// サーバーの回(rubrics/AI添削の判定項目.json)と同じ順・id・名前であることを tests/ai/ai_pass_plan.test.js で見る
const AI_PASS_PLAN = [
  { id: 'legal', label: '法規・整合性' },
  { id: 'clinical', label: '本文・医学的内容' },
];

function setAiStatus(text) {
  elements.aiStatusText.textContent = text;
  elements.aiStatus.hidden = false;
}

// AI添削の経過時間をライブ表示する(開始〜完了/失敗まで1秒ごとに更新)。
let aiTimerId = null;
function formatElapsed(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}秒`;
  return `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒`;
}
// 「10分ほど」の目安を過ぎたら、待つ人が止まったと迷わないよう、自動で止まる時刻(サーバーの1回あたりの上限)を知らせる
const AI_LONG_WAIT_MS = 10 * 60 * 1000;
const AI_WAIT_NOTES = {
  normal: ['10分ほど', 'かかることがあります。', '画面を閉じずに', 'お待ちください。'],
  long: ['通常より時間がかかっています。', '開始から15分で自動的に停止します。'],
};
function setAiWaitNote(kind) {
  const note = elements.aiWaitNote;
  if (!note || note.dataset.kind === kind) return;
  note.dataset.kind = kind;
  note.classList.toggle('is-long', kind === 'long');
  // 文の途中で折り返さないよう、句ごとに nobr でまとめて間に <wbr> を置く(index.html の初めの文と同じ形)
  const parts = [];
  for (const [index, text] of AI_WAIT_NOTES[kind].entries()) {
    if (index) parts.push(document.createElement('wbr'));
    parts.push(Object.assign(document.createElement('span'), { className: 'nobr', textContent: text }));
  }
  note.replaceChildren(...parts);
}
function startAiTimer() {
  stopAiTimer();
  const start = Date.now();
  setAiWaitNote('normal');
  const tick = () => {
    const elapsed = Date.now() - start;
    if (elements.aiElapsed) elements.aiElapsed.textContent = `経過 ${formatElapsed(elapsed)}`;
    if (elapsed >= AI_LONG_WAIT_MS) setAiWaitNote('long');
  };
  tick();
  aiTimerId = setInterval(tick, 1000);
}
function stopAiTimer() {
  if (aiTimerId) { clearInterval(aiTimerId); aiTimerId = null; }
}

// 工程ごとに1行(工程名|状態)で並べ、どちらが終わったかを一目で分かるようにする。
// 状態は文字で示し、色は補助にとどめる(docs/DESIGN.md: 色だけで意味を伝えない)。
function renderAiProgress() {
  const list = document.createElement('dl');
  list.className = 'ai-progress';
  for (const pass of AI_PASS_PLAN) {
    const state = fileState.aiPassProgress[pass.id] || 'waiting';
    const mark = { done: '完了', error: '失敗', running: '添削中…' }[state] || '待機中';
    const name = Object.assign(document.createElement('dt'), { textContent: pass.label });
    const status = Object.assign(document.createElement('dd'), { textContent: mark, className: `is-${state}` });
    list.append(name, status);
  }
  elements.aiStatusText.replaceChildren(list);
  elements.aiStatus.hidden = false;
}


// AI添削の実行開始。保存ボタンは、AIの指摘を含まない(または前回の結果の)Wordを
// 誤って保存しないよう、完了まで押せなくする。
function beginAiRun() {
  // 前の実行を止め、今の実行を見分ける context を作る(app-state.js)
  const context = beginAiRunState();
  elements.aiButton.disabled = true;
  elements.exportButton.disabled = true;
  setExportNote(EXPORT_WAIT_NOTE);
  updateStepButtons();
  setStepState(2, 'ready');
  setStepState(3, 'future');
  return context;
}

// 「やめる」: 実行中の要求を切る(サーバーは接続が切れたら AI の処理を止める)。結果は出さず、実行前の形に戻す
function stopAiReview() {
  if (!aiRunInProgress()) return;
  cancelAiRun();
}

function endAiRun(context) {
  if (!finishAiRunState(context)) return;
  stopAiTimer();
  // 「やめる」を押して帯が消えると、フォーカスの行き場がなくなるので「AI添削を実行」へ移す
  const focusWasInStatus = document.activeElement === elements.aiCancel;
  elements.aiStatus.hidden = true;
  elements.aiButton.disabled = false;
  if (focusWasInStatus) elements.aiButton.focus({ preventScroll: true });
  elements.exportButton.disabled = !canExport();
  setExportNote(canExport() ? '' : EXPORT_WAIT_NOTE);
  updateStepButtons();
  if (canExport()) setStepState(3, 'ready');
}

async function runAiReview() {
  if (!fileState.lastFile) return;
  const context = beginAiRun();
  clearAiResult();
  fileState.aiUseRecommended = aiPreviewUseRecommended;
  fileState.aiSendLifeHistory = aiPreviewSendLifeHistory;
  const allowUnsafe = !aiSafe;
  // やり直しも、この実行で確かめた内容のまま送る(あとで窓を開き直すと aiSafe が変わるため)
  fileState.aiAllowUnsafe = allowUnsafe;
  // 年齢の確認欄にチェックして実行したしるし。年齢を決められない症例は、これがないとサーバーが送らない
  fileState.aiAgeConfirmed = aiAgeUnknown && elements.aiModalAgeAck.checked;
  closeAiModal({ running: true });
  elements.aiError.hidden = true;
  elements.aiResults.hidden = true;
  elements.resultJumps.hidden = true;
  startAiTimer();
  try {
    // 並列の2パスを同じ添削として扱い、失敗分の再実行でも同じIDを使う。
    const response = await fetchOrConnectionError('/api/ai-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: context.fileBytes,
      signal: context.signal,
    }, AI_CONNECTION_NEXT_STEP);
    const session = await response.json();
    if (!isCurrentAiRun(context)) return;
    if (!response.ok || !session.reviewId) throw userError(session.error || 'AI添削を開始できませんでした。');
    aiSessionStarted(context, session.reviewId);
    const statuses = await runAiPasses(AI_PASS_PLAN, allowUnsafe, context);
    if (!isCurrentAiRun(context) || statuses.includes('stale')) return;
    if (statuses.includes('aborted')) return;
    setAiStatus('結果をまとめています…');
    renderMergedAiResults();
  } catch (error) {
    if (isCurrentAiRun(context) && !context.signal.aborted) showAiError(userErrorMessage(error, 'AI添削ができませんでした。'));
  } finally {
    endAiRun(context);
  }
}

// 指定パスを並列に実行する。各パスの完了・失敗のたびに進捗表示を更新する。
async function runAiPasses(passes, allowUnsafe, context) {
  for (const pass of passes) setAiPassProgress(pass.id, 'running');
  renderAiProgress();
  return Promise.all(passes.map(async (pass) => {
    const status = await runAiPass(pass, allowUnsafe, context);
    if (!isCurrentAiRun(context)) return 'stale';
    if (context.signal.aborted) return 'aborted';
    setAiPassProgress(pass.id, status === 'ok' ? 'done' : 'error');
    renderAiProgress();
    return status;
  }));
}

// 1パス分を実行して fileState.aiPassData に記録する。エラーは status:'ai_error' として記録し、例外にしない
// (もう一方のパスは続行し、失敗分だけ後から再実行できるようにするため)。
async function runAiPass(pass, allowUnsafe, context) {
  try {
    const params = new URLSearchParams();
    params.set('provider', selectedAiProvider());
    params.set('pass', pass.id);
    params.set('reviewId', context.reviewId);
    params.set('recommended', recommendedParam(fileState.aiUseRecommended));
    params.set('lifeHistory', lifeHistoryParam(fileState.aiSendLifeHistory));
    if (allowUnsafe) params.set('allowUnsafe', 'true');
    if (fileState.aiAgeConfirmed === true) params.set('ageConfirmed', 'true');
    const response = await fetchOrConnectionError(`/api/ai-review?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: context.fileBytes,
      signal: context.signal,
    }, AI_CONNECTION_NEXT_STEP);
    const data = await response.json();
    if (!isCurrentAiRun(context)) return 'stale';
    if (!response.ok) {
      recordAiPass(pass.id, { status: 'ai_error', code: data.code || 'AI_FAILED', error: data.error || 'AI添削ができませんでした。', detail: data.detail || null, retryAt: data.retryAt || null });
      return 'ai_error';
    }
    if (data.status === 'needs_confirmation') { showAiModal({ ...data, ...shownPreview, sizes: {} }); return 'aborted'; }
    recordAiPass(pass.id, data);
    return data.status;
  } catch (error) {
    if (!isCurrentAiRun(context)) return 'stale';
    // 「やめる」で切ったときは失敗として残さない(通信の失敗の案内を出さないため)
    if (context.signal.aborted) return 'aborted';
    recordAiPass(pass.id, { status: 'ai_error', code: 'FETCH_FAILED', error: userErrorMessage(error, 'AI添削ができませんでした。') });
    return 'ai_error';
  }
}

// 成功したパスの指摘を統合し、同じ内容なら上位層・同層のローカル指摘・検証済みの順に優先する。
// 片方だけ失敗した場合は「一部の添削のみ完了」の注意書きと、失敗した回の再実行ボタンを出す。
function renderMergedAiResults() {
  const findings = [];
  const notAssessable = [];
  const notAssessableSeen = new Set();
  let durationMs = null;
  let costUsd = null;
  const models = new Map();
  const fallbacks = new Map();
  const failedPasses = [];
  for (const pass of AI_PASS_PLAN) {
    const data = fileState.aiPassData[pass.id];
    if (!data || data.status !== 'ok') {
      failedPasses.push({ ...pass, code: data?.code, error: data?.error, detail: data?.detail, provider: data?.provider, retryAt: data?.retryAt, reason: data?.reason });
      continue;
    }
    for (const finding of data.findings || []) {
      findings.push(finding);
    }
    for (const item of data.notAssessable || []) {
      const key = notAssessableKey(item);
      if (!item?.rule_id || notAssessableSeen.has(key)) continue;
      notAssessableSeen.add(key);
      notAssessable.push(item);
    }
    const meta = data.aiMeta || {};
    // パスは並列に実行するので、所要時間は合計ではなく長い方を採る
    if (meta.durationMs != null) durationMs = Math.max(durationMs || 0, meta.durationMs);
    if (meta.costUsd != null) costUsd = (costUsd || 0) + meta.costUsd;
    const provider = meta.provider || data.provider || null;
    for (const name of meta.models?.length ? meta.models : [meta.model || null]) {
      models.set(`${provider}|${name}`, { provider, model: name });
    }
    for (const requested of meta.fallbacks?.length ? meta.fallbacks : [meta.fallbackFrom].filter(Boolean)) {
      fallbacks.set(`${provider}|${requested}`, { provider, model: requested });
    }
  }
  // どれかの回でログインが切れていたら、手順②をログイン前の形に戻す(一部の回だけ失敗したときも)
  if (failedPasses.some((pass) => pass.code === 'NOT_LOGGED_IN' && pass.provider === 'siwc')) siwcSignedOut();
  if (failedPasses.length === AI_PASS_PLAN.length) {
    const first = failedPasses[0];
    // 戻る時刻は、どれかの回の CLI が書いていれば使う(回ごとに書いたり書かなかったりするため)
    const retryAt = first.retryAt || failedPasses.find((pass) => pass.code === first.code && pass.retryAt)?.retryAt || null;
    showAiError(aiErrorInfo(first.code, first.provider, first.error, retryAt, first.reason), first.detail);
    return;
  }
  renderAiFindings({ findings: mergeFindingsByPriority(findings), notAssessable, incomplete: failedPasses.length > 0, aiMeta: { models: [...models.values()], fallbacks: [...fallbacks.values()], durationMs, costUsd } });
  renderAiPassNotice(failedPasses);
}

function renderAiPassNotice(failedPasses) {
  if (!failedPasses.length) {
    elements.aiPassNotice.hidden = true;
    elements.aiPassNotice.replaceChildren();
    return;
  }
  elements.aiPassNotice.replaceChildren();
  const title = document.createElement('strong');
  title.textContent = '添削の一部だけが完了しました';
  // 1行目に何が起きたか、2行目に下の指摘がどの回の分か、その下にボタン(手順②のエラーと同じ形)。
  // 帯は片方の回だけ失敗したときに出るので、出ている指摘に抜けがあることを、終わった回の名前で伝える
  const happened = Object.assign(document.createElement('span'), { className: 'alert-line' });
  const next = Object.assign(document.createElement('span'), { className: 'alert-line' });
  const quote = (passes) => passes.map((pass) => `「${pass.label}」`).join('と');
  const names = quote(failedPasses);
  const done = quote(AI_PASS_PLAN.filter((pass) => !failedPasses.some((failed) => failed.id === pass.id)));
  const reasons = [...new Set(failedPasses.map((pass) => aiErrorMessage(pass.code, pass.provider, pass.error)))];
  // 利用枠切れの回があれば、すぐにもう一度実行しても失敗するので、次にすること(両方の回が失敗したときと同じ文)を添える
  const limited = failedPasses.filter((pass) => pass.code === 'USAGE_LIMIT');
  const limitRetryAt = limited.map((pass) => pass.retryAt).find((value) => /^\d{1,2}:\d{2}$/.test(String(value || '')));
  const wait = limited.length ? aiErrorInfo('USAGE_LIMIT', limited[0].provider, '', limitRetryAt).action : '';
  happened.textContent = `${names}の添削はできませんでした。${reasons.join('')}`;
  next.textContent = `以下の指摘は${done}の分だけです。${wait}`;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'button secondary';
  // 何をやり直すかが分かるよう、失敗した回の名前を入れる
  retry.textContent = `${names}をもう一度実行`;
  retry.addEventListener('click', retryFailedAiPasses);
  const actions = Object.assign(document.createElement('div'), { className: 'alert-actions' });
  actions.append(retry);
  elements.aiPassNotice.append(title, happened, next, actions);
  elements.aiPassNotice.hidden = false;
}

async function retryFailedAiPasses() {
  if (!fileState.lastFile) return;
  const failed = AI_PASS_PLAN.filter((pass) => !fileState.aiPassData[pass.id] || fileState.aiPassData[pass.id].status !== 'ok');
  // 実行中に押されたら何もしない(連打で前の再実行を中断しない)
  if (!failed.length || aiRunInProgress()) return;
  if (!siwcProviderReady()) return;
  elements.aiError.hidden = true;
  const context = beginAiRun();
  for (const button of elements.aiPassNotice.querySelectorAll('button')) button.disabled = true;
  startAiTimer();
  try {
    const statuses = await runAiPasses(failed, fileState.aiAllowUnsafe === true, context);
    if (!isCurrentAiRun(context) || statuses.includes('stale')) return;
    if (statuses.includes('aborted')) return;
    setAiStatus('結果をまとめています…');
    renderMergedAiResults();
  } catch (error) {
    showAiError(userErrorMessage(error, 'AI添削ができませんでした。'));
  } finally {
    // 「やめる」で止めたときは、前の結果と再実行のボタンをそのまま使えるように戻す
    if (context.signal.aborted && isCurrentAiRun(context)) {
      for (const button of elements.aiPassNotice.querySelectorAll('button')) button.disabled = false;
    }
    endAiRun(context);
  }
}

// AI添削のエラーを「何が起きたか」(summary)と「どうすればよいか」(action)に分ける(docs/画面/構成と部品.md「AI添削のエラー」)。
// 知らないコードはサーバーの文を1文目と残りに分けて出し、「エラーが発生しました（…）」で包まない。
function aiErrorInfo(code, provider = selectedAiProvider(), serverMessage = '', retryAt = null, reason = null) {
  if (provider === 'siwc') return siwcErrorInfo(code, serverMessage, reason);
  const providerName = aiProviderName(provider);
  // 起動時にAIの準備がまだなら聞かれる(scripts/launch.js)ので、起動し直して「y」と答えてもらう
  const prepare = `${window.AppName.APP_NAME}を終了してもう一度起動し、AI添削の準備の確認が表示されたら「y」と入力してください。`;
  const retry = 'もう一度実行してください。';
  const map = {
    CLI_NOT_FOUND: { summary: `${providerName}が見つかりません。`, action: prepare },
    NOT_LOGGED_IN: { summary: `${providerName}にログインしていない可能性があります。`, action: prepare },
    // Codex はあるので、起動し直しても準備は聞かれない
    CODEX_VERSION_UNKNOWN: { summary: `${providerName}のバージョンを確認できなかったため、AI添削を中止しました。`, action: retry },
    CODEX_PROBE_FAILED: { summary: `新しいバージョンの${providerName}の安全確認が完了しませんでした。`, action: `通信状態を確認して、${retry}` },
    CODEX_ISOLATION_FAILED: { summary: `このバージョンの${providerName}では、AI添削を安全に実行できません。`, action: '' },
    TIMEOUT: { summary: 'AIから15分以内に応答がありませんでした。', action: `時間をおいて、${retry}` },
    PARSE_FAILED: { summary: 'AIの出力を読み取れませんでした。', action: retry },
    AI_ERROR: { summary: 'AIからエラーが返されました。', action: retry },
    CLI_ERROR: { summary: `${providerName}が途中で止まりました。`, action: retry },
    MODEL_UNAVAILABLE: { summary: `${providerName}で使用できるモデルが見つかりませんでした。`, action: '' },
    // 医局版だけで出る。1行目は ChatGPT のプランのとき(app-siwc.js の siwcErrorInfo)と同じ。Codex CLI の規約には
    // 13歳未満の決まりがないので、理由は規約で送れないとは書かず、このアプリの決まりとして言い切る
    SIWC_AGE_UNDER13: { summary: '診療期間中に13歳未満だった患者の症例には、AI添削を使用できません。', action: 'このアプリでは、該当する症例をAIに送信しません。' },
    // 何を読めなかったかは、ChatGPT のプランのときと同じ文を理由ごとに出す
    SIWC_AGE_UNKNOWN: siwcErrorInfo('SIWC_AGE_UNKNOWN', serverMessage, reason),
    // 利用枠切れ。もう一度実行しても枠が戻るまで失敗が続くので、時間をおく案内にする。戻る時刻は CLI が書いたときだけ
    USAGE_LIMIT: {
      summary: `${providerName}の利用枠を使い切りました。`,
      action: /^\d{1,2}:\d{2}$/.test(String(retryAt || '')) ? `${retryAt}ごろに枠が回復したら、もう一度実行してください。` : '利用枠が回復してから、もう一度実行してください。',
    },
    FETCH_FAILED: { summary: `${window.AppName.APP_NAME}と通信できませんでした。`, action: consoleOpenText() },
  };
  return map[code] || serverErrorInfo(serverMessage);
}

// サーバーの文を、1文目(何が起きたか)と残り(次にすること)に分ける。片方の回だけ失敗したときの知らせは1文目だけを使い、
// やり直しのボタンを別に出すので、次にすることまで続けない
function serverErrorInfo(serverMessage) {
  const [summary, ...action] = splitSentences(serverMessage);
  return { summary: summary || 'AI添削ができませんでした。', action: action.length > 1 ? action : action[0] || '' };
}

// アプリ本体の窓の呼び名は、Mac ではターミナル。Store 版は使っている間コンソールを残さないので(lib/launch/background.js)、
// 窓を確かめる案内にせず、終了の知らせ(presence.js)と同じ、開き直す案内にする
function consoleOpenText() {
  const mac = /Macintosh/.test(window.navigator?.userAgent || '');
  const { APP_NAME, CHANNEL, relaunchFrom } = window.AppName;
  if (CHANNEL === 'store') return `${relaunchFrom({ appName: APP_NAME, mac, channel: CHANNEL })}もう一度開いてください。`;
  return `${mac ? 'ターミナル' : 'コンソール画面'}が開いているか確認してください。`;
}

function aiErrorMessage(code, provider, serverMessage) {
  return aiErrorInfo(code, provider, serverMessage).summary;
}

function renderAiFindings(data, { scroll = true, displayOnly = false } = {}) {
  setStepState(2, 'done');
  // 新しい結果、またはスキップで中身が変わった結果は、まだWordに入っていない(app-state.js の aiFindingsShown)
  const combined = mergeFindingsByPriority([...fileState.localFindings,...(data.findings || [])]);
  if (!displayOnly) aiFindingsShown(data, combined.filter((finding) => finding.source === 'ai'));
  const { findings, skipped } = splitSkippedFindings(fileState.aiFindings);
  elements.aiResults.hidden = false;
  elements.resultJumps.hidden = false;
  const counts = { must: 0, should: 0 };
  let verifyCount = 0;
  for (const finding of findings) { counts[finding.severity] = (counts[finding.severity] || 0) + 1; if (finding.verify) verifyCount += 1; }
  renderFindingSummary(elements.aiFindingSummary, elements.aiFindingTotal, findings.length, counts, verifyCount, skipped.length);
  elements.jumpAiCount.textContent = `${findings.length}件`;
  elements.aiFindingsList.replaceChildren();
  if (!fileState.aiFindings.length) {
    elements.aiFindingsList.append(data.incomplete
      ? makeEmptyFindings('完了した添削では、指摘はありませんでした', { incomplete: true })
      : makeEmptyFindings('AIからの追加の指摘はありません'));
  } else {
    if (skipped.length) elements.aiFindingsList.append(makeSkipControls('ai', findings.length, skipped));
    elements.aiFindingsList.append(...renderFindingGroups(placeSkipNotice(fileState.aiFindings, findings, 'ai'), renderAiFinding));
  }
  renderNotAssessable(data.notAssessable || []);
  renderAiMeta(data.aiMeta || {});
  // AI添削が終わったら、AIの指摘の頭を貼り付いたヘッダーの下に出す
  if (scroll) scrollBelowHeader(elements.aiResults);
}

// 見出しの下に「使用したAI」を出す。パスごとにモデルが違えば両方を並べる。
// モデル名を読み取れなかったときも、どの CLI を使ったかは分かるようにする。
function renderAiMeta(meta) {
  const providerName = { codex: 'Codex', siwc: 'ChatGPT' };
  const models = (meta.models || []).map(({ provider, model }) => {
    const name = providerName[provider] || 'AI';
    return model ? `${name}（${model}）` : `${name}（モデル名が分かりませんでした）`;
  });
  const details = [
    meta.durationMs != null ? `所要時間：${formatDuration(meta.durationMs)}` : '',
    meta.costUsd != null ? `約$${Number(meta.costUsd).toFixed(2)}相当` : '',
  ].filter(Boolean);
  // 件数の下の補足なので、モデルと所要時間などを同じ大きさ・太さの1行にまとめ、「／」で区切る。
  // 右列は幅が狭いため、各項目を折り返さないかたまり(.ai-meta-item)にして、項目の区切りでだけ改行させる。
  // ラベルは最初のモデルと同じかたまりに入れ、「使用したAI：」だけが行末に残らないようにする。
  const item = (text) => Object.assign(document.createElement('span'), { className: 'ai-meta-item', textContent: text });
  const modelParts = (models.length ? models : ['不明']).flatMap((text, index) => (index ? ['、', item(text)] : [item(`使用したAI：${text}`)]));
  const detailParts = details.flatMap((text) => [' ／ ', item(text)]);
  elements.aiMeta.replaceChildren(...modelParts, ...detailParts);
  // 試す並びのモデル(lib/ai/models.js の候補など)をどれも使えず、並びの外のモデルでやり直した場合(lib/ai/common.js の withModelFallback)
  // Codex CLI は使えなかった理由(プランか CLI の版か)を見分けられないので、理由は言い切らず、多い方(プラン)の見当だけを2行目に添える
  for (const { provider, model } of meta.fallbacks || []) {
    const lines = provider === 'siwc'
      ? [`予定していたモデル（${model}）を使用できなかったため、使用できる別のモデルで添削しました。`]
      : [`指定のモデル（${model}）を使用できなかったため、${providerName[provider] || 'AI'}の既定のモデルで添削しました。`, 'ChatGPTのプランによっては、使用できるモデルが限られます。'];
    const note = document.createElement('span');
    note.className = 'ai-meta-note';
    // 「※」は目印として左に立て、文はどの行もその右にそろえる(折り返した行も)
    const body = Object.assign(document.createElement('span'), { className: 'ai-meta-note-body' });
    body.replaceChildren(...lines.map((text) => Object.assign(document.createElement('span'), { className: 'ai-meta-note-line', textContent: text })));
    note.replaceChildren(Object.assign(document.createElement('span'), { className: 'ai-meta-note-mark', textContent: '※' }), body);
    elements.aiMeta.append(note);
  }
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}分${seconds % 60}秒` : `${seconds}秒`;
}

// 網羅方式(D14)で返る「AIが判断できなかった基準」。指摘ではなく、利用者が自分で確認すべき箇所の一覧。
function renderNotAssessable(items) {
  elements.aiNotAssessable.hidden = !items.length;
  elements.aiNotAssessableList.replaceChildren();
  if (!items.length) return;
  elements.aiNotAssessableSummary.textContent = `AIが判断できなかった基準：${items.length}件`;
  for (const item of items) {
    const row = document.createElement('li');
    const label = document.createElement('strong');
    label.textContent = item.rule_label || item.rule_id;
    row.append(label);
    if (item.reason) {
      row.append(document.createTextNode(`：${item.reason}`));
    }
    elements.aiNotAssessableList.append(row);
  }
}

// detail は CLI が出したエラー本文。これが見えないと利用者は「異常終了しました」としか分からず、
// 原因(スキーマ不正・レート制限・認証切れ等)を切り分けられないため、折りたたみで併せて表示する。
// message は文字列、または aiErrorInfo の { summary, action }。後者は1行目を太字にし、次に取る操作を続ける。
function showAiError(message, detail = null) {
  elements.aiStatus.hidden = true;
  if (typeof message === 'string') {
    // 2文以上の文(つながらないときの2文・送る前に止めたときの直す所の並び)は、1文目を太字にして1文ずつ出す
    setAlertText(elements.aiError, message);
  } else {
    const summary = document.createElement('strong');
    setPhraseText(summary, message.summary);
    elements.aiError.replaceChildren(summary);
    // action は1文の文字列か、1文ずつ改行して出す文の並び
    if (Array.isArray(message.action)) {
      for (const line of message.action) {
        const action = document.createElement('span');
        action.className = 'alert-line';
        setPhraseText(action, line);
        elements.aiError.append(action);
      }
    } else if (message.action) {
      const action = document.createElement('span');
      setPhraseText(action, message.action);
      elements.aiError.append(action);
    }
    // ChatGPT のプランのときの「使用量を見る」とログインのボタン(app-siwc.js の siwcErrorInfo)
    // リンクは次にすることの文に続けず、次の行に置く(文の終わりに続くとリンクだと気づきにくいため)
    if (message.usageLink) {
      const line = Object.assign(document.createElement('span'), { className: 'alert-line' });
      line.append(siwcUsageLink('siwc-link alert-link'));
      elements.aiError.append(line);
    }
    // ログインが切れたら、手順②をログイン前の形に戻す(すぐ上にログインのボタンが出るので、お知らせの中には置かない。
    // 置くと同じボタンが2つ並ぶ)
    if (message.login) siwcSignedOut();
  }
  if (detail) {
    const block = document.createElement('details');
    block.className = 'ai-error-detail';
    const summary = document.createElement('summary');
    summary.textContent = 'エラーの詳しい内容を表示';
    const body = document.createElement('pre');
    body.textContent = String(detail);
    block.append(summary, body);
    elements.aiError.append(block);
  }
  elements.aiError.hidden = false;
}
