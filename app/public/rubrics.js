'use strict';

// 評価基準の画面。生Markdownの編集はやめ、追加ルールのフォーム+閲覧に作り替えた。
// 追記フォームは基準の文を1行書くだけにし、rule_id と見出しはサーバーが付ける。生Markdownを書かせると、
// rule_id の無い基準や所定外の見出しが AI へ一度も届かないまま保存できてしまうため(lib/rubrics/localrules.js の説明を参照)。

// この画面はファイルを受け取らない。落としたファイルをブラウザーが開く・ダウンロードすると、
// 画面を離れるうえにレポートの写しが残るため、止めるだけにする
for (const eventName of ['dragover', 'drop']) document.addEventListener(eventName, (event) => {
  if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'none';
});

const elements = {
  error: document.querySelector('#rubrics-error'),
  select: document.querySelector('#rubrics-select'),
  list: document.querySelector('#rubrics-list'),
  empty: document.querySelector('#editor-empty'),
  editor: document.querySelector('#editor'),
  title: document.querySelector('#editor-title'),
  aiBadge: document.querySelector('#editor-ai-badge'),
  edition: document.querySelector('#editor-edition'),
  checkedOn: document.querySelector('#sources-checked-on'),
  recommendedSetting: document.querySelector('#recommended-setting'),
  recommendedSwitch: document.querySelector('#recommended-switch'),
  recommendedState: document.querySelector('#recommended-state'),
  content: document.querySelector('#rubric-content'),
  roleFilter: document.querySelector('#role-filter'),
  localForm: document.querySelector('#local-form'),
  localText: document.querySelector('#local-text'),
  localMessage: document.querySelector('#local-text-message'),
  localHelp: document.querySelector('#local-text-help'),
  localRemaining: document.querySelector('#local-text-remaining'),
  localSubmit: document.querySelector('#local-submit'),
  localSubmitLabel: document.querySelector('#local-submit-label'),
  localSubmitAddIcon: document.querySelector('#local-submit-add-icon'),
  localSubmitSaveIcon: document.querySelector('#local-submit-save-icon'),
  localCancel: document.querySelector('#local-cancel'),
  localList: document.querySelector('#local-list'),
  localEmpty: document.querySelector('#local-empty'),
};

// 画面に出すのは、アプリが決めた文(userMessage)だけにする。アプリとつながらないときのブラウザーの英語の文
// (「Failed to fetch」など)や想定外の例外の文は、何が起きたかも次にすることも伝わらないため出さない。
// 起動し直すと前の画面は使えなくなるので、この画面を開き直してもらう
// つながらないのはほとんどアプリが終了したとき。そのときはヘッダーに灰色の終了の知らせ(presence.js)が出るので、
// 赤い帯には、何ができなかったか(fallback)・終了していること・次にすること(nextStep)だけを出す
const CONNECTION_LOST = `${window.AppName.APP_NAME}が終了しています。`;

function userError(message, extra = {}) {
  return Object.assign(new Error(message), { userMessage: message }, extra);
}

// 送って JSON の応答を読む。つながらない・失敗の応答は、画面に出せる文を持つ例外にする
async function requestJson(url, options, fallback, nextStep = '起動し直してください。') {
  let response;
  try {
    // eslint-disable-next-line no-restricted-syntax -- つながらないときの文を作る包み(requestJson)
    response = await fetch(url, options);
  } catch {
    throw userError(`${fallback}${CONNECTION_LOST}${nextStep}`, { connectionLost: true });
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    // 応答が JSON でなければ、失敗の文は fallback にする
  }
  if (!response.ok) throw userError(payload.error || fallback);
  return payload;
}

let entries = [];
// 収録されている評価基準の一覧に出さないファイル(docs/画面/評価基準の画面.md)。
// - 追加ルール(lib/rubrics/localrules.js の LOCAL_RUBRIC_NAME と旧名): 上の「追加ルール」の一覧と重なる
// - 00_層と優先順位: AIへの決めごと(層の順番・重要度の上限・IDの書き方)で、人が読む基準ではない。AIへは送り続ける
const HIDDEN_RUBRIC_NAMES = ['00_層と優先順位.md', '04_施設ルール_追記.md', '07_shisetsu_local.md'];
let selectedName = null;
let localItems = [];
let localLoaded = false;
let localRevision = null;
let localMaxTextLength = 200;
let editingIndex = null;
let busy = false;

// 今の赤い帯を出したもの('settings' か、それ以外)。設定の保存し直しで消すのは、設定が出した帯だけ
let errorSource = null;
// 2文以上なら、1文目(何が起きたか)を太字にし、続き(次にすること)を次の行に出す(docs/DESIGN.md 第10節)
function showError(message, source = 'page') {
  errorSource = source;
  const [first, ...rest] = String(message).split(/(?<=。)/).filter((part) => part.trim());
  if (rest.length) {
    const line = Object.assign(document.createElement('span'), { className: 'alert-line', textContent: rest.join('') });
    elements.error.replaceChildren(Object.assign(document.createElement('strong'), { textContent: first }), line);
  } else {
    elements.error.textContent = message;
  }
  elements.error.hidden = false;
}

function clearMessages() {
  elements.error.hidden = true;
}

// 追加ルールの追加・編集の結果は、画面の上の帯ではなく入力欄のすぐ下(残りの文字数の位置)に出す。
// 上の帯は直す場所から離れるため。知らせの行は何も出ないときも高さを取り、出ても一覧を押し下げない。
// 画面全体に関わる読み込みのエラーは上の帯のまま
const FORM_ICONS = {
  error: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 2.5 20h19z"/><path d="M12 10v4m0 3h.01"/></svg>',
  done: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

function showFormMessage(kind, message, { markInput = kind === 'error' } = {}) {
  elements.localMessage.className = `local-message ${kind === 'error' ? 'is-error' : 'is-done'}`;
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  elements.localMessage.innerHTML = FORM_ICONS[kind];
  elements.localMessage.append(message);
  elements.localMessage.hidden = false;
  elements.localHelp.hidden = true;
  syncEmptyVisibility();
  // 入力の誤りのときだけ入力欄に「誤りあり」の印を付ける(読み上げでは入力欄に戻ったときに下の文が読まれる)。
  // 削除の失敗は入力欄の中身と関係ないので付けない
  if (markInput) elements.localText.setAttribute('aria-invalid', 'true');
  else elements.localText.removeAttribute('aria-invalid');
}

function clearFormMessage() {
  elements.localMessage.hidden = true;
  elements.localMessage.replaceChildren();
  syncRemainingVisibility();
  syncEmptyVisibility();
  elements.localText.removeAttribute('aria-invalid');
}

// 残りの文字数は、上限に近づいたときだけ出す(書き始める前や短い文では判断に使わないため)。
// 追加・編集の知らせを出している間は、知らせを優先する
const REMAINING_SHOW_AT = 40;
function syncRemainingVisibility() {
  const remaining = localMaxTextLength - elements.localText.value.length;
  elements.localHelp.hidden = !elements.localMessage.hidden || remaining > REMAINING_SHOW_AT;
}

// ルールが無いことは、入力欄のすぐ下の知らせの行に出す(一覧の位置に出すと入力欄から離れて浮くため)。
// 追加・削除の結果を出している間は、結果を優先する。読み込む前は出さない
function syncEmptyVisibility() {
  elements.localEmpty.hidden = !localLoaded || localItems.length > 0 || !elements.localMessage.hidden;
}

// --- 追加ルール ---

// 出典の「推奨基準」(配布版の層4)の末尾に、上の欄で追加したルールも並べる
// (docs/画面/評価基準の画面.md)。配布版を「推奨基準」、追加分を「追加ルール」と呼ぶ
const FACILITY_RULES_NAME = '04_施設ルール.md';

function makeLocalAddendum() {
  if (!localItems.length) return null;
  const section = document.createElement('section');
  section.className = 'local-addendum';
  section.setAttribute('aria-labelledby', 'local-addendum-title');
  const title = Object.assign(document.createElement('h4'), { id: 'local-addendum-title', textContent: '追加ルール' });
  title.append(Object.assign(document.createElement('span'), { className: 'local-addendum-count', textContent: `${localItems.length}件` }));
  const note = Object.assign(document.createElement('p'), { className: 'local-addendum-note', textContent: '上の「追加ルール」で編集・削除できます。' });
  section.append(title, note);
  for (const item of localItems) {
    const row = document.createElement('div');
    row.className = 'rubric-item rubric-filter-unit';
    const text = Object.assign(document.createElement('span'), { className: 'rubric-item-text', textContent: item.text });
    // 追加ルールはAI添削にだけ使う(SR-LOCAL)。配布版と見分けるため中立色の「追加」を添える
    const badges = document.createElement('div');
    badges.className = 'rubric-coverage';
    badges.append(
      Object.assign(document.createElement('span'), { className: 'rubric-check-badge rubric-check-ai', textContent: 'AI添削' }),
      Object.assign(document.createElement('span'), { className: 'rubric-check-badge', textContent: '追加' }),
    );
    row.append(text, badges);
    section.append(row);
  }
  return section;
}

// 推奨基準を開いているときだけ、末尾の追加分を今の一覧で描き直す(本文は描き直さず、読んでいる位置を保つ)
function refreshLocalAddendum() {
  elements.content.querySelector('.local-addendum')?.remove();
  if (selectedName !== FACILITY_RULES_NAME) return;
  const addendum = makeLocalAddendum();
  if (addendum) elements.content.append(addendum);
  applyRoleFilter();
}

function renderLocalList() {
  refreshLocalAddendum();
  elements.localList.replaceChildren();
  syncEmptyVisibility();
  if (!localItems.length) return;
  // 新しく足したものを上に出す。たくさん足しても、追加した直後のルールが入力欄のすぐ下に見えるように
  // (並びは表示だけ。保存の順と item.index は変えない)
  for (const item of [...localItems].reverse()) {
    const row = document.createElement('article');
    row.className = `local-item${editingIndex === item.index ? ' editing' : ''}`;

    const text = document.createElement('p');
    text.textContent = item.text;
    // 下の基準の一覧と同じ担当の札で、AI添削に使う基準であることを示す
    const badges = document.createElement('div');
    badges.className = 'rubric-coverage';
    badges.append(Object.assign(document.createElement('span'), { className: 'rubric-check-badge rubric-check-ai', textContent: 'AI添削' }));

    const actions = document.createElement('div');
    actions.className = 'local-item-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'local-link';
    edit.textContent = '編集';
    edit.disabled = busy;
    edit.addEventListener('click', () => startEditing(item));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'local-link';
    remove.textContent = '削除';
    remove.disabled = busy;
    remove.addEventListener('click', () => removeLocalRule(item));
    actions.append(edit, remove);

    row.append(text, badges, actions);
    elements.localList.append(row);
  }
}

function startEditing(item) {
  editingIndex = item.index;
  elements.localText.value = item.text;
  setSubmitMode(true);
  elements.localCancel.hidden = false;
  updateRemaining();
  renderLocalList();
  elements.localText.focus();
}

function stopEditing() {
  editingIndex = null;
  elements.localForm.reset();
  setSubmitMode(false);
  elements.localCancel.hidden = true;
  updateRemaining();
  renderLocalList();
}

// 追加は＋、編集の保存はチェック印のアイコンにする(docs/画面/評価基準の画面.md)
function setSubmitMode(editing) {
  elements.localSubmitLabel.textContent = editing ? '保存' : '追加';
  // SVG の要素には hidden のプロパティがないので、属性で切り替える
  setHiddenAttribute(elements.localSubmitAddIcon, editing);
  setHiddenAttribute(elements.localSubmitSaveIcon, !editing);
}

function setHiddenAttribute(node, hidden) {
  if (hidden) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

function updateRemaining() {
  const used = elements.localText.value.length;
  elements.localRemaining.textContent = String(Math.max(0, localMaxTextLength - used));
  elements.localText.setAttribute('maxlength', String(localMaxTextLength));
  syncRemainingVisibility();
  fitLocalTextHeight();
}

// 入力欄は中身に合わせて伸びる(CSS の field-sizing)。使えないブラウザーでは高さを中身に合わせて付け直す
function fitLocalTextHeight() {
  if (typeof CSS === 'undefined' || CSS.supports('field-sizing', 'content')) return;
  const box = elements.localText;
  box.style.height = 'auto';
  box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
}

function setBusy(value) {
  busy = value;
  elements.localSubmit.disabled = value;
  elements.localText.disabled = value;
  renderLocalList();
}

function applyLocalPayload(payload) {
  localItems = Array.isArray(payload.items) ? payload.items : [];
  localLoaded = true;
  localRevision = payload.revision || localRevision;
  if (Number.isInteger(payload.maxTextLength)) localMaxTextLength = payload.maxTextLength;
}

async function loadLocalRules() {
  try {
    const payload = await requestJson('/api/local-rules', undefined, '追加ルールを読み込めませんでした。');
    applyLocalPayload(payload);
    updateRemaining();
    renderLocalList();
  } catch (error) {
    showError(error.userMessage || '追加ルールを読み込めませんでした。');
  }
}

async function submitLocalRule(event) {
  event.preventDefault();
  if (busy) return;
  const text = elements.localText.value.trim();
  if (!text) {
    showFormMessage('error', '追加ルールの内容を入力してください。');
    elements.localText.focus();
    return;
  }
  setBusy(true);
  clearMessages();
  clearFormMessage();
  const editing = editingIndex !== null;
  try {
    const payload = await requestJson(editing ? `/api/local-rules/${editingIndex}` : '/api/local-rules', {
      method: editing ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        expectedRevision: localRevision,
      }),
    }, '追加ルールを保存できませんでした。', `起動し直してから、もう一度${editing ? '保存' : '追加'}してください。`);
    applyLocalPayload(payload);
    stopEditing();
    showFormMessage('done', editing ? 'ルールを保存しました。次回のAI添削から反映されます。' : 'ルールを追加しました。次回のAI添削から反映されます。');
  } catch (error) {
    showFormMessage('error', error.userMessage || '追加ルールを保存できませんでした。');
  } finally {
    setBusy(false);
    // 押せなくしていた入力欄に戻し、続けて追加・直しができるようにする
    elements.localText.focus();
  }
}

// 削除は確認を挟まずにすぐ行い、知らせの横の「元に戻す」で取り消せるようにする。
// 1行の文を消すだけなので、毎回の確認より、誤って消したときに戻せるほうが速く確か。
// 戻せるのは直前の削除だけで、知らせが消える(打ち始める・ほかの操作をする)と戻せなくなる
async function removeLocalRule(item) {
  if (busy) return;
  setBusy(true);
  clearMessages();
  clearFormMessage();
  // 押した「削除」は一覧から消えるので、成功したら「元に戻す」へ、失敗したら入力欄へ操作位置を移す
  // (入力欄の次は「追加」なので、入力欄に戻すとキーボードでは「元に戻す」へすぐ届かない)
  let focusTarget = elements.localText;
  try {
    const payload = await requestJson(`/api/local-rules/${item.index}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: localRevision }),
    }, '追加ルールを削除できませんでした。', '起動し直してから、もう一度削除してください。');
    applyLocalPayload(payload);
    if (editingIndex !== null) stopEditing();
    else renderLocalList();
    // 削除の結果も、追加・編集と同じ入力欄のすぐ下に出す
    showFormMessage('done', 'ルールを削除しました。');
    focusTarget = makeUndoButton(item);
    elements.localMessage.append(focusTarget);
  } catch (error) {
    showFormMessage('error', error.userMessage || '追加ルールを削除できませんでした。', { markInput: false });
  } finally {
    setBusy(false);
    focusTarget.focus();
  }
}

function makeUndoButton(item) {
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.className = 'local-link';
  undo.textContent = '元に戻す';
  undo.addEventListener('click', () => restoreLocalRule(item));
  return undo;
}

// 消したルールを、消す前の位置へ戻す(AI へ送る順も元のまま)
async function restoreLocalRule(item) {
  if (busy) return;
  setBusy(true);
  clearMessages();
  clearFormMessage();
  try {
    const payload = await requestJson('/api/local-rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: item.text, position: item.index, expectedRevision: localRevision }),
    }, '追加ルールを元に戻せませんでした。', '起動し直してから、もう一度追加してください。');
    applyLocalPayload(payload);
    renderLocalList();
    showFormMessage('done', 'ルールを元に戻しました。');
  } catch (error) {
    showFormMessage('error', error.userMessage || '追加ルールを元に戻せませんでした。', { markInput: false });
  } finally {
    setBusy(false);
    elements.localText.focus();
  }
}

// --- 評価基準の閲覧 ---

function renderList() {
  elements.select.replaceChildren();
  elements.list.replaceChildren();
  for (const entry of entries) {
    const option = document.createElement('option');
    option.value = entry.name;
    option.textContent = entry.label;
    option.selected = entry.name === selectedName;
    elements.select.append(option);
    const button = document.createElement('button');
    button.type = 'button';
    const selected = entry.name === selectedName;
    button.className = `rubric-file${selected ? ' active' : ''}`;
    button.dataset.name = entry.name;
    button.setAttribute('aria-pressed', String(selected));
    // ファイル名は画面に出さない(docs/画面/評価基準の画面.md)
    const label = document.createElement('strong');
    label.textContent = entry.label;
    button.append(label);
    button.addEventListener('click', () => selectRubric(entry.name));
    elements.list.append(button);
  }
}

// --- 資料の目次 ---
// 資料はどれも長いので、選んでいる間だけ一覧の名前の下に目次(様式3-1 は表紙・関係法規欄・本文、ほかは一番上の見出し)を
// 並べ、押すとその頭へ送る。一覧は画面に留まるので、読み進めても目次が見え、読んでいる所に印を付ける。
// 行き先は本文を描いたあとでないと決まらないので、本文を描くたびに作り直す
function renderToc(entry) {
  pinnedFormPart = null;
  elements.list.querySelector('.rubric-parts')?.remove?.();
  const labels = window.RubricMarkdown.markTocStarts(elements.content);
  const active = elements.list.querySelector('.rubric-file.active');
  if (labels.length && active?.after) active.after(renderFormPartNav(labels, entry.label));
}

function renderFormPartNav(parts, label) {
  const nav = Object.assign(document.createElement('div'), { className: 'rubric-parts' });
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', `${label}の目次`);
  for (const part of parts) {
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'rubric-part', textContent: part });
    button.dataset.part = part;
    button.addEventListener('click', () => scrollToFormPart(part));
    nav.append(button);
  }
  return nav;
}

function formPartTarget(part) {
  return window.RubricMarkdown.formPartTarget(elements.content.querySelector(`[data-form-part-start="${part}"]`));
}

// 部分の頭を置く高さ: 貼り付いたヘッダーの下の帯から 16px 下
function formPartTop() {
  return stuckHeaderHeight() + headerBandHeight() + 16;
}

// 目次で押した所。後ろの所が短く押した所の頭が上まで上がらないとき、ページの下端でも押した所に印を付けるために覚える。
// 利用者がホイール・タッチ・キー・マウスの操作をしたら忘れる(ページが動いたかは見分けない。忘れても印が変わるのは
// 次に印を付け直すときで、下端のときだけ最後の所へ移る)
let pinnedFormPart = null;
for (const type of ['wheel', 'touchmove', 'keydown', 'mousedown']) {
  window.addEventListener(type, () => { pinnedFormPart = null; }, { passive: true, capture: true });
}

// 様式3-1 の表紙の早見表から、その欄に触れる原文へ送る。頭は目次と同じ高さに置き、ページの先頭の印(#)は付けない
document.addEventListener('click', (event) => {
  const link = event.target.closest?.('.rubric-form-field-link');
  if (!link || !elements.content.contains(link)) return;
  event.preventDefault();
  const target = document.getElementById(link.dataset.target);
  if (!target || target.hidden) return;
  window.scrollTo({ top: Math.max(0, target.getBoundingClientRect().top + window.scrollY - formPartTop()) });
  // キーボードで続けて読めるよう、操作位置も送った先へ移す
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
});

function scrollToFormPart(part) {
  const target = formPartTarget(part);
  if (!target) return;
  pinnedFormPart = part;
  window.scrollTo({ top: Math.max(0, target.getBoundingClientRect().top + window.scrollY - formPartTop()) });
  updateFormPartNav();
}

// 読んでいる部分に印を付ける(決め方は rubric-markdown.js の currentFormPart)。
// 担当で絞って項目が1つも残らない部分は、目次からも隠す
function updateFormPartNav() {
  const buttons = [...elements.list.querySelectorAll('.rubric-part')];
  if (!buttons.length) return;
  const items = buttons.map((button) => {
    const target = formPartTarget(button.dataset.part);
    button.hidden = !target;
    return { part: button.dataset.part, top: target ? target.getBoundingClientRect().top : null };
  });
  const atBottom = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
  const current = window.RubricMarkdown.currentFormPart(items, formPartTop() + 8, atBottom, pinnedFormPart);
  for (const button of buttons) {
    const on = button.dataset.part === current;
    button.classList.toggle('is-current', on);
    if (on) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
  }
}

let formPartFrame = 0;
window.addEventListener('scroll', () => {
  if (formPartFrame) return;
  formPartFrame = requestAnimationFrame(() => { formPartFrame = 0; updateFormPartNav(); });
}, { passive: true });

// --- 推奨基準を AI 添削に使うか ---
// 設定は追加ルールと同じ保存先の 設定.json(lib/rubrics/rubricstore.js)。使わないときも、追加ルールは AI 添削へ送る。
// 読み込めるまでは切替を出さない(今の設定と違う形を見せない)
let useRecommended = null;
let settingsBusy = false;

function renderRecommendedSwitch() {
  const show = selectedName === FACILITY_RULES_NAME && typeof useRecommended === 'boolean';
  elements.recommendedSetting.hidden = !show;
  if (!show) return;
  elements.recommendedSwitch.setAttribute('aria-checked', String(useRecommended));
  elements.recommendedSwitch.disabled = settingsBusy;
  elements.recommendedState.textContent = useRecommended ? 'オン' : 'オフ';
}

// この画面が出した設定のエラー。保存し直せたら消す(ほかの理由のエラーは、文が同じでも消さない。帯を最後に出したもので見分ける)。
// 読み込みのエラーは、読み直せたときにも消す(保存のエラーは、読み直しでは消さない)
function showSettingsError(message, kind = 'settings') {
  showError(message, kind);
}
function clearSettingsError(kinds = ['settings', 'settings-load']) {
  if (kinds.includes(errorSource)) {
    elements.error.hidden = true;
    errorSource = null;
  }
}

// 読み込み・保存のたびに進める番号。あとから始めた読み込み・保存があれば、前の読み込みの結果(成功も失敗も)は使わない
// (画面に戻ったときの読み直しの応答が、そのあとの保存より遅れて届いて表示を戻さないように)
let settingsGeneration = 0;

async function loadSettings() {
  if (settingsBusy) return;
  const generation = ++settingsGeneration;
  try {
    const payload = await requestJson('/api/settings', undefined, '設定を読み込めませんでした。');
    if (generation !== settingsGeneration) return;
    useRecommended = payload.useRecommended !== false;
    clearSettingsError(['settings-load']);
  } catch (error) {
    if (generation !== settingsGeneration) return;
    // 画面に戻っただけの読み直しは利用者の操作ではないので、終了してつながらないことを赤い帯で重ねて出さない
    // (ヘッダーの終了の知らせで足りる)。見えている設定はそのまま残す
    if (error.connectionLost) return;
    showSettingsError(error.userMessage || '設定を読み込めませんでした。', 'settings-load');
  }
  renderRecommendedSwitch();
}

// 押した結果は、画面に見えている値の逆にする(別の画面で切り替えられていても、利用者が見て押したとおりに保存する)
async function saveRecommended(value) {
  if (settingsBusy) return;
  settingsBusy = true;
  settingsGeneration += 1;
  const previous = useRecommended;
  // 押したらすぐ切り替えて見せ、保存できなければ元に戻す
  useRecommended = value;
  renderRecommendedSwitch();
  try {
    const payload = await requestJson('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ useRecommended: value }),
    }, '設定を保存できませんでした。', '起動し直してから、もう一度切り替えてください。');
    useRecommended = payload.useRecommended !== false;
    clearSettingsError();
  } catch (error) {
    useRecommended = previous;
    showSettingsError(error.userMessage || '設定を保存できませんでした。');
  } finally {
    settingsBusy = false;
    renderRecommendedSwitch();
  }
}

// --- 担当で絞る ---
// 本文のすぐ上の右端に1つのボタンを置き、押すと担当の一覧が開く。選んだ担当の札がある項目(.rubric-filter-unit)だけを残す。
// ボタンには今の選択を出す(絞っている間は淡い面にして、絞ったまま項目が足りないと思い込むのを防ぐ)。
// 担当の並びはどの資料でも同じにし、選んだ担当は資料を切り替えても保つ。残る項目がなければ0件と示す
let roleFilter = null; // null は「すべて」
let filterAvailable = false; // 開いている資料で絞り込みを使えるか

function unitRoles(unit) {
  return [...unit.querySelectorAll('.rubric-check-badge')].map((badge) => badge.textContent);
}

function filterIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  for (const [name, value] of Object.entries({ class: 'icon', viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) icon.setAttribute(name, value);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  icon.append(path);
  return icon;
}
const FILTER_PATH = 'M4 5h16l-6 7.5V18l-4 2v-7.5z';
const CHEVRON_PATH = 'M6 9l6 6 6-6';
const CHECK_PATH = 'M5 12.5l4.5 4.5L19 7.5'; // ほかのチェック印と同じ形

function roleFilterToggle() { return elements.roleFilter.querySelector('.role-filter-toggle'); }
function roleFilterMenu() { return elements.roleFilter.querySelector('.role-filter-menu'); }

function setRoleMenuOpen(open, focusItem = false) {
  const toggle = roleFilterToggle();
  const menu = roleFilterMenu();
  if (!toggle || !menu) return;
  menu.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  if (open && focusItem) (menu.querySelector('[aria-checked="true"]') || menu.querySelector('[role="menuitemradio"]'))?.focus();
}

function renderRoleFilter() {
  // 担当の並びはどの資料でも同じにし、選んだ担当は資料を切り替えても保つ(項目がなければ0件と示す)
  const roles = window.RubricMarkdown.FILTER_ROLES;
  const box = elements.roleFilter;
  // 判定との対応を確かめられない資料は、札が「対応未確認」だけなので絞り込みを出さない
  box.hidden = !filterAvailable;
  box.replaceChildren();
  if (box.hidden) return;
  const current = roleFilter ?? 'すべて';
  const toggle = Object.assign(document.createElement('button'), { type: 'button', className: `role-filter-toggle${roleFilter ? ' active' : ''}` });
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'role-filter-menu');
  toggle.setAttribute('aria-label', `担当で絞り込む：${current}`);
  toggle.append(filterIcon(FILTER_PATH), Object.assign(document.createElement('span'), { textContent: current }), filterIcon(CHEVRON_PATH));
  toggle.addEventListener('click', () => setRoleMenuOpen(roleFilterMenu().hidden));
  toggle.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    setRoleMenuOpen(true, true);
  });
  const menu = Object.assign(document.createElement('div'), { id: 'role-filter-menu', className: 'role-filter-menu', hidden: true });
  menu.setAttribute('role', 'menu');
  // 一覧の頭の名前は出さない(ボタンの漏斗の印と、並ぶ担当の名前で何の一覧か分かる)。読み上げ用の名前だけ付ける
  menu.setAttribute('aria-label', '担当で絞り込む');
  for (const role of [null, ...roles]) {
    const checked = role === roleFilter;
    const item = Object.assign(document.createElement('button'), { type: 'button', className: 'role-filter-item', tabIndex: -1 });
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(checked));
    item.append(Object.assign(document.createElement('span'), { textContent: role ?? 'すべて' }));
    if (checked) item.append(filterIcon(CHECK_PATH));
    item.addEventListener('click', () => {
      setRoleFilter(role);
      // 描き直してボタンが入れ替わるので、操作位置を新しいボタンに戻す
      roleFilterToggle()?.focus();
    });
    menu.append(item);
  }
  menu.addEventListener('keydown', (event) => {
    const items = [...menu.querySelectorAll('[role="menuitemradio"]')];
    const at = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      items[event.key === 'Home' ? 0 : items.length - 1].focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setRoleMenuOpen(false);
      roleFilterToggle()?.focus();
    } else if (event.key === 'Tab') {
      setRoleMenuOpen(false);
    }
  });
  box.append(toggle, menu);
}

// 一覧の外を押したら閉じる
document.addEventListener('click', (event) => {
  if (!elements.roleFilter.contains(event.target)) setRoleMenuOpen(false);
});

function setRoleFilter(role) {
  roleFilter = role;
  renderRoleFilter();
  applyRoleFilter();
}

function applyRoleFilter() {
  const content = elements.content;
  for (const unit of content.querySelectorAll('.rubric-filter-unit')) unit.hidden = Boolean(roleFilter) && !unitRoles(unit).includes(roleFilter);
  // 項目が親の項目ごと隠れていないか(推奨基準の入れ子の一覧)
  const shown = (unit) => {
    for (let node = unit; node && node !== content; node = node.parentElement) if (node.classList.contains('rubric-filter-unit') && node.hidden) return false;
    return true;
  };
  const hasShown = (node) => [...node.querySelectorAll('.rubric-filter-unit')].some(shown);
  // 推奨基準: 項目がすべて隠れた一覧と、項目の残らない見出し(## の h4)とその下の文、追加ルールのまとまりを隠す
  for (const list of content.querySelectorAll('.rubric-list')) list.hidden = Boolean(roleFilter) && !hasShown(list);
  for (const heading of content.querySelectorAll(':scope > h4')) {
    const group = [];
    for (let next = heading.nextElementSibling; next && next.tagName !== 'H4' && !next.classList.contains('local-addendum'); next = next.nextElementSibling) group.push(next);
    const visible = !roleFilter || group.some(hasShown);
    heading.hidden = !visible;
    for (const node of group) if (!node.classList.contains('rubric-list')) node.hidden = !visible;
  }
  const addendum = content.querySelector('.local-addendum');
  if (addendum) addendum.hidden = Boolean(roleFilter) && !hasShown(addendum);
  // 行がすべて隠れた項目と、項目がすべて隠れた小見出しも隠す
  for (const section of content.querySelectorAll('.rubric-source-section')) {
    const units = [...section.querySelectorAll('.rubric-filter-unit')];
    section.hidden = units.length > 0 && units.every((unit) => unit.hidden);
  }
  // 様式3-1 の表紙の早見表は、行がすべて隠れたら表ごと隠す(空の表と【表紙】の見出しを残さない)。
  // 行き先が絞り込みで隠れた原文へのリンクも隠す(押しても送り先がないため)
  for (const table of content.querySelectorAll('.rubric-form-fields')) {
    table.hidden = Boolean(roleFilter) && !table.querySelector('tbody tr:not([hidden])');
    for (const link of table.querySelectorAll('.rubric-form-field-link')) {
      link.hidden = Boolean(document.getElementById(link.dataset.target)?.hidden);
    }
  }
  // 見出しのまとまりへの導入の文は、次の見出しまでに見えている項目があるときだけ出す。
  // ほかの導入の文は項目に数えない(様式3-1 では導入の文が続くことがあり、まだ隠していない後ろの導入の文で残ってしまうため)。
  // 導入の文が属する見出しより下の段の見出しは越えて見る(様式3-1 の「※ 特に以下の点を説明すること」は（共通事項）などの小見出しの前置き)
  const groupLevel = (node) => Number(/\blevel-(\d+)\b/.exec(node.className)?.[1] || 1);
  for (const intro of content.querySelectorAll('.rubric-source-intro')) {
    let own = 0;
    for (let prev = intro.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (prev.classList.contains('rubric-source-group')) { own = groupLevel(prev); break; }
    }
    let visible = false;
    for (let next = intro.nextElementSibling; next; next = next.nextElementSibling) {
      if (next.classList.contains('rubric-source-group')) {
        if (groupLevel(next) > own) continue;
        break;
      }
      if (!next.hidden && !next.classList.contains('rubric-source-intro')) { visible = true; break; }
    }
    intro.hidden = Boolean(roleFilter) && !visible;
  }
  // 見出しは、次の同じ段か上の段の見出しまでに見えている項目があるときだけ出す(下の段の見出しは数えない)
  const levelOf = (node) => Number(/\blevel-(\d+)\b/.exec(node.className)?.[1] || 1);
  for (const heading of content.querySelectorAll('.rubric-source-group')) {
    let visible = false;
    for (let next = heading.nextElementSibling; next; next = next.nextElementSibling) {
      if (next.classList.contains('rubric-source-group')) {
        if (levelOf(next) <= levelOf(heading)) break;
        continue;
      }
      // 上の段の見出しのまとまり全体への注(depth-N)は、この見出しの範囲の外
      const depth = /\bdepth-(\d+)\b/.exec(next.className);
      if (depth && Number(depth[1]) < levelOf(heading)) break;
      if (!next.hidden) { visible = true; break; }
    }
    heading.hidden = !visible;
  }
  // 残る項目がないときは、その担当の項目がないことを本文の頭に示す(空の画面にしない)
  content.querySelector(':scope > .role-filter-empty')?.remove();
  if (roleFilter && !hasShown(content)) {
    content.prepend(Object.assign(document.createElement('p'), { className: 'role-filter-empty', textContent: `「${roleFilter}」の項目はありません。` }));
  }
  // 隠れた項目の直後の項目は、上の区切り線を消さない(先頭の項目だけ線を消す)
  let first = true;
  for (const node of content.children) {
    if (node.hidden || node.classList.contains('role-filter-empty')) continue;
    node.classList.toggle('is-first-visible', first);
    first = false;
    if (node.classList.contains('rubric-source-group')) first = true;
  }
  updateFormPartNav();
}

function renderViewer(entry) {
  elements.empty.hidden = true;
  elements.editor.hidden = false;
  // 出典は正式な資料名を見出しにし、右に PDF へのリンクを置く(左の一覧の名前を繰り返さない)
  elements.title.replaceChildren(entry.title || entry.label);
  const link = entry.sections ? window.RubricMarkdown.renderSourceLink(document, entry) : null;
  if (link) elements.title.append(link);
  // 公的資料は資料名の下に版を出す(PDF の表紙と見比べて、改定に気づけるように)。推奨基準には版がない
  const edition = entry.sections && typeof entry.editionLabel === 'string' ? entry.editionLabel : '';
  elements.edition.textContent = edition;
  elements.edition.hidden = !edition;
  // 掲載を確かめた日は全資料で共通なので、下の出典の表記に1回だけ出す
  const checkedOn = entry.sections && typeof entry.checkedOn === 'string' ? entry.checkedOn : '';
  elements.checkedOn.textContent = checkedOn ? `（${checkedOn} に掲載を確認）` : '';
  elements.checkedOn.hidden = !checkedOn;
  elements.aiBadge.hidden = Boolean(entry.coverage);
  elements.aiBadge.textContent = '担当不明';
  // 原文の Markdown を見出し・箇条書きに整え、行頭の rule_id は本文から外して担当の札に使う(rubric-markdown.js)。
  // 資料名は画面の見出しに出すので、本文の頭の同じ名前の見出しは出さない
  elements.content.replaceChildren(entry.sections
    ? window.RubricMarkdown.renderSourceSections(document, entry)
    : window.RubricMarkdown.renderRubricMarkdown(document, entry.content, entry.coverage, { skipTitle: true }));
  if (entry.name === FACILITY_RULES_NAME) {
    const addendum = makeLocalAddendum();
    if (addendum) elements.content.append(addendum);
  }
  // 厚生労働省の出典の表記は公的資料を開いているときだけ出す(推奨基準を厚生労働省の資料のように見せない)
  const attribution = document.querySelector('.rubrics-attribution');
  if (attribution) attribution.hidden = !entry.sections;
  renderToc(entry);
  filterAvailable = Boolean(entry.coverage);
  if (!filterAvailable) roleFilter = null;
  renderRoleFilter();
  applyRoleFilter();
}

// 貼り付いたヘッダーが画面に出している高さ。下へ読み進めている間は上の空きの一部を画面の外へ逃がす
// (styles.css の --header-tuck)ので、その分を引く
function stuckHeaderHeight() {
  const header = document.querySelector('.site-header');
  if (!header) return 0;
  const top = parseFloat(getComputedStyle(header).top) || 0;
  return header.getBoundingClientRect().height + Math.min(0, top);
}

// ヘッダーの下に一緒に貼り付けた地の色の帯(styles.css の .site-header::after)の高さ
function headerBandHeight() {
  const header = document.querySelector('.site-header');
  return header ? parseFloat(getComputedStyle(header, '::after').height) || 0 : 0;
}

// 本文を下へ読み進めた所で別の出典に切り替えたら、本文の頭(カードの上端)をヘッダーの下の帯のすぐ下へ戻す。
// 上の方を見ているときは動かさない。送り方は html の scroll-behavior に従う
function bringViewerToTop() {
  const workspace = document.querySelector('.rubrics-workspace');
  if (!workspace) return;
  const limit = stuckHeaderHeight() + headerBandHeight();
  const top = workspace.getBoundingClientRect().top;
  if (top < limit) window.scrollTo({ top: Math.max(0, top + window.scrollY - limit) });
}

// 出典の一覧を留める高さ。ふだんはカードの切れ目(ヘッダーの下の帯のすぐ下)から一覧の上の余白(24px)を空けた所に置く。
// 窓が低くて一覧が収まらないときは、下端を画面の下から 16px に合わせる(個別レポートの手順の列と同じ)
const sidebarInner = document.querySelector('.rubrics-sidebar-inner');
function placeSidebar() {
  if (!sidebarInner) return;
  const gap = 16;
  const below = stuckHeaderHeight() + headerBandHeight() + 24;
  const fitted = window.innerHeight - sidebarInner.getBoundingClientRect().height - gap;
  sidebarInner.style.setProperty('--sidebar-top', `${Math.round(Math.min(below, fitted))}px`);
}
if (sidebarInner && 'ResizeObserver' in window) {
  const observer = new ResizeObserver(placeSidebar);
  observer.observe(sidebarInner);
  const header = document.querySelector('.site-header');
  if (header) observer.observe(header);
  window.addEventListener('resize', placeSidebar);
}

// 開いている資料の名前を押したら、その資料の頭へ戻す(目次の一番上の段として働かせる)
function selectRubric(name) {
  if (name === selectedName) {
    bringViewerToTop();
    return;
  }
  const entry = entries.find((item) => item.name === name);
  if (!entry) return;
  selectedName = name;
  renderList();
  renderViewer(entry);
  renderRecommendedSwitch();
  bringViewerToTop();
}

async function loadRubrics(preferredName = selectedName) {
  try {
    const payload = await requestJson('/api/rubric-sources', undefined, '評価基準を読み込めませんでした。');
    entries = (Array.isArray(payload.entries) ? payload.entries : []).filter((entry) => !HIDDEN_RUBRIC_NAMES.includes(entry.name));
    selectedName = null;
    renderList();
    // サーバーは出典が揃わなければエラーにするので、読み込めたときは必ず中身がある
    if (entries.length) selectRubric(entries.some((entry) => entry.name === preferredName) ? preferredName : entries[0].name);
  } catch (error) {
    // 失敗したら「読み込んでいます」を残さない(上の赤い帯だけにする)
    elements.empty.hidden = true;
    showError(error.userMessage || '評価基準を読み込めませんでした。');
  }
}

elements.localForm.addEventListener('submit', submitLocalRule);
elements.localCancel.addEventListener('click', stopEditing);
// ルールは改行のない1つの文なので、Enter は改行ではなく「追加」(編集中は「保存」)にする。
// 変換を確定する Enter では送らない
elements.localText.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  elements.localForm.requestSubmit();
});
elements.localText.addEventListener('input', () => {
  // 貼り付けた文の改行は空白にする(1つの文として保存するため)
  if (/[\r\n]/.test(elements.localText.value)) elements.localText.value = elements.localText.value.replace(/\s*[\r\n]+\s*/g, ' ');
  updateRemaining();
  // 打ち始めたら、前の結果の知らせは要らない
  if (!elements.localMessage.hidden) clearFormMessage();
});
elements.select.addEventListener('change', () => {
  selectRubric(elements.select.value);
  elements.select.value = selectedName || '';
});

elements.recommendedSwitch.addEventListener('click', () => saveRecommended(!useRecommended));
// 別の画面・タブで切り替えたあとに戻ってきたら、保存されている設定を読み直す。
// 2つのウィンドウを並べたときはタブが見えたままなので、ウィンドウに戻ったときも読み直す
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadSettings(); });
window.addEventListener('focus', () => loadSettings());

loadRubrics();
loadLocalRules();
loadSettings();
