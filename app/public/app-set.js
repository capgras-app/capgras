'use strict';
// 要件の確認(ケースレポート5症例・様式1-1・様式3-2を1つずつでも読み込み、書類の枠に並べて、足すたびに判定し直す)。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

elements.singleModeButton.addEventListener('click', () => switchMode('single'));
elements.setModeButton.addEventListener('click', () => switchMode('set'));

// フォルダではなくファイルを選ばせる(フォルダ選択はブラウザーが「アップロードしますか」と確認を出し、中身も見えず迷いやすいため)。
// ドラッグではフォルダも受け付ける(filesFromDrop が中を読む)
elements.setFileButton.addEventListener('click', (event) => { event.stopPropagation(); elements.setFileInput.click(); });
elements.setFileInput.addEventListener('change', () => {
  analyzeApplicationSet([...elements.setFileInput.files]);
  elements.setFileInput.value = '';
});
// ドロップは窓全体で受け付ける(app.js。要件の確認を開いているときはここの analyzeApplicationSet へ渡す)

function switchMode(mode) {
  const showSet = mode === 'set';
  elements.singleMode.hidden = showSet;
  elements.applicationSetMode.hidden = !showSet;
  elements.singleModeButton.classList.toggle('active', !showSet);
  elements.setModeButton.classList.toggle('active', showSet);
  elements.singleModeButton.setAttribute('aria-pressed', String(!showSet));
  elements.setModeButton.setAttribute('aria-pressed', String(showSet));
  elements.singlePrivacyNotice.hidden = showSet;
  // 書類の枠は、この画面を開いたときに描く(起動したときは個別のレポートの画面なので描かない)
  if (showSet) renderSetSlots();
  // 評価基準の画面の「戻る」で、開いていた方の画面へ戻すために覚えておく(タブを閉じたら忘れる)
  // eslint-disable-next-line no-restricted-syntax -- 画面の切り替え(1つの記号)だけを書く
  try { sessionStorage.setItem(MODE_KEY, showSet ? 'set' : 'single'); } catch { /* Keep this page usable. */ }
}
const MODE_KEY = 'shitei-mode';

// エラーの帯も、何が起きたかと次にすることの2文にする
const SET_RETRY_AFTER_RESTART = `${window.AppName.APP_NAME}を起動し直してから、もう一度ファイルを追加してください。`;
const SET_CHECK_FAILED_MESSAGE = '書類を確認できませんでした。もう一度ファイルを追加してください。';
const CASE_SLOTS = [1, 2, 3, 4, 5];
// 症例番号を読めないレポートの枠の名前。帯の「症例番号を読み取れないレポート」と同じ言い方にする
const UNNUMBERED_LABEL = '症例番号を読み取れない';
// 文の中で枠を指すときの言い方(枠の名前は名詞でないので、「〜から〜に入れ直しました」に入れると文にならない)
const slotPhrase = (label) => (label === UNNUMBERED_LABEL ? `「${UNNUMBERED_LABEL}」の枠` : label);

// 読み込んだ書類。ケースレポートは症例番号ごと(番号を読めないものは別に並べる)、様式は1つずつ。
// 同じ枠に2つ目が来たら新しい方で置き換える(選び直したときに、前のファイルを外す手間をなくすため)
const setDocuments = { cases: new Map(), unnumbered: [], form11: null, form32: null };

function hasSetDocuments() {
  return setDocuments.cases.size + setDocuments.unnumbered.length > 0 || Boolean(setDocuments.form11 || setDocuments.form32);
}

// 読み込みは1つずつ順番に行う。読み込み中に足したファイルは、前の読み込みのあとに続けて読む
// (前の読み込みを途中で止めると、残りのファイルが知らせなく枠に入らないため)
let setLoadQueue = Promise.resolve();
// 読み込み中のまとまりの数。読み込み中は、判定し直しや選び方のエラーで処理中の帯を消さない
let setLoadsRunning = 0;
// ファイルを読んでいる間か(帯の下に「3/5: ファイル名」を出している間は、判定し直しの帯で上書きしない)
let setFilesReading = false;
// 読み込みの最後のまとまりが、そのあとの判定を待っている間か(その読み込みは、順番待ちの数に入れないため)
let setLoadInCheck = false;
// 順番待ちの(まだ始まっていない)読み込みの数。あれば、判定が終わっても帯を消さずにそちらへ渡す
function queuedSetLoads() { return setLoadsRunning - (setLoadInCheck ? 1 : 0); }

// 要件の確認の処理中の帯は、読み込み・判定・判定し直しで1つを共有する。出ている帯は使い回し、
// 使う処理がなくなったときだけ消す(処理ごとに消して出し直すと点滅し、先に終わった処理が後の処理の帯を消すため)
let setBusy = null;
// 帯を使っている処理の札。札で数えるのは、片付けた処理の札が、あとから数を減らさないようにするため
const setBandHolders = new Set();
function acquireSetBand() {
  const token = {};
  setBandHolders.add(token);
  // 出ていなければ予約し直す(前の処理の settle() が、出す予約を取り消していることがあるため)
  if (!setBusy || elements.setStatus.hidden) setBusy = beginBusy(elements.setStatus);
  return { busy: setBusy, token };
}
// keep は、順番待ちの読み込みがこのあと同じ帯を使うとき(消さずに渡し、点滅させない)。
// current は、今の判定が終わったとき。あとから始めた判定に替わられた古い判定の札も外す
// (古い判定の応答が遅れても、今の結果やエラーの下に帯を残さないため。古い判定の結果は出さない)
function releaseSetBand(token, { keep = false, current = false } = {}) {
  if (!setBandHolders.delete(token)) return;
  if (current) setBandHolders.clear();
  if (setBandHolders.size || keep) return;
  setBusy = null;
  endBusy(elements.setStatus);
}

function analyzeApplicationSet(inputFiles) {
  // 「~$」で始まるのは、Word で開いている間にできる一時ファイル(中身は Word の文書ではない)なので黙って除く
  const docxFiles = inputFiles.filter((file) => file.name.toLowerCase().endsWith('.docx') && !file.name.startsWith('~$'));
  // 選び方の誤りは、読み込み中の書類に触れずにその場で知らせる
  if (!docxFiles.length && inputFiles.some(isOldWordFile)) return showSetError(OLD_DOC_MESSAGE);
  if (!docxFiles.length) return showSetError('Wordファイル（.docx）が選択されていません。ケースレポートか、様式1-1・様式3-2の.docxファイルを選択してください。');
  if (docxFiles.length > 20) return showSetError(`.docxファイルが${docxFiles.length}個選択されています。一度に読み込めるのは20個までです。確認する書類だけを選択してください。`);
  const oversized = docxFiles.find((file) => file.size > 20 * 1024 * 1024);
  if (oversized) return showSetError(`「${oversized.name}」の大きさが20MBを超えています。20MB以下のファイルを選択してください。`);
  setLoadsRunning += 1;
  // 思わぬ例外で読み込みが止まっても、列を止めずに知らせる(止めると、以後ファイルを足しても何も起きないため)
  setLoadQueue = setLoadQueue.then(() => loadSetFiles(docxFiles)).catch(() => {
    setPending = null;
    showSetError(SET_CHECK_FAILED_MESSAGE);
  }).finally(() => { setLoadsRunning -= 1; });
  return setLoadQueue;
}

// 1つのファイルを読めなくても残りは読み続け、読めなかったファイルは最後にまとめて知らせる
// (壊れたファイルが1つ混じっただけで、あとのファイルが枠に入らないのを避けるため)。
// 順番待ちのまとまりがある間は、知らせる文をためておき、最後のまとまりのあとにまとめて出す(途中で消さないため)
let setPending = null;
async function loadSetFiles(docxFiles) {
  // 読み込みを始めたら、前の判定し直し(×のあとなど)の結果・エラー・帯の片付けを使わない
  beginSetRun();
  if (!setPending) {
    elements.setError.hidden = true;
    setPending = { notices: [], failures: [] };
  }
  const pending = setPending;
  const { busy, token } = acquireSetBand();
  setFilesReading = true;
  // 思わぬ例外が出ても、読んでいる間の印と帯の札を残さない(残すと、以後の判定し直しが帯を出せず、帯も消えないため)
  let finished = false;
  try {
    // このまとまりで入れたレポートの名前(別のフォルダーの同じ名前のファイルを、入れ直しとみなして外さないため)
    const batchNames = new Set();
    for (let index = 0; index < docxFiles.length; index += 1) {
      const file = docxFiles[index];
      elements.setStatusText.textContent = `${index + 1}/${docxFiles.length}: ${file.name}`;
      try {
        const response = await fetchOrConnectionError(`/api/application-set/report?name=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
          body: await file.arrayBuffer(),
        }, SET_RETRY_AFTER_RESTART);
        const result = await response.json().catch(() => ({}));
        // どのファイルで止まったかを見出しにし、サーバーの文(何が起きたかと次にすること)を続ける
        if (!response.ok) throw userError(`「${file.name}」を読み込めませんでした。${result.error || ANALYZE_FAILED_MESSAGE}`);
        pending.notices.push(...placeDocument(file.name, result, batchNames));
      } catch (error) {
        pending.failures.push({ name: file.name, message: userErrorMessage(error, SET_CHECK_FAILED_MESSAGE) });
        // つながらないときは、残りのファイルも読めないので止める
        if (String(error?.userMessage || '').startsWith(CONNECTION_FAILED_TITLE)) break;
      }
    }
    await busy.settle();
    renderSetSlots();
    finished = true;
  } finally {
    setFilesReading = false;
    // 次のまとまりが順番を待っていれば、帯と知らせる文を残してそちらへ続ける。
    // 判定へ移るときも帯は消さずに渡す(判定の間も帯を出し、消して出し直す点滅を避けるため)
    releaseSetBand(token, { keep: finished });
  }
  if (setLoadsRunning > 1) return;
  setPending = null;
  // 読み込めた書類は枠に入れ、判定もそれに合わせる
  showSetNotice(pending.notices);
  const { isCurrent } = beginSetRun();
  setLoadInCheck = true;
  try {
    await evaluateSetDocuments(isCurrent);
  } finally {
    setLoadInCheck = false;
  }
  // 判定を待つ間に次のファイルを足していたら(まだ順番待ち)、知らせ(置き換え・除外・読めなかったファイル)を
  // その読み込みへ引き継ぎ、最後にまとめて出す(次の読み込みが知らせを上書きして消さないため)
  if (setLoadsRunning > 1 && !setPending && (pending.notices.length || pending.failures.length)) {
    setPending = { notices: pending.notices, failures: pending.failures };
    return;
  }
  if (!pending.failures.length) return;
  // 判定を待つ間に次のファイルを足していたら、読めなかったファイルの知らせはそちらのまとまりの最後に一緒に出す
  if (!isCurrent() && setPending) {
    setPending.notices.unshift(...pending.notices);
    setPending.failures.unshift(...pending.failures);
    return;
  }
  {
    const [first, ...rest] = pending.failures;
    const others = rest.length ? `ほかに${rest.map((item) => `「${item.name}」`).join('、')}も読み込めませんでした。` : '';
    showSetError(`${first.message}${others}`);
  }
}

// 同じファイルを入れ直したとき(表紙の症例番号を直したあとなど)は、前に入れた同じ名前のレポートを外し、どこから外したかを返す
function removeSameNamedReports(fileName) {
  const removed = [];
  if (setDocuments.unnumbered.some((entry) => entry.name === fileName)) removed.push(UNNUMBERED_LABEL);
  setDocuments.unnumbered = setDocuments.unnumbered.filter((entry) => entry.name !== fileName);
  for (const [number, entry] of setDocuments.cases) {
    if (entry.name !== fileName) continue;
    setDocuments.cases.delete(number);
    removed.push(`第${number}症例`);
  }
  return removed;
}

// 読み込んだ1つのファイルを枠に入れ、知らせる文(置き換え・除外)を返す
function placeDocument(fileName, result, batchNames = new Set()) {
  if (result.ignored) return [`「${fileName}」を確認の対象から外しました。${result.reason || ''}`];
  if (result.kind === 'form11' || result.kind === 'form32') {
    const label = result.kind === 'form11' ? '様式1-1' : '様式3-2';
    const previous = setDocuments[result.kind];
    setDocuments[result.kind] = result[result.kind];
    return previous ? [`${label}を「${fileName}」に置き換えました。`] : [];
  }
  const entry = result.case;
  if (!entry) return [];
  const lines = [];
  // 前の読み込みで入れた同じ名前のレポートは入れ直しとみなして外す。同じまとまりの中の同じ名前(別のフォルダー)は外さない
  if (!batchNames.has(entry.name)) {
    const removed = removeSameNamedReports(entry.name);
    const now = Number.isInteger(entry.caseNumber) ? `第${entry.caseNumber}症例` : UNNUMBERED_LABEL;
    if (removed.length && !removed.every((label) => label === now)) lines.push(`「${fileName}」を${removed.map(slotPhrase).join('・')}から${slotPhrase(now)}に移しました。`);
  }
  batchNames.add(entry.name);
  if (!Number.isInteger(entry.caseNumber)) {
    setDocuments.unnumbered.push(entry);
    return [...lines, `「${fileName}」の症例番号を読み取れません。表紙の症例番号を修正してください。`];
  }
  const previous = setDocuments.cases.get(entry.caseNumber);
  setDocuments.cases.set(entry.caseNumber, entry);
  return previous ? [...lines, `第${entry.caseNumber}症例を「${fileName}」に置き換えました。`] : lines;
}

async function evaluateSetDocuments(isCurrent) {
  // ファイルを読んでいる間は、読み込みの帯(ファイル名つき)を残し、判定し直しの帯で上書きしない
  const band = setFilesReading ? null : acquireSetBand();
  const busy = band?.busy;
  // 順番待ちの読み込みがあれば、帯を消さずにそちらへ渡す(判定し直しが先に終わったときも同じ。消すと点滅するため)
  const release = () => {
    if (band) releaseSetBand(band.token, { keep: queuedSetLoads() > 0, current: isCurrent() });
  };
  if (!hasSetDocuments()) {
    elements.setResults.hidden = true;
    release();
    return;
  }
  // 判定の帯に、前の読み込みのファイル名を残さない
  if (busy) elements.setStatusText.textContent = '';
  try {
    const response = await fetchOrConnectionError('/api/application-set/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cases: [...setDocuments.cases.values(), ...setDocuments.unnumbered],
        form11: setDocuments.form11,
        form32: setDocuments.form32,
      }),
    }, SET_RETRY_AFTER_RESTART);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw userError(result.error || SET_CHECK_FAILED_MESSAGE);
    await busy?.settle();
    if (isCurrent()) renderApplicationSet(result);
  } catch (error) {
    await busy?.settle();
    if (!isCurrent()) return;
    // 枠と食い違う前の結果を残さない
    elements.setResults.hidden = true;
    showSetError(userErrorMessage(error, SET_CHECK_FAILED_MESSAGE));
  } finally {
    // あとから判定し直し(×など)が始まっていても使う数を減らす。帯は、使う処理がなくなったときに消える
    release();
  }
}

// 書類の枠。7つを最初から並べ、入れたものはファイル名と外すボタン、まだのものは「なし」を出す。
// 枠が入口と「何が足りないか」の表示を兼ねる
function renderSetSlots() {
  const rows = [
    // 外すボタンは、描いたときに見えていた書類だけを外す(読み込み中に同じ枠が新しいファイルに置き換わっていたら外さない)
    ...CASE_SLOTS.map((number) => { const entry = setDocuments.cases.get(number); return { label: `第${number}症例`, name: entry?.name, remove: () => { if (setDocuments.cases.get(number) === entry) setDocuments.cases.delete(number); } }; }),
    ...setDocuments.unnumbered.map((entry) => ({ label: UNNUMBERED_LABEL, name: entry.name, remove: () => { setDocuments.unnumbered = setDocuments.unnumbered.filter((item) => item !== entry); }, unknown: true })),
    ...['form11', 'form32'].map((kind) => { const form = setDocuments[kind]; return { label: kind === 'form11' ? '様式1-1' : '様式3-2', name: form?.fileName, remove: () => { if (setDocuments[kind] === form) setDocuments[kind] = null; } }; }),
  ];
  elements.setSlots.replaceChildren(...rows.map((row) => {
    const item = document.createElement('li');
    item.className = `set-slot${row.name ? ' filled' : ''}${row.unknown ? ' unknown' : ''}`;
    const label = document.createElement('span');
    label.className = 'set-slot-label';
    label.textContent = row.label;
    const file = document.createElement('span');
    file.className = 'set-slot-file';
    if (row.name) {
      file.textContent = row.name;
    } else {
      // 空の枠は記号だけにし、埋まった行のファイル名だけが文字として目に入るようにする。
      // 選ぶ操作を誘う語は行を押せるように見せるので、読み上げも状態だけを表す語にする
      const mark = document.createElement('span');
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '—';
      const spoken = document.createElement('span');
      spoken.className = 'sr-only';
      spoken.textContent = 'なし';
      file.append(mark, spoken);
    }
    item.append(label, file);
    if (row.name) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'set-slot-remove';
      remove.setAttribute('aria-label', `「${row.name}」を一覧から外す`);
      // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(文字の値)だけを入れる
      remove.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
      remove.addEventListener('click', () => {
        row.remove();
        const { isCurrent } = beginSetRun();
        elements.setError.hidden = true;
        showSetNotice([]);
        renderSetSlots();
        // 外したボタンはなくなるので、操作位置を「ファイルを追加」へ移す
        elements.setFileButton.focus();
        evaluateSetDocuments(isCurrent);
      });
      item.append(remove);
    }
    return item;
  }));
  // 足りない書類がある間は、次にすることがファイルを足すことなので主ボタンにする。7つそろったら結果を主役にするため副ボタンに下げる
  const complete = CASE_SLOTS.every((number) => setDocuments.cases.has(number)) && Boolean(setDocuments.form11) && Boolean(setDocuments.form32);
  elements.setFileButton.classList.toggle('primary', !complete);
  elements.setFileButton.classList.toggle('secondary', complete);
}

// 知らせは1件ずつ分け、2文の知らせは1文ずつ改行する(続きの文は字下げしない。字下げは値など一段下の行に使うため)
function showSetNotice(lines) {
  elements.setNotice.replaceChildren(...lines.map((line) => {
    const item = document.createElement('span');
    item.className = 'set-notice-line';
    const sentences = splitSentences(line);
    if (sentences.length < 2) item.textContent = line;
    else item.append(...sentences.map((text) => Object.assign(document.createElement('span'), { textContent: text })));
    return item;
  }));
  elements.setNotice.hidden = !lines.length;
}

const NOT_APPLICABLE = '—';

function renderApplicationSet(result) {
  const judged = result.checks.filter((check) => check.status !== 'skipped');
  const skipped = result.checks.filter((check) => check.status === 'skipped');
  // 確かめていない項目があるときの適合は、確かめた分だけの適合であることを見出しで言う
  const labels = {
    pass: [result.complete ? '要件を満たしています' : '判定した項目は、要件を満たしています'],
    fail: ['要件を満たしていない項目があります'],
    incomplete: ['判定できない項目があります'],
  };
  const status = labels[result.status] ? result.status : 'incomplete';
  const [title] = labels[status];
  // 確かめた項目が1つもないときは、合否の見出しも件数の札も出さない(「満たしています」と言える中身がない)。
  // 何を足せばよいかは、すぐ下の確かめていない項目の帯が言う
  if (!judged.length) {
    elements.setOverall.className = 'set-overall';
    elements.setOverall.textContent = '判定できる項目がまだありません';
    elements.setSummary.replaceChildren();
    elements.setChecks.replaceChildren();
    renderSkippedChecks(skipped, result.cases || []);
    renderSetCases(result.cases || []);
    elements.setResults.hidden = false;
    return;
  }
  // 判定は見出しの左の線の印でも示す(合格=丸にチェック、不合格=丸に×、判定不能=丸に？。docs/画面/要件の確認.md)
  const marks = { pass: SET_MARK_PATHS.pass, fail: SET_MARK_PATHS.fail, incomplete: SET_MARK_PATHS.unknown };
  elements.setOverall.className = `set-overall ${status}`;
  // eslint-disable-next-line no-restricted-syntax -- 印の形は定数の marks から選び、文書の文字を入れない
  elements.setOverall.innerHTML = `<svg class="set-overall-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${marks[status]}</svg>`;
  elements.setOverall.append(title);
  const summaryRow = document.createElement('div');
  summaryRow.className = 'summary-row';
  // 件数の札は下の一覧と同じ 不適合 → 判定不能 → 適合 の順にする(札が一覧の目次になるため)。確かめていない項目は数えない
  for (const [checkStatus, label] of [['fail', '不適合'], ['unknown', '判定不能'], ['pass', '適合']]) {
    const count = judged.filter((check) => check.status === checkStatus).length;
    summaryRow.append(makeBadge(`${label} ${count}`, `badge set-${checkStatus}${count ? '' : ' is-zero'}`));
  }
  elements.setSummary.replaceChildren(summaryRow);
  // 様式1-1・3-2の記入の点検は、記載チェックと同じく問題のあるものだけを出し、適合は1行に畳む
  // (記入の点検は細かく数が多いので、要件と同じ重さで並べると一覧が長くなり、要件の合否が埋もれるため)。
  // 申請の要件(要領・チェックリストの要件)は、全体に問題がないときは何を確かめて合格したかを見せるため全部の項目を開いて並べ、
  // どこかの段に問題があるときは記入の段と同じく適合を畳む(要件の適合の行が、下の段の直すものを最初の画面から押し出さないように)
  const requirements = judged.filter((check) => SET_REQUIREMENT_IDS.has(check.id));
  const forms = judged.filter((check) => !SET_REQUIREMENT_IDS.has(check.id));
  const hasProblems = judged.some((check) => check.status !== 'pass');
  const sections = [];
  if (requirements.length) {
    const problems = sortSetChecks(requirements.filter((check) => check.status !== 'pass'));
    sections.push(hasProblems
      ? makeSetFoldedSection('申請の要件', problems, requirements.filter((check) => check.status === 'pass'), 'requirements')
      : makeSetCheckSection('申請の要件', requirements));
  }
  if (forms.length) {
    const problems = sortSetChecks(forms.filter((check) => check.status !== 'pass'));
    sections.push(makeSetFoldedSection('様式1-1・様式3-2の記載', problems, forms.filter((check) => check.status === 'pass'), 'forms'));
  }
  elements.setChecks.replaceChildren(...sections);
  renderSkippedChecks(skipped, result.cases || []);
  renderSetCases(result.cases || []);
  elements.setResults.hidden = false;
}

// 申請の要件の段に並べる点検(事務取扱要領・申請者用チェックリストの要件と、書類の申請日の一致)。ほかは様式の記入の段に入れる
const SET_REQUIREMENT_IDS = new Set([
  'case_numbers', 'application_dates', 'admission_措置入院', 'admission_医療保護入院', 'iryohogo_attendance',
  'recent_cases', 'older_cases', 'form11_experience', 'form11_training',
]);

// 段ごとに、問題のなかった項目を畳んだ行を開いたか。足すたびに判定し直しても、開いたままにする
const setPassedOpen = { requirements: false, forms: false };

// 問題のある項目を並べ、問題のなかった項目を1行に畳んで添えた段
function makeSetFoldedSection(title, problems, passed, key) {
  const section = makeSetCheckSection(title, problems);
  if (passed.length) section.append(makeSetPassedFold(passed, problems.length > 0, key));
  return section;
}

// 直すものから読めるよう、不適合 → 判定不能 → 適合 の順に並べる(同じ判定の中は元の順)
function sortSetChecks(checks) {
  const order = { fail: 0, unknown: 1, pass: 2 };
  return [...checks].sort((a, b) => (order[a.status] ?? 1) - (order[b.status] ?? 1));
}

function makeSetCheckSection(title, checks) {
  const section = document.createElement('section');
  section.className = 'set-check-section';
  const heading = document.createElement('h4');
  heading.textContent = title;
  section.append(heading);
  if (checks.length) {
    const list = document.createElement('div');
    list.className = 'set-check-list';
    list.append(...checks.map(makeSetCheckRow));
    section.append(list);
  }
  return section;
}

// 判定の印は3つとも丸で囲み、見出しの大きな印と一覧の 16px の印で同じ形にする。丸のない×は書類の枠の「外す」
// ボタン、三角は失敗(エラーの帯・入力の誤り)の印なので、判定とは形で見分けられるようにする(DESIGN.md 第11節)。
// 判定不能は、読み取れずに決められないことを？で示す。中身はアプリが決めた絵だけで、文書の文字は入れない
const SET_MARK_PATHS = {
  pass: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  fail: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
  unknown: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.9.7c0 1.7-2.4 2.1-2.4 3.6M12 17h.01"/>',
};
const setStatusIcon = (paths) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const SET_STATUS_ICONS = {
  pass: setStatusIcon(SET_MARK_PATHS.pass),
  fail: setStatusIcon(SET_MARK_PATHS.fail),
  unknown: setStatusIcon(SET_MARK_PATHS.unknown),
};

function makeSetCheckRow(check) {
  const card = document.createElement('article');
  card.className = `set-check ${check.status}`;
  const icon = document.createElement('span');
  icon.className = 'set-check-icon';
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  icon.innerHTML = SET_STATUS_ICONS[check.status] || SET_STATUS_ICONS.unknown;
  // 絵は読み上げないので、判定の名前を読み上げ用に添える(件数のまとめと同じ名前)
  const spoken = document.createElement('span');
  spoken.className = 'sr-only';
  spoken.textContent = { pass: '適合', fail: '不適合' }[check.status] || '判定不能';
  icon.append(spoken);
  const body = document.createElement('div');
  const label = document.createElement('strong');
  label.textContent = check.label;
  body.append(label, ...(Array.isArray(check.items) && check.items.length ? check.items.map(makeSetFindingLines) : [makeSetDetail(check.detail)]));
  card.append(icon, body);
  return card;
}

// 説明は1文ずつ改行して出す(列の幅で文の途中から次の文が始まると読み分けにくいため)
function makeSetDetail(text) {
  const detail = document.createElement('small');
  const lines = splitSentences(text);
  if (lines.length < 2) {
    detail.textContent = text;
    return detail;
  }
  detail.append(...lines.map((line) => Object.assign(document.createElement('span'), { className: 'set-detail-line', textContent: line })));
  return detail;
}

// 記入の点検の説明は、1つの問題を1つの文にし、比べた値を書類ごとに字下げした行で続ける(値を1文に詰めると読み分けにくいため)
function makeSetFindingLines(item) {
  const group = document.createElement('div');
  group.className = 'set-finding';
  group.append(makeSetDetail(item.text));
  for (const entry of item.values || []) {
    // 名前のない行(空欄の欄の並びなど)は値だけを出す
    const line = document.createElement('small');
    line.className = 'set-finding-value';
    line.textContent = entry.label ? `${entry.label}：${entry.value}` : entry.value;
    group.append(line);
  }
  return group;
}

// 問題のなかった点検は1行に畳み、開くと適合の軽い行(説明つき)で見せる。key は開いたかを覚える段(setPassedOpen)
function makeSetPassedFold(passed, hasProblems, key) {
  const fold = document.createElement('details');
  fold.className = 'set-passed';
  fold.open = setPassedOpen[key];
  fold.addEventListener('toggle', () => { setPassedOpen[key] = fold.open; });
  const summary = document.createElement('summary');
  const icon = document.createElement('span');
  icon.className = 'set-check-icon';
  icon.setAttribute('aria-hidden', 'true');
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  icon.innerHTML = SET_STATUS_ICONS.pass;
  summary.append(icon, hasProblems ? `ほかの${passed.length}項目は問題ありません` : `${passed.length}項目とも問題ありません`);
  const list = document.createElement('div');
  list.className = 'set-check-list';
  list.append(...passed.map(makeSetCheckRow));
  fold.append(summary, list);
  return fold;
}

// 足りない書類で確かめていない項目は、合否に入れず、判定の見出しのすぐ下に灰色の帯でまとめる
// (見出しの「満たしています」が確かめた分だけの話だという前提なので、一覧の下に置くと読み落とされる)。
// 1行目に次にすること(何を足せば何項目を確かめるか)を言い、下に書類の名前を左の列にして項目を並べる。
// 項目は判定の一覧の見出しと同じ短い名前で並べ、数も並んだ項目で数える(並んだ名前と数が食い違わないように)
function renderSkippedChecks(skipped, cases) {
  const readNumbers = new Set(cases.map((entry) => entry?.caseNumber).filter(Number.isInteger));
  const missingNumbers = [1, 2, 3, 4, 5].filter((value) => !readNumbers.has(value));
  const reportsName = missingNumbers.length ? `第${missingNumbers.join('・第')}症例` : '残りの症例';
  const docName = (item) => ({ reports: reportsName, form11: '様式1-1', form32: '様式3-2' }[item]);
  // 2つの書類が要る項目は、1つの書類の行に入れる(様式1-1 > 様式3-2 > 症例の順。様式1-1と3-2の申請者情報は様式1-1の行、担当期間も様式1-1の行)
  // 申請日の一致は、どれか1つを足せば確かめるので、足りない書類の先頭(症例があれば症例)の行に入れる
  const lineOf = (check) => {
    const missing = check.missing || [];
    if (check.id === 'application_dates') return ['reports', 'form32', 'form11'].find((item) => missing.includes(item));
    return ['form11', 'form32', 'reports'].find((item) => missing.includes(item));
  };
  const ordered = [...skipped].sort((a, b) => skippedOrder(a.id) - skippedOrder(b.id));
  // 書類は、点検の並びと同じく症例・様式3-2・様式1-1の順に決めて並べる(足りない書類の組み合わせで順が入れ替わらないように)
  const needed = ['reports', 'form32', 'form11'].filter((item) => ordered.some((check) => (check.missing || []).includes(item)));
  const groups = new Map(needed.map((item) => [item, []]));
  for (const check of ordered) {
    const labels = groups.get(lineOf(check));
    const name = check.short || check.label;
    if (labels && !labels.includes(name)) labels.push(name);
  }
  const rows = [...groups].filter(([, labels]) => labels.length);
  const count = rows.reduce((sum, [, labels]) => sum + labels.length, 0);
  const lead = document.createElement('strong');
  lead.textContent = `${joinNames(needed.map(docName))}を追加すると、あと${count}項目を判定できます。`;
  const list = document.createElement('div');
  list.className = 'set-skipped-list';
  list.replaceChildren(...rows.map(([item, labels]) => {
    const row = document.createElement('div');
    row.className = 'set-skipped-row';
    const doc = document.createElement('span');
    doc.className = 'set-skipped-doc';
    doc.textContent = docName(item);
    const names = document.createElement('span');
    names.textContent = labels.join('、');
    row.replaceChildren(doc, names);
    return row;
  }));
  const lines = [list];
  // 番号を読めないレポートは足りない症例に数えない(入れ直す前の同じ症例かもしれないため)ので、足すべきなのか表紙を直すべきなのかを言い添える
  const unnumbered = cases.some((entry) => !Number.isInteger(entry?.caseNumber));
  if (unnumbered && skipped.some((check) => (check.missing || []).includes('reports'))) {
    // 1件の知らせの2文は、間を空けずに1文ずつ改行する(帯の行どうしの間は件の切れ目に使うため)
    const note = document.createElement('span');
    note.className = 'set-skipped-line';
    note.replaceChildren(...splitSentences('症例番号を読み取れないレポートは含まれていません。表紙の症例番号を修正してください。')
      .map((text) => Object.assign(document.createElement('span'), { textContent: text })));
    lines.unshift(note);
  }
  elements.setSkipped.replaceChildren(lead, ...lines);
  // 並べる項目がなければ帯を出さない(書類の分からない項目だけのときに、中身のない帯を出さないように)
  elements.setSkipped.hidden = !count;
}

// 帯の中の並びは、書類を手に取って上から見直す順(症例の要件、様式3-2・様式1-1の欄の上から下)にする
const SKIPPED_ORDER = [
  'case_numbers', 'application_dates', 'admission_措置入院', 'admission_医療保護入院', 'iryohogo_attendance', 'recent_cases', 'older_cases',
  'form32_shoulder', 'form32_choices', 'form32_requirements', 'form32_reports',
  'form11_blanks', 'form11_age', 'forms_identity', 'form11_periods', 'form11_totals', 'form11_experience', 'work_periods', 'form11_training',
];
function skippedOrder(id) {
  const index = SKIPPED_ORDER.indexOf(id);
  return index === -1 ? SKIPPED_ORDER.length : index;
}

// 「AとB」「A、BとC」のように並べる
function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join('、')}と${names[names.length - 1]}`;
}

// 読み込んだ症例の値の表。どのファイルかは書類の枠で分かるので、ファイルの列は置かない
function renderSetCases(cases) {
  elements.setCases.replaceChildren();
  elements.setTableWrap.hidden = !cases.length;
  for (const item of [...cases].sort((a, b) => (a.caseNumber || 99) - (b.caseNumber || 99))) {
    const row = document.createElement('tr');
    const values = [
      ['症例', item.caseNumber ? `第${item.caseNumber}症例` : '読み取れない'],
      ['入院形態', item.admissionType || '読み取れない'],
      ['申請日', item.applicationDate || '読み取れない'],
      ['診療開始日', item.careStart || '読み取れない'],
      // 立会いの要件で数えるのは医療保護入院だけなので、ほかの入院形態では値を出さない(読めない値を直す対象に見せないため)。
      // 入院形態を読めない症例は医療保護入院かもしれないので、ふだんどおり出す
      ['指定医診察の立会い', item.admissionType && item.admissionType !== '医療保護入院'
        ? NOT_APPLICABLE
        : (item.attendedDesignatedExam === true ? '立ち会った' : (item.attendedDesignatedExam === false ? '立ち会っていない' : '読み取れない'))],
    ];
    for (const [label, value] of values) {
      const cell = document.createElement('td');
      cell.dataset.label = label;
      cell.textContent = value;
      // 読み取れなかった値は直す対象なので、判定の一覧の判定不能と同じ琥珀色で示す
      if (value === '読み取れない') cell.className = 'set-unknown-value';
      else if (value === NOT_APPLICABLE) {
        cell.className = 'set-not-applicable';
        cell.setAttribute('aria-label', '当てはまらない');
      }
      row.append(cell);
    }
    elements.setCases.append(row);
  }
}

// 処理中の帯には触れない(帯は使う処理がなくなったときに消える。選び方のエラーで、続いている判定の帯を消さないため)
function showSetError(message) {
  setAlertText(elements.setError, message);
  elements.setError.hidden = false;
}

async function filesFromDrop(dataTransfer) {
  const entries = [...(dataTransfer.items || [])].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dataTransfer.files];
  const nested = await Promise.all(entries.map(filesFromEntry));
  return nested.flat();
}

async function filesFromEntry(entry) {
  if (entry.isFile) return new Promise((resolve) => entry.file((file) => resolve([file]), () => resolve([])));
  if (!entry.isDirectory) return [];
  const reader = entry.createReader();
  const children = [];
  while (true) {
    const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
    if (!batch.length) break;
    children.push(...batch);
  }
  return (await Promise.all(children.map(filesFromEntry))).flat();
}
