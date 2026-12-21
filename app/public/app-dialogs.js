'use strict';
// 確認の窓(画面を離れる前・別のファイルを読み込む前)とダイアログの中の Tab の移動。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

// 失うと困る作業があるか。実行中のAI添削('running')と、Wordに保存していないAI添削の結果('unsaved')。
// 記載チェックだけなら数秒でやり直せるので含めない。画面を離れる・別のファイルを読み込む前の確認に使う
function unsavedWorkKind() {
  if (aiRunInProgress()) return 'running';
  if (fileState.aiReviewedForFile && !fileState.aiResultSaved) return 'unsaved';
  return null;
}

// 2文以上の説明は1文ずつ改行する(docs/画面/ダイアログ.md)
function setModalLines(element, lines) {
  element.replaceChildren(...lines.map((line) => Object.assign(document.createElement('span'), { textContent: line })));
}

// 画面を離れると、実行中のAI添削は中断され(サーバー側のAIも止まる)、保存前の結果は消える。先に確認する。
// ブラウザ標準の confirm は文面の折り返しや見た目を整えられないため、アプリのダイアログで聞く
// (以前は実行中だけ聞いていた)
const LEAVE_MODAL_TEXT = {
  running: {
    title: 'AI添削を中断して移動しますか？',
    lines: ['この画面を離れると添削が中断され、AI添削はやり直しになります。'],
    go: '中断して移動',
  },
  unsaved: {
    title: '結果を保存せずに移動しますか？',
    lines: ['この画面を離れると、AI添削の結果は消えます。', '結果を残すには、先にWordに保存してください。'],
    go: '保存せずに移動',
  },
};
const leaveModal = {
  overlay: document.querySelector('#leave-modal'),
  title: document.querySelector('#leave-modal-title'),
  lead: document.querySelector('#leave-modal-lead'),
  go: document.querySelector('#leave-modal-go'),
  stay: document.querySelector('#leave-modal-stay'),
};
let pendingLeave = null;

function openLeaveModal(href, kind) {
  const text = LEAVE_MODAL_TEXT[kind];
  leaveModal.title.textContent = text.title;
  setModalLines(leaveModal.lead, text.lines);
  leaveModal.go.textContent = text.go;
  pendingLeave = { href, returnFocus: document.activeElement };
  leaveModal.overlay.hidden = false;
  leaveModal.stay.focus();
}

function closeLeaveModal() {
  const returnFocus = pendingLeave?.returnFocus;
  pendingLeave = null;
  leaveModal.overlay.hidden = true;
  if (returnFocus?.isConnected) returnFocus.focus();
}

for (const link of document.querySelectorAll('a.header-link, a.brand')) {
  link.addEventListener('click', (event) => {
    const kind = unsavedWorkKind();
    if (!kind) return;
    // Ctrl+クリック等で別タブに開く場合はこの画面が残るので止めない
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openLeaveModal(link.href, kind);
  });
}
leaveModal.stay.addEventListener('click', closeLeaveModal);
leaveModal.overlay.addEventListener('click', (event) => { if (event.target === leaveModal.overlay) closeLeaveModal(); });
leaveModal.go.addEventListener('click', () => {
  const href = pendingLeave?.href;
  closeLeaveModal();
  if (!href) return;
  leaveConfirmed = true;
  window.location.href = href;
});
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !leaveModal.overlay.hidden) closeLeaveModal(); });
// 再読み込み・タブを閉じる・「戻る」では、ブラウザー標準の確認しか出せない(文言は変えられない)
window.addEventListener('beforeunload', (event) => {
  if (!unsavedWorkKind() || leaveConfirmed) return;
  event.preventDefault();
  event.returnValue = '';
});
// 「戻る」でページがキャッシュから復元された場合に、確認済みの状態を持ち越さない
window.addEventListener('pageshow', () => { leaveConfirmed = false; });

// 別のファイルを読み込むと、実行中のAI添削は中断され、保存前の結果は消える。その前に確認する
// (見出しは1行に収め、説明は1文ずつ改行する。docs/画面/ダイアログ.md)。
// AI添削を実行していないとき(記載チェックは数秒でやり直せる)と、保存し終えたときは聞かない
const RELOAD_MODAL_TEXT = {
  running: {
    title: 'AI添削を中断しますか？',
    // 1文だが窓の幅に収まらないので、語の途中で切れないよう読点で分ける
    lines: ['別のファイルを読み込むと添削が中断され、', '今のファイルのAI添削はやり直しになります。'],
    go: '中断して読み込む',
    stay: '今のファイルに戻る',
  },
  unsaved: {
    title: '結果を保存せずに読み込みますか？',
    lines: ['別のファイルを読み込むと、AI添削の結果は消えます。', '結果を残すには、先にWordに保存してください。'],
    go: '保存せずに読み込む',
    stay: '今の結果に戻る',
  },
};
const reloadModal = {
  overlay: document.querySelector('#reload-modal'),
  title: document.querySelector('#reload-modal-title'),
  lead: document.querySelector('#reload-modal-lead'),
  file: document.querySelector('#reload-modal-file'),
  filename: document.querySelector('#reload-modal-filename'),
  go: document.querySelector('#reload-modal-go'),
  stay: document.querySelector('#reload-modal-stay'),
};
let pendingReload = null;

// filename は読み込むファイルの名前(ドロップしたとき)。ファイルを選ぶ前に聞くときは null で、その行を出さない
function confirmReload(filename, proceed) {
  // ほかの確認が開いている間のドロップは受け付けない(ダイアログを重ねない)
  if (openDialog()) return;
  const kind = unsavedWorkKind();
  if (!kind) return proceed();
  const text = RELOAD_MODAL_TEXT[kind];
  reloadModal.title.textContent = text.title;
  setModalLines(reloadModal.lead, text.lines);
  reloadModal.filename.textContent = filename ? `読み込むファイル：${filename}` : '';
  reloadModal.file.hidden = !filename;
  reloadModal.go.textContent = text.go;
  reloadModal.stay.textContent = text.stay;
  pendingReload = { proceed, returnFocus: document.activeElement };
  reloadModal.overlay.hidden = false;
  reloadModal.stay.focus();
}

function closeReloadModal() {
  const returnFocus = pendingReload?.returnFocus;
  pendingReload = null;
  reloadModal.overlay.hidden = true;
  if (returnFocus?.isConnected) returnFocus.focus();
}

reloadModal.stay.addEventListener('click', closeReloadModal);
reloadModal.overlay.addEventListener('click', (event) => { if (event.target === reloadModal.overlay) closeReloadModal(); });
reloadModal.go.addEventListener('click', () => {
  const proceed = pendingReload?.proceed;
  closeReloadModal();
  // ファイルを選ぶ画面は、このクリックの操作の中で開く(ブラウザーは利用者の操作の直後しか開かせない)
  if (proceed) proceed();
});
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !reloadModal.overlay.hidden) closeReloadModal(); });

// 開いているダイアログの中だけを Tab で回り、背景の画面へ抜けない(docs/画面/ダイアログ.md)
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
function openDialog() {
  return [elements.aiModal, leaveModal.overlay, reloadModal.overlay, siwcElements.welcome].find((overlay) => overlay && !overlay.hidden) || null;
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return;
  const dialog = openDialog();
  if (!dialog) return;
  const items = [...dialog.querySelectorAll(FOCUSABLE)].filter((item) => !item.closest('[hidden]'));
  if (!items.length) return;
  const active = document.activeElement;
  const index = items.indexOf(active);
  const inside = dialog.contains(active);
  // 見出しなど、Tab では止まらない所に操作位置があるときは、ブラウザーの順に任せる(前へ戻るときだけ最後へ回す)
  if (event.shiftKey && (index === 0 || !inside || (index === -1 && dialog.querySelector('h3') === active))) {
    event.preventDefault();
    items.at(-1).focus();
  } else if (!event.shiftKey && (index === items.length - 1 || !inside)) {
    event.preventDefault();
    items[0].focus();
  }
});
