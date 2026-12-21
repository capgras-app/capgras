'use strict';
// ケースレポートの読み込み(記載チェック・数字の表記のやり直し・版・読み取れなかった項目・文字数)。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

// AI添削の実行中・保存前は、ファイルを選ぶ画面を開く前に確認する(選んでから断られる二度手間を避ける)
elements.fileButton.addEventListener('click', (event) => {
  event.stopPropagation();
  confirmReload(null, () => elements.fileInput.click());
});
elements.fileInput.addEventListener('change', () => {
  const [file] = elements.fileInput.files;
  // 同じファイルを選び直しても change が起きるよう空にする
  elements.fileInput.value = '';
  if (file) analyze(file);
});
// 結果の上の飛び先。押した一覧の見出しへ移り、キーボードの操作位置もそこへ移す(docs/画面/指摘一覧.md)
for (const button of [elements.jumpLocal, elements.jumpAi]) {
  button.addEventListener('click', () => {
    const heading = document.getElementById(button.dataset.target);
    if (!heading) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    heading.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    heading.focus({ preventScroll: true });
  });
}
// 手順のカードの下の取り扱いの注意を開いたとき、画面の下にはみ出した分だけ送り、最後の項目まで見えるようにする。
// 送るときは、押した見出しを貼り付いたヘッダーの下に残し、操作位置(フォーカス)は動かさない。
// 動きを減らす設定では、styles.css の scroll-behavior の指定で一度に移る(docs/画面/構成と部品.md)
elements.singlePrivacyNotice?.addEventListener('toggle', () => {
  const notice = elements.singlePrivacyNotice;
  // 注意は手順の列に入っていて、列が留まっている間は列の位置の計算だけで最後まで見えるので、開け閉めのたびに先に列を置き直す
  // (閉じたときも置き直すのは、描き直しが止まっている間に開け閉めすると、大きさの監視が変化を見逃して列が上にずれたまま残るため)
  placeStickyRails();
  if (!notice.open) return;
  const gap = 16;
  const rect = notice.getBoundingClientRect();
  const overflow = rect.bottom + gap - window.innerHeight;
  // 位置の計算は 1px 単位なので、1px 未満のはみ出しでは送らない
  if (overflow < 1) return;
  // ヘッダーは上端に貼り付くので、送ったあとに見出しを隠す高さは貼り付いたヘッダーが画面に出す高さになる
  const headerHeight = stuckHeaderHeight();
  const distance = Math.min(overflow, rect.top - headerHeight - gap);
  if (distance > 0) window.scrollBy({ top: distance });
});
// 数字の表記は人ごとにほぼ決まっているので、前に選んだものを次の起動でも選んでおく(起動のたびに押し直さずに済むように)。
// 保存できない環境では今までどおり「すべて半角」から始める
const DIGIT_RULE_KEY = 'shitei-digit-rule';
function rememberDigitRule(digitRule) {
  // eslint-disable-next-line no-restricted-syntax -- 数字の表記の設定(記号)だけを書く
  try { localStorage.setItem(DIGIT_RULE_KEY, digitRule); } catch { /* Keep this page usable. */ }
}
try {
  const saved = localStorage.getItem(DIGIT_RULE_KEY);
  const radio = saved === 'mixed' || saved === 'hankaku' ? document.querySelector(`input[name="digit-rule"][value="${saved}"]`) : null;
  if (radio) radio.checked = true;
} catch { /* Storage may be disabled. */ }
// 読み込んだあとに数字の表記を変えたら、記載チェックだけやり直す(AI添削には使わない設定なので、AIの結果は残す)
for (const radio of document.querySelectorAll('input[name="digit-rule"]')) {
  radio.addEventListener('change', () => {
    rememberDigitRule(selectedDigitRule());
    recheckDigitRule();
  });
}
// 左の列を留める高さ(レポートの添削の手順の列と、要件の確認の書類の枠のカード)。ふだんは貼り付いたヘッダーの下の帯のすぐ下
// (右の作業面の切れ目と同じ高さ)に置き、列の上の端が隠れないようにする。
// 窓が低くて列が収まらないとき(処理中の帯やお知らせが出たときなど)は、下端を画面の下から 16px に合わせ、
// 下の端(③の保存、書類の枠の最後の行)を見えるままにする(上の端はヘッダーの下に入ってよい)。列が縦に並ぶ狭い幅では留めないので効かない
// 手順の列には手順のカードとすぐ下の取り扱いの注意が入る(閉じた注意の見出しも、列と一緒に画面に残す)
const stickyRails = [...document.querySelectorAll('.rail-column, .set-rail')];
const siteHeader = document.querySelector('.site-header');
const setPanel = document.querySelector('.application-set-panel');
const setRail = document.querySelector('.set-rail');
const setTail = document.querySelector('.set-release-note');
const setResults = document.querySelector('#set-results');
function placeStickyRails() {
  if (!siteHeader) return;
  const gap = 16;
  const below = stuckHeaderHeight() + headerBandHeight();
  for (const rail of stickyRails) {
    const fitted = window.innerHeight - rail.getBoundingClientRect().height - gap;
    rail.style.setProperty('--rail-top', `${Math.round(Math.min(below, fitted))}px`);
  }
  placeSetTail();
}
// 要件の確認で判定のカードが左のカードより長いとき、ページの下に余白を足し、判定のカードの下端が左のカードの下端まで
// 上がってくるところまで送れるようにする。そこから先は左のカードも一緒に上がり(留める範囲がパネルの中までのため)、
// 一番下で左右のカードの下端がそろう。左のカードは下へは動かさない(右が上へ流れる間に左が下へ動くと、逆向きの動きになるため)
function placeSetTail() {
  // 留める列の一覧にない(画面に書類の枠のカードがない)ときは何もしない
  if (!setPanel || !setTail || !stickyRails.includes(setRail)) return;
  const current = Number.parseFloat(setTail.style.getPropertyValue('--set-tail')) || 0;
  let extra = 0;
  const panelRect = setPanel.getBoundingClientRect();
  const railRect = setRail.getBoundingClientRect();
  // 縦一列(留めない幅)・隠れているとき・判定のカードが左より長くないときは足さない。
  // 判定が出る前も足さない(投入欄が窓の下まで伸びる作りで、余白を足すと投入欄が縮んで余白が要らなくなり、外すとまた伸びて、足し外しが描画のたびに続くため)
  if (!setPanel.hidden && setResults && !setResults.hidden && getComputedStyle(setRail).position === 'sticky' && panelRect.height - railRect.height > 1) {
    const railTop = Number.parseFloat(setRail.style.getPropertyValue('--rail-top')) || 0;
    // ページの終わりは版番号の下の余白の端(余白はページの外へ抜けるので、ページの高さからは測らない。足した余白は除く)
    const tailBottom = setTail.getBoundingClientRect().bottom + Number.parseFloat(getComputedStyle(setTail).marginBottom) - current;
    // もともと窓に収まるページでは足さない(要らないスクロールを生まないため)
    if (tailBottom + window.scrollY > window.innerHeight) {
      extra = Math.max(0, Math.round(window.innerHeight - (tailBottom - panelRect.bottom) - (railTop + railRect.height)));
    }
  }
  if (extra !== current) setTail.style.setProperty('--set-tail', `${extra}px`);
}
// 監視を始めた時点で一度呼ばれるので、読み込んだときの位置もここで決まる。モードの切り替えで隠れていた列が出たときも、大きさが変わるので呼ばれる
// (要件の確認のパネルは、判定が出たり変わったりして右のカードの高さが変わったときに、下の余白を決め直すため)
if (stickyRails.length && siteHeader && 'ResizeObserver' in window) {
  const observer = new ResizeObserver(placeStickyRails);
  for (const rail of stickyRails) observer.observe(rail);
  if (setPanel) observer.observe(setPanel);
  observer.observe(siteHeader);
  window.addEventListener('resize', placeStickyRails);
}

// ファイルは窓のどこに落としても受け取る(個別レポートは右の作業面、要件の確認は書類を足したのと同じ)。
// 受け取る所の外に落とすと、ブラウザーがファイルを開くかダウンロードし、迷ううえにレポートの写しが残るため。
// 受け取る所は、ファイルが窓に入った時点で淡い青緑にして示す。確認のダイアログが開いている間は受け取らない
function currentDropTarget() {
  return elements.applicationSetMode.hidden ? elements.workArea : elements.applicationSetMode;
}
function isFileDrag(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files');
}
function clearDragging() {
  elements.workArea.classList.remove('dragging');
  elements.applicationSetMode.classList.remove('dragging');
}
for (const eventName of ['dragenter', 'dragover']) document.addEventListener(eventName, (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  if (openDialog()) {
    event.dataTransfer.dropEffect = 'none';
    return;
  }
  currentDropTarget().classList.add('dragging');
});
// 窓の外へ出たとき(移る先がない)だけ消す。窓の中で部品をまたぐたびに消さない
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) clearDragging();
});
document.addEventListener('drop', (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  clearDragging();
  if (openDialog()) return;
  if (currentDropTarget() === elements.applicationSetMode) {
    filesFromDrop(event.dataTransfer).then(analyzeApplicationSet);
    return;
  }
  const [file] = event.dataTransfer.files;
  if (file) confirmReload(file.name, () => analyze(file));
});

async function analyze(file) {
  // 前のファイルの記載チェックのやり直し・AI添削・保存の写しを古くし、ファイルごとの状態を作り直す(app-state.js)
  const load = beginFileLoad();
  stopAiTimer();
  elements.aiStatus.hidden = true;
  // 前のファイルの「AIへ送信できません」を残さない(新しいファイルも送れないように見えるため)
  elements.aiError.hidden = true;
  elements.aiResults.hidden = true;
  elements.resultJumps.hidden = true;
  elements.aiPassNotice.hidden = true;
  elements.aiButton.disabled = true;
  elements.exportButton.disabled = true;
  // 前のファイルの「保存しました」などを残さない(新しいファイルの保存と読み違えるため)
  setExportNote('');
  elements.error.hidden = true;
  elements.results.hidden = true;
  elements.dropZone.hidden = false;
  setStep1Done(false);
  updateStepButtons();
  // エラーの帯は、何が起きたか(見出し)と次にすることの2文にする
  if (isOldWordFile(file)) return showError(OLD_DOC_MESSAGE);
  if (!file.name.toLowerCase().endsWith('.docx')) return showError('このファイルはWordファイル（.docx）ではありません。拡張子が .docx のケースレポートを選択してください。');
  if (file.size > 20 * 1024 * 1024) return showError('ファイルの大きさが20MBを超えています。20MB以下のケースレポートを選択してください。');
  elements.statusTitle.textContent = '記載チェックを実行しています';
  elements.statusFile.textContent = file.name;
  const busy = beginBusy(elements.status);
  try {
    const bytes = await file.arrayBuffer();
    if (!load.isCurrent()) return;
    const digitRule = selectedDigitRule();
    const response = await fetchOrConnectionError(`/api/analyze?digitRule=${digitRule}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: bytes,
    }, `${window.AppName.APP_NAME}を起動し直して、ファイルをもう一度選択してください。`);
    const data = await response.json().catch(() => ({}));
    await busy.settle();
    if (!load.isCurrent()) return;
    if (!response.ok) throw userError(data.error || ANALYZE_FAILED_MESSAGE);
    digitRuleApplied(digitRule);
    renderResults(file.name, data);
    enableActions(file, bytes);
  } catch (error) {
    if (!load.isCurrent()) return;
    await busy.settle();
    if (load.isCurrent()) showError(userErrorMessage(error, ANALYZE_FAILED_MESSAGE));
  } finally {
    if (load.isCurrent()) endBusy(elements.status);
  }
  // 解析の途中で数字の表記を変えていたら、変えた後の表記でやり直す
  if (load.isCurrent() && fileState.lastFile && selectedDigitRule() !== lastDigitRule) recheckDigitRule();
}

function selectedDigitRule() {
  return document.querySelector('input[name="digit-rule"]:checked')?.value === 'mixed' ? 'mixed' : 'hankaku';
}

// 数字の表記を変えたときに、読み込み済みのファイルの記載チェックだけをやり直す
// (やり直している間だけ解析中の表示を出し、終わったら指摘一覧を入れ替える)。
// 表記はAI添削に送らない設定なので、AIの結果はそのまま残し、記載チェックとの重なりだけ組み直す
const DIGIT_RULE_CHANGED_NOTE = '数字の表記を変更したため、もう一度保存してください。';
// やり直しに失敗したら表記の選択を元に戻すので、選び直してもらう
const RECHECK_FAILED_MESSAGE = '記載チェックをやり直せませんでした。数字の表記をもう一度選択してください。';
async function recheckDigitRule() {
  // ファイルを読み込む前なら、次の読み込みで使うだけ
  if (!fileState.lastFile || !fileState.lastFileBytes) return;
  const digitRule = selectedDigitRule();
  if (digitRule === lastDigitRule) {
    // やり直しの途中で元の表記に戻したら、途中の結果は使わない(指摘一覧はすでに元の表記のもの)
    discardDigitRuleCheck();
    endBusy(elements.status);
    return;
  }
  const { isCurrent } = beginDigitRuleCheck();
  elements.error.hidden = true;
  elements.statusTitle.textContent = '記載チェックをやり直しています';
  elements.statusFile.textContent = '';
  const busy = beginBusy(elements.status);
  try {
    // 起動し直すと読み込んだファイルは消えるので、つながらないときは読み込み直しを案内する
    const response = await fetchOrConnectionError(`/api/analyze?digitRule=${digitRule}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: fileState.lastFileBytes,
    }, `${window.AppName.APP_NAME}を起動し直して、ファイルをもう一度選択してください。`);
    const data = await response.json().catch(() => ({}));
    await busy.settle();
    if (!isCurrent()) return;
    if (!response.ok) throw userError(data.error || RECHECK_FAILED_MESSAGE);
    const wasSaved = fileState.aiResultSaved;
    digitRuleApplied(digitRule, data.findings || []);
    renderFindings(fileState.localFindings);
    if (fileState.lastAiData) renderAiFindings(fileState.lastAiData, { scroll: false });
    // 保存済みの Word は前の表記の指摘のままなので、保存し直しを促す(スキップを変えたときと同じ)
    if (wasSaved) {
      setStepState(3, 'ready');
      setExportNote(DIGIT_RULE_CHANGED_NOTE);
    }
  } catch (error) {
    if (!isCurrent()) return;
    await busy.settle();
    if (!isCurrent()) return;
    // 画面の選択を、指摘一覧が使っている表記に戻す(選択と結果を食い違わせない)
    const previous = document.querySelector(`input[name="digit-rule"][value="${lastDigitRule}"]`);
    if (previous) previous.checked = true;
    rememberDigitRule(lastDigitRule);
    showError(userErrorMessage(error, RECHECK_FAILED_MESSAGE));
  } finally {
    if (isCurrent()) endBusy(elements.status);
  }
}

function renderResults(filename, data) {
  localFindingsLoaded(data.findings || []);
  elements.aiResults.hidden = true;
  elements.resultJumps.hidden = true;
  elements.aiPassNotice.hidden = true;
  elements.aiFindingsList.replaceChildren();
  elements.aiFindingSummary.replaceChildren();
  elements.aiMeta.textContent = '';
  elements.filename.textContent = filename;
  renderVersion(data.meta.templateVersion);
  fileState.unparseableItems = data.meta.unparseableItems || [];
  renderUnparseable(fileState.unparseableItems, data.findings || []);
  renderCount(data.charCount);
  renderFindings(fileState.localFindings);
  elements.dropZone.hidden = true;
  elements.results.hidden = false;
  // 記載チェックが終わったら画面の一番上から見せる(手順①の完了・ファイル名・文字数の欄が目に入る)
  window.scrollTo({ top: 0 });
}

// 対応外の版の文書は読み込む前に断るので、読み込めた文書の版が正しいことは画面に書かない(いつも同じ表示になるため)。
// 版の表記を確かめられなかったときだけ、結果がずれるおそれがあるので注意(琥珀)のお知らせを隠さずに出す。
// 読み込みは済んでいて止まるエラーではないので、赤にしない。何が分かったかと、なぜ確かめるのかを1文ずつ書く
function renderVersion(version) {
  elements.versionAlert.hidden = version.known;
  elements.versionAlert.replaceChildren();
  if (version.known) return;
  const title = document.createElement('strong');
  title.textContent = '様式の版を確認してください';
  const found = Object.assign(document.createElement('span'), { className: 'alert-line' });
  found.textContent = !version.value ? '表紙に様式の版の記載が見つかりませんでした。'
    : version.value !== version.expected ? `表紙の様式の版「${version.value}」が、このアプリが対応する「${version.expected}」と一致しません。`
    : '表紙の様式の版を正確に読み取れませんでした。';
  const why = Object.assign(document.createElement('span'), { className: 'alert-line' });
  // AI添削も同じ様式の読み取りの結果(項目の区切り・伏せ字にする欄)を使うので、両方の結果に関わる
  why.textContent = `様式が${version.expected}でない場合、記載チェックとAI添削の結果が正しくないことがあります。`;
  elements.versionAlert.append(title, found, why);
}

// 空欄か読み取れないことを指摘一覧ですでに伝えている欄は、ここに重ねて出さない。
// この帯は「指摘には出ていないが読み取れなかった欄があり、関わるほかの指摘が不正確かもしれない」ことを知らせる
function renderUnparseable(allItems, findings = []) {
  const flagged = new Set(findings.flatMap((finding) => [finding.section_id, finding.field_id]).filter(Boolean));
  const items = allItems.filter((item) => !flagged.has(item.id));
  elements.parseAlert.hidden = items.length === 0;
  elements.parseAlert.replaceChildren();
  if (!items.length) return;
  // 注意の三角は帯の頭に CSS で描く(琥珀の帯はすべて同じ)
  const title = document.createElement('strong');
  title.textContent = `読み取れなかった項目 ${items.length}件`;
  const list = document.createElement('ul');
  list.className = 'parse-tags';
  for (const item of items) {
    const tag = document.createElement('li');
    tag.textContent = item.label;
    list.append(tag);
  }
  const detail = document.createElement('span');
  detail.textContent = '原文を確認してください。これらの項目についての指摘は、正確でないことがあります。';
  elements.parseAlert.append(title, list, detail);
}

// 文字数は「本文の文字数」の1枚のカードにし、文字数欄の記入はその中の1行にする(同じ数の話を2か所に分けない)。
// 問題のあるときだけ、判定した行の中に印を出す(範囲内はメーターと適正範囲の数で分かり、記入の行も一致のときは何も添えない)。
// 印は色だけに頼らず、注意の三角と「範囲外」の文字にする。ずれは +/− で書き、範囲外の札に入れて一緒に読めるようにする
const GAUGE_MAX = 3000;
const signedChars = (value) => `${value > 0 ? '+' : '−'}${Math.abs(value).toLocaleString('ja-JP')}字`;
function renderCount(count) {
  const chars = (value) => `${Number(value).toLocaleString('ja-JP')}字`;
  const min = count.min ?? 1200;
  const max = count.max ?? 2500;
  elements.actualCount.textContent = Number(count.actual).toLocaleString('ja-JP');
  const gap = count.actual > max ? count.actual - max : count.actual < min ? count.actual - min : 0;
  elements.rangeNote.textContent = `適正 ${min.toLocaleString('ja-JP')}〜${chars(max)}`;
  elements.rangeState.hidden = count.inRange;
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  elements.rangeState.innerHTML = count.inRange ? '' : ALERT_ICON;
  if (!count.inRange) elements.rangeState.append(`範囲外 ${signedChars(gap)}`);
  elements.gaugeRange.style.left = `${(min / GAUGE_MAX) * 100}%`;
  elements.gaugeRange.style.width = `${((max - min) / GAUGE_MAX) * 100}%`;
  elements.gaugeMarker.style.left = `${Math.max(0, Math.min(100, (count.actual / GAUGE_MAX) * 100))}%`;
  elements.gaugeMarker.classList.toggle('is-out', !count.inRange);
  // 文字数欄の記入はメーターの下の1行。実測と同じなら記入値だけを書き、違うときだけずれを添える
  // difference は「実測 − 記入」。記入した数が実測より多ければ +、少なければ − になるよう向きを反転して書く
  const missing = count.declared === null;
  elements.declaredCount.textContent = missing ? '' : chars(count.declared);
  // 数がないのは必須の指摘なので、範囲外と同じ赤い札(文字と印つき)で注意を引く
  elements.declaredState.hidden = !missing;
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  elements.declaredState.innerHTML = missing ? ALERT_ICON : '';
  if (missing) elements.declaredState.append('なし');
  // ずれは推奨の指摘と同じ黄の点と文字にする(一覧の重要度の書き方とそろえる)
  const differs = !missing && count.difference !== 0;
  elements.declaredDifference.hidden = !differs;
  elements.declaredDifference.textContent = differs ? `実測より ${signedChars(-count.difference)}` : '';
}

// ローカルチェックの指摘や解析不能項目があってもAI添削は実行できる。
function enableActions(file, bytes) {
  fileReady(file, bytes);
  setStep1Done(true);
  elements.exportButton.disabled = true;
  setExportNote(EXPORT_WAIT_NOTE);
  setStepState(3, 'future');
  elements.aiButton.disabled = false;
  setStepState(2, 'ready');
  updateStepButtons();
}

// 評価基準の画面から戻ったときは、開いていた方の画面を開く(「戻る」で別の画面が開くと迷うため)。
// 画面のスクリプトをすべて読んだあとに切り替える(要件の確認の描画がほかのファイルの関数を使うため)
try {
  if (sessionStorage.getItem(MODE_KEY) === 'set') switchMode('set');
} catch { /* Storage may be disabled. */ }
