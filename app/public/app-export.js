'use strict';
// コメント付きWordの保存。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

elements.exportButton.addEventListener('click', exportCommentedDocx);
elements.exportDownload.addEventListener('click', downloadPendingExport);

// 選んだ保存先に書き込めなかったときの文(docs/画面/構成と部品.md「手順カード」の「保存先に書き込めなかったとき」)。
// 取っておく Word は app-state.js の pendingExportDownload
const EXPORT_FAILED_NOTE = 'Wordに保存できませんでした。もう一度試してください。';
const WRITE_FAILED_NOTE = '選択した場所に書き込めませんでした。';
const EMPTY_FILE_LEFT_NOTE = '空のファイルが残っている場合は削除してください。';
// 保存の途中で別のファイルに替えたあとに失敗したとき。替えるとAI添削の結果も消えるので、読み込みとAI添削からやり直してもらう
const EXPORT_RETRY_ELSEWHERE_NOTE = 'ファイルをもう一度読み込んで、AI添削からやり直してください。';

// 同じファイルでも、保存中にAI添削をやり直すと、終わるまで保存のボタンを押せない
function retryNote(sameFile) {
  if (!sameFile) return EXPORT_RETRY_ELSEWHERE_NOTE;
  return aiRunInProgress() || !fileState.aiReviewId ? EXPORT_WAIT_NOTE : 'もう一度保存してください。';
}

function showExportNotice(title, detail) {
  const parts = [Object.assign(document.createElement('strong'), { textContent: title })];
  if (detail) parts.push(Object.assign(document.createElement('span'), { className: 'alert-line', textContent: detail }));
  elements.exportNotice.replaceChildren(...parts);
  elements.exportNotice.hidden = false;
}

// 保存できるか(canExport)と、保存を始めたときの写し(beginExport)は app-state.js
async function exportCommentedDocx() {
  if (!canExport()) return;
  const { snapshot, sameFile, sameResult, isCurrent } = beginExport();
  // 保存中に数字の表記だけを変えたとき(やり直しが保存より先に終わると、やり直しは保存の説明を書き換えない)は、
  // 「作成しています…」を残さず、保存し直しを促す
  const settleDigitRuleChange = () => { if (sameResult()) setExportNote(DIGIT_RULE_CHANGED_NOTE); };
  // 保存が終わる前に画面の結果が変わったときは、画面の先頭のお知らせで、どのファイルをどうしたか(見出し)と補足を出す
  const notify = (result, detail = '') => showExportNotice(`「${snapshot.name}」${result}`, detail);
  elements.exportNotice.hidden = true;
  elements.exportButton.disabled = true;
  setExportNote('コメント付きWordを作成しています…');
  // 押した時点のスキップを送る。保存中に変えたら、保存後に保存し直しを知らせる
  const sentSkippedKeys = currentSkippedKeys();
  try {
    const filename = reviewedFilename(snapshot.name);
    // ファイル選択APIはクリック直後のユーザー操作権限を必要とするため、通信より先に開く。
    // 開いた時刻は、書き込めなかったときに、この保存で作られた空のファイルかを見分けるのに使う
    const pickerOpenedAt = Date.now();
    const saveHandle = await chooseSaveHandle(filename);
    // eslint-disable-next-line no-restricted-syntax -- 保存の失敗は userMessage か決まった文(EXPORT_FAILED_NOTE)で出し、例外の文は出さない
    const response = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: snapshot.name,
        docxBase64: bytesToBase64(snapshot.bytes),
        reviewId: snapshot.reviewId,
        digitRule: snapshot.digitRule,
        // スキップした指摘の鍵だけを送る。サーバーは組み直した指摘のうち鍵の一致するものを Word に入れない
        // 前に読み込んだファイルの鍵は送らない
        skippedKeys: sentSkippedKeys,
      }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      // サーバーの文は日本語なので、そのまま出す
      throw Object.assign(new Error('export failed'), { userMessage: data.error || 'Wordファイルを作成できませんでした。' });
    }
    const countHeader = (name) => {
      const value = response.headers.get(name);
      return value === null ? NaN : Number(value);
    };
    const skippedCount = countHeader('X-Shitei-Skipped-Count');
    const saved = {
      isCurrent, notify, settleDigitRuleChange, sentSkippedKeys, filename, digitRule: snapshot.digitRule,
      findingCount: countHeader('X-Shitei-Finding-Count'),
      skippedCount: Number.isNaN(skippedCount) ? 0 : skippedCount,
    };
    const blob = await response.blob();
    try {
      await saveBlob(blob, filename, saveHandle, pickerOpenedAt);
    } catch (error) {
      if (error.name !== 'SaveWriteError') throw error;
      offerDownload(blob, saved, error.emptyFileMayRemain);
      return;
    }
    exportSaved(saved);
  } catch (error) {
    // ブラウザーの例外の文(英語)は画面に出さない
    const cancelled = error.name === 'AbortError';
    const message = cancelled ? '保存をキャンセルしました。' : error.userMessage || EXPORT_FAILED_NOTE;
    if (isCurrent()) setExportNote(message, cancelled ? 'cancel' : 'error');
    else {
      if (error.name === 'AbortError') notify('の保存をキャンセルしました。');
      else notify('を保存できませんでした。', error.userMessage || retryNote(sameFile()));
      settleDigitRuleChange();
    }
  } finally {
    finishExport();
    // 保存中にAI添削が始まった場合は、その完了まで押せないままにする
    elements.exportButton.disabled = !canExport();
  }
}

// 選んだ保存先に書き込めなかったとき(Claude のアプリの中のブラウザーが createWritable を拒んだ)は、
// 「ダウンロードで保存」のボタンを出し、押したらダウンロードする
function offerDownload(blob, saved, emptyFileMayRemain) {
  const emptyNote = emptyFileMayRemain ? EMPTY_FILE_LEFT_NOTE : '';
  if (!saved.isCurrent()) {
    saved.notify('を保存できませんでした。', WRITE_FAILED_NOTE + emptyNote);
    saved.settleDigitRuleChange();
    return;
  }
  setExportNote(`${WRITE_FAILED_NOTE}${emptyNote}「ダウンロードで保存」を押すと保存できます。`, 'error');
  pendingExportDownload = { blob, saved };
  elements.exportDownload.hidden = false;
}

function downloadPendingExport() {
  const pending = pendingExportDownload;
  pendingExportDownload = null;
  elements.exportDownload.hidden = true;
  if (!pending || exportInProgress) return;
  const { blob, saved } = pending;
  // 書き込めなかったあとに結果が変わったら、古い Word を落とさない(説明が変わればボタンは消えるが、変えない操作もあるため)
  if (!saved.isCurrent()) {
    saved.settleDigitRuleChange();
    return;
  }
  // 数字の表記を変えて記載チェックをやり直している間は、lastDigitRule がまだ前の表記なので、画面の選択とも比べる
  if (selectedDigitRule() !== saved.digitRule) {
    setExportNote(DIGIT_RULE_CHANGED_NOTE);
    return;
  }
  if (currentSkippedKeys().join() !== saved.sentSkippedKeys.join()) {
    setExportNote(SKIP_CHANGED_NOTE);
    return;
  }
  downloadBlob(blob, saved.filename);
  exportSaved(saved);
}

// 保存し終えたときの説明と手順③の完了
function exportSaved({ isCurrent, notify, settleDigitRuleChange, sentSkippedKeys, findingCount, skippedCount }) {
  if (!isCurrent()) {
    notify('を保存しました。', '内容は、保存のボタンを押した時点の結果です。現在画面に表示されている結果とは異なります。');
    settleDigitRuleChange();
    return;
  }
  if (currentSkippedKeys().join() !== sentSkippedKeys.join()) {
    setExportNote(SKIP_CHANGED_NOTE);
    return;
  }
  setStepState(3, 'done');
  aiResultSavedToWord();
  setExportNote(savedNote(findingCount, skippedCount));
}

// 保存したあとの文。入れた指摘の件数だけを出す(まとめたコメントの数は Word の各コメントの1行目で分かり、
// 元のコメントを置き換えたことは保存の注意で伝える)。1文が手順の列の幅(12pxで約30字)に収まるよう、文を短く分ける
function savedNote(findingCount, skippedCount) {
  const skipped = skippedCount > 0 ? `スキップした${skippedCount}件は含まれていません。` : '';
  if (!Number.isInteger(findingCount)) return 'コメント付きWordを保存しました。';
  if (findingCount === 0) return `コメントに入れる指摘がないため、コメントを付けずに保存しました。${skipped}`;
  return `指摘${findingCount}件をコメントとして付けたWordファイルを保存しました。${skipped}`;
}

// メモリ上に確保済みのファイル内容を base64 へ変換する(FileReaderでの再読込はしない)
function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function reviewedFilename(name) {
  const base = String(name || 'document.docx').replace(/\.docx$/i, '');
  return `${base}_添削済.docx`;
}

function chooseSaveHandle(suggestedName) {
  if ('showSaveFilePicker' in window) {
    return window.showSaveFilePicker({
      suggestedName,
      types: [{ description: 'Word文書', accept: { 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'] } }],
    });
  }
  return null;
}

// 選んだ保存先へ書き込む。書き込めなかったら name が SaveWriteError の例外を投げる(ブラウザーの文は画面に出さない)。
// 保存先を選んだ時点でブラウザーが空のファイルを作るので、中身が 0 バイトで、保存先を選ぶ画面を開いたあとに
// 作られた・変わったファイルだけを消す(中身のある既存のファイルや、以前からある空のファイルは消さない)。
// 消せたか分からないときは emptyFileMayRemain を立てる
async function saveBlob(blob, suggestedName, handle, pickerOpenedAt = Date.now()) {
  if (!handle) {
    downloadBlob(blob, suggestedName);
    return;
  }
  let writable = null;
  try {
    writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
  } catch {
    // 書きかけを取り消す(選んだファイルの元の中身は残る)
    try { await writable?.abort(); } catch { /* 取り消せなくても続ける */ }
    throw Object.assign(new Error('write failed'), { name: 'SaveWriteError', emptyFileMayRemain: !(await removeIfEmpty(handle, pickerOpenedAt)) });
  }
}

// 消せた、または消す必要がなかったら true。以前からある空のファイルは消さないが、残っているので false を返して削除を案内する
// (ファイルの時刻は秒の単位に丸められることがあるので、2秒の余裕をみる)
async function removeIfEmpty(handle, pickerOpenedAt) {
  try {
    const file = await handle.getFile();
    if (file.size > 0) return true;
    if (!(file.lastModified >= pickerOpenedAt - 2000)) return false;
    await handle.remove();
    return true;
  } catch {
    return false;
  }
}

function downloadBlob(blob, suggestedName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = suggestedName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
