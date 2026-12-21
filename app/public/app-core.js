'use strict';
// 画面の部品の取り出し・共通の小さな部品(札・手順の状態・エラーの表示・保存ボタンの下の説明)。状態は app-state.js。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

const elements = {
  singlePrivacyNotice: document.querySelector('#single-privacy-notice'),
  singleModeButton: document.querySelector('#single-mode-button'),
  setModeButton: document.querySelector('#set-mode-button'),
  singleMode: document.querySelector('#single-mode'),
  applicationSetMode: document.querySelector('#application-set-mode'),
  setFileInput: document.querySelector('#set-file-input'),
  setFileButton: document.querySelector('#set-file-button'),
  setFileButtonLabel: document.querySelector('#set-file-button-label'),
  setSlots: document.querySelector('#set-slots'),
  setNotice: document.querySelector('#set-notice'),
  setSkipped: document.querySelector('#set-skipped'),
  setTableWrap: document.querySelector('#set-table-wrap'),
  setStatus: document.querySelector('#set-status'),
  setStatusText: document.querySelector('#set-status-text'),
  setError: document.querySelector('#set-error'),
  setResults: document.querySelector('#set-results'),
  setOverall: document.querySelector('#set-overall'),
  setSummary: document.querySelector('#set-summary'),
  setChecks: document.querySelector('#set-checks'),
  setCases: document.querySelector('#set-cases'),
  dropZone: document.querySelector('#drop-zone'),
  workArea: document.querySelector('#work-area'),
  fileInput: document.querySelector('#file-input'),
  fileButton: document.querySelector('#file-button'),
  fileButtonLabel: document.querySelector('#file-button-label'),
  status: document.querySelector('#analysis-status'),
  statusTitle: document.querySelector('#status-title'),
  statusFile: document.querySelector('#status-file'),
  error: document.querySelector('#error-panel'),
  results: document.querySelector('#results'),
  filename: document.querySelector('#result-filename'),
  versionAlert: document.querySelector('#version-alert'),
  parseAlert: document.querySelector('#parse-alert'),
  actualCount: document.querySelector('#actual-count'),
  declaredCount: document.querySelector('#declared-count'),
  declaredDifference: document.querySelector('#declared-difference'),
  declaredState: document.querySelector('#declared-state'),
  rangeState: document.querySelector('#count-range-state'),
  rangeNote: document.querySelector('#count-range-note'),
  gaugeRange: document.querySelector('#gauge-range'),
  gaugeMarker: document.querySelector('#gauge-marker'),
  findingSummary: document.querySelector('#finding-summary'),
  findingTotal: document.querySelector('#finding-total'),
  findingsList: document.querySelector('#findings-list'),
  jumpLocal: document.querySelector('#jump-local'),
  jumpLocalCount: document.querySelector('#jump-local-count'),
  resultJumps: document.querySelector('#result-jumps'),
  jumpAi: document.querySelector('#jump-ai'),
  jumpAiCount: document.querySelector('#jump-ai-count'),
  aiButton: document.querySelector('#ai-button'),
  aiButtonLabel: document.querySelector('#ai-button-label'),
  aiStatus: document.querySelector('#ai-status'),
  aiStatusText: document.querySelector('#ai-status-text'),
  aiElapsed: document.querySelector('#ai-elapsed'),
  aiWaitNote: document.querySelector('#ai-wait-note'),
  aiCancel: document.querySelector('#ai-cancel'),
  aiError: document.querySelector('#ai-error'),
  aiResults: document.querySelector('#ai-results'),
  aiPassNotice: document.querySelector('#ai-pass-notice'),
  aiFindingSummary: document.querySelector('#ai-finding-summary'),
  aiFindingTotal: document.querySelector('#ai-finding-total'),
  aiFindingsList: document.querySelector('#ai-findings-list'),
  aiNotAssessable: document.querySelector('#ai-not-assessable'),
  aiNotAssessableSummary: document.querySelector('#ai-not-assessable-summary'),
  aiNotAssessableList: document.querySelector('#ai-not-assessable-list'),
  aiMeta: document.querySelector('#ai-meta'),
  aiModal: document.querySelector('#ai-modal'),
  aiModalTitle: document.querySelector('#ai-modal-title'),
  aiModalClose: document.querySelector('#ai-modal-close'),
  aiModalCancel: document.querySelector('#ai-modal-cancel'),
  aiModalRun: document.querySelector('#ai-modal-run'),
  aiModalText: document.querySelector('#ai-modal-text'),
  aiModalTextNote: document.querySelector('#ai-modal-text-note'),
  aiModalSizes: document.querySelector('#ai-modal-sizes'),
  aiModalUnsafe: document.querySelector('#ai-modal-unsafe'),
  aiModalParse: document.querySelector('#ai-modal-parse'),
  aiModalAge: document.querySelector('#ai-modal-age'),
  aiModalAgeAck: document.querySelector('#ai-modal-age-ack'),
  aiModalAgeAckRow: document.querySelector('#ai-modal-age-ack-row'),
  aiModalAgeAckError: document.querySelector('#ai-modal-age-ack-error'),
  aiModalLifeSwitch: document.querySelector('#ai-modal-life-switch'),
  aiModalLifeState: document.querySelector('#ai-modal-life-state'),
  aiModalWhat: document.querySelector('#ai-modal-what'),
  aiModalLifeError: document.querySelector('#ai-modal-life-error'),
  aiModalAckRow: document.querySelector('#ai-modal-ack-row'),
  aiModalAck: document.querySelector('#ai-modal-ack'),
  aiModalAckError: document.querySelector('#ai-modal-ack-error'),
  exportButton: document.querySelector('#export-button'),
  exportNote: document.querySelector('#export-note'),
  exportDisclaimer: document.querySelector('#export-disclaimer'),
  exportNotice: document.querySelector('#export-notice'),
  exportDownload: document.querySelector('#export-download'),
  skipLive: document.querySelector('#skip-live'),
};

// 画面の状態と、状態を変える窓口は app-state.js

const severity = {
  must: { label: '必須', className: 'severity-must', rank: 0 },
  should: { label: '推奨', className: 'severity-should', rank: 1 },
};

// サーバーから届く文を表示する。文節での折り返し(CSS の auto-phrase)では「令和7年｜2月版」の間で
// 切れてしまうため、版名は途中で改行しないかたまり(.nobr)にする。手順②のエラーの枠に収まらない月日の文も、
// 読点の後ろで改行するよう、後ろ半分をかたまりにする
const UNBREAKABLE_PHRASE = /(令和\d+年\d+月版|読み取れない日付があります。)/;
function setPhraseText(element, message) {
  element.replaceChildren(...String(message).split(UNBREAKABLE_PHRASE).filter(Boolean).map((part) => {
    if (!UNBREAKABLE_PHRASE.test(part)) return document.createTextNode(part);
    const chunk = document.createElement('span');
    chunk.className = 'nobr';
    chunk.textContent = part;
    return chunk;
  }));
}

// まとまりの見出しの区切りの山形。文字の「›」は書体ごとに上下の位置が変わり、漢字の中心より下に出るので、線で描く
const SEPARATOR_ICON = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';
const ALERT_ICON = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 2.5 20h19z"/><path d="M12 10v4m0 3h.01"/></svg>';

// 印そのものを押す・合わせると説明が出る(index.html の help-tip と同じ仕組み)
let helpTipSerial = 0;
function makeHelpBadge(text, className, description) {
  const wrapper = document.createElement('span');
  wrapper.className = 'help-tip';
  const id = `help-tip-dynamic-${++helpTipSerial}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `help-tip-badge ${className.startsWith('badge') ? className : `badge ${className}`}`;
  button.textContent = text;
  button.setAttribute('aria-describedby', id);
  const tip = document.createElement('span');
  tip.id = id;
  tip.className = 'help-tip-text';
  tip.setAttribute('role', 'tooltip');
  tip.textContent = description;
  wrapper.append(button, tip);
  return wrapper;
}

function makeBadge(text, className) {
  const badge = document.createElement('span');
  badge.className = className.startsWith('badge') ? className : `badge ${className}`;
  badge.textContent = text;
  return badge;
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

// 結果の頭を、貼り付いたヘッダーのすぐ下(16px 空ける)に出す。ヘッダーの高さを引かないと頭が隠れる。
// 送り方は html の scroll-behavior に従い、動きを減らす設定では一度に移る(DESIGN.md 第6節)
function scrollBelowHeader(element) {
  const gap = 16;
  const headerHeight = stuckHeaderHeight();
  const top = element.getBoundingClientRect().top + window.scrollY - headerHeight - gap;
  window.scrollTo({ top: Math.max(0, top) });
}

// 説明の文を、改行と「。」で1文ずつに分ける。かっこ（）・「」の中の「。」では分けない
// (列の幅で文の途中から次の文が始まると読み分けにくいため、画面の説明は1文ずつ改行して出す)
function splitSentences(message) {
  const sentences = [];
  for (const line of String(message ?? '').split('\n')) {
    let depth = 0;
    let start = 0;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if ('（「('.includes(char)) depth += 1;
      else if ('）」)'.includes(char)) depth = Math.max(0, depth - 1);
      else if (char === '。' && !depth) {
        sentences.push(line.slice(start, i + 1));
        start = i + 1;
      }
    }
    sentences.push(line.slice(start));
  }
  return sentences.filter((sentence) => sentence.trim());
}

// 赤い帯の文が2文以上なら、1文目(何が起きたか)を太字にし、続き(次にすること)を1文ずつ次の行に出す(docs/DESIGN.md 第10節)
function setAlertText(element, message) {
  const lines = splitSentences(message);
  if (lines.length < 2) { setPhraseText(element, message); return; }
  const title = document.createElement('strong');
  setPhraseText(title, lines[0]);
  element.replaceChildren(title, ...lines.slice(1).map((text) => {
    const line = document.createElement('span');
    line.className = 'alert-line';
    setPhraseText(line, text);
    return line;
  }));
}

// 赤い帯に出すのは、アプリが決めた文(userMessage)だけにする。ブラウザーや想定外の例外の文
// (サーバーにつながらないときの英語の「Failed to fetch」など)は、何が起きたかも次にすることも伝わらないため出さない
function userError(message) {
  return Object.assign(new Error(message), { userMessage: message });
}

function userErrorMessage(error, fallback) {
  return error?.userMessage || fallback;
}

// サーバーが文を返さなかったとき(想定外の失敗)のファイルの解析の文。サーバーの既定の文(app/server.js)と同じにする
const ANALYZE_FAILED_MESSAGE = 'ファイルを読み込めませんでした。Wordで開けるか確認して、もう一度選択してください。';

// サーバーにつながらないときは、つながらないことと次にすること(nextStep)の2文にする
const CONNECTION_FAILED_TITLE = `${window.AppName.APP_NAME}と通信できませんでした。`;
async function fetchOrConnectionError(url, options, nextStep) {
  try {
    // eslint-disable-next-line no-restricted-syntax -- ここがつながらないときの文を作る包み
    return await fetch(url, options);
  } catch {
    throw userError(`${CONNECTION_FAILED_TITLE}${nextStep}`);
  }
}

// PC内の解析の処理中の帯(記載チェック・要件の確認)は、すぐには出さない。
// 解析はふつう0.1秒ほどで終わり、すぐ出すと帯が一瞬だけ光って下の手順が上下に跳ねるため。
// 待っても終わらないときだけ出し、出したら読めるだけの時間は残す(出た瞬間に消えないように)
const BUSY_SHOW_DELAY_MS = 300;
const BUSY_MIN_VISIBLE_MS = 500;
const busyBands = new Map();

// 帯を出す予約をする。同じ帯の前の予約は取り消す(前の処理の予約が、あとから帯を出さないように)。
// 返す settle() は、結果やエラーを出す前に呼ぶ。帯がまだ出ていなければ出さずに済ませ、
// 出ていれば最低限の時間まで待つ。帯は消さない(結果を出すのと同時に endBusy で消す)。
// 後から始めた処理に予約が替わっていたら何もしない(古い処理が新しい処理の予約を取り消さないように)
function beginBusy(element) {
  endBusy(element);
  const band = { shownAt: null, timer: null };
  band.timer = setTimeout(() => {
    band.timer = null;
    band.shownAt = Date.now();
    element.hidden = false;
  }, BUSY_SHOW_DELAY_MS);
  busyBands.set(element, band);
  return {
    async settle() {
      if (busyBands.get(element) !== band) return;
      if (band.timer !== null) {
        clearTimeout(band.timer);
        band.timer = null;
      }
      if (band.shownAt === null) return;
      const remaining = BUSY_MIN_VISIBLE_MS - (Date.now() - band.shownAt);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    },
  };
}

// 帯を消し、出す予約も取り消す
function endBusy(element) {
  const band = busyBands.get(element);
  if (band && band.timer !== null) clearTimeout(band.timer);
  busyBands.delete(element);
  element.hidden = true;
}

function showError(message) {
  endBusy(elements.status);
  setAlertText(elements.error, message);
  elements.error.hidden = false;
}

// 手順の状態は番号の丸の形で示す(白抜き=まだ使えない/塗り=今できる/チェック印=終わった)。
// 色だけに頼らないよう形を変え、読み上げ用には見出しの中の見えない文字で状態を伝える。
const STEP_STATE_LABELS = {
  1: { ready: '（現在の手順）', done: '（読み込み済み）' },
  2: { future: '（まだ添削できません）', ready: '（添削できます）', done: '（添削済み）' },
  3: { future: '（まだ保存できません）', ready: '（保存できます）', done: '（保存済み）' },
};
const CHECK_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

// 左の列で塗りのボタンは「次にすること」1つだけにする(docs/画面/構成と部品.md「ボタン」)。
// 読み込んだら①は副ボタン「別のファイルを選択」、AI添削が終わったら②は副ボタン「もう一度AI添削を実行」にする。
// 以前は読み込み後に2つ、AI添削後に3つの塗りが並び、次に押すものが目立たなかった
function updateStepButtons() {
  const loaded = Boolean(fileState.lastFile);
  // 読み込んだあとの①は済んだ手順なので、枠のない文字ボタンに下げて②の塗りのボタンを目立たせる
  elements.fileButton.classList.toggle('primary', !loaded);
  elements.fileButton.classList.toggle('full', !loaded);
  elements.fileButton.classList.toggle('text', loaded);
  elements.fileButtonLabel.textContent = loaded ? '別のファイルを選択' : 'ファイルを選択';
  // AI添削が全部失敗したときは②が済んでいないので、主ボタンのまま
  const reviewed = fileState.aiReviewedForFile && !aiRunInProgress();
  elements.aiButton.classList.toggle('primary', !reviewed);
  elements.aiButton.classList.toggle('secondary', reviewed);
  elements.aiButtonLabel.textContent = reviewed ? 'もう一度AI添削を実行' : 'AI添削を実行';
}

function setStepState(step, state) {
  const card = document.getElementById(`step${step}-card`);
  const number = document.getElementById(`step${step}-number`);
  const label = document.getElementById(`step${step}-state`);
  if (!card || !number || !label) return;
  card.dataset.state = state;
  // eslint-disable-next-line no-restricted-syntax -- 決まった SVG の印(定数)だけを入れる
  if (state === 'done') number.innerHTML = CHECK_ICON;
  else number.textContent = String(step);
  label.textContent = STEP_STATE_LABELS[step][state] || '';
}

function setStep1Done(done) {
  setStepState(1, done ? 'done' : 'ready');
  if (!done) {
    setStepState(2, 'future');
    setStepState(3, 'future');
  }
}

// 保存ボタンの下の説明。2文以上なら1文ずつ改行する(文の途中で折り返さないように。docs/画面/構成と部品.md「手順カード」)
// 説明が変わるのは状態が変わったときなので、書き込めなかったときの「ダウンロードで保存」も消し、取っておいた Word も捨てる(app-export.js)
// kind は保存が終わらなかったときの種類。'error' は灰色の結果の文と見分けられるよう赤と三角の印で出す。
// 'error' では、何が起きたかの1文目を赤の太字の要素に分ける(画面の1行目だけを赤くすると、1文目が折り返したとき途中で色が切れるため)。
// 'error' と 'cancel' では、押す前に読んだ保存の注意(#export-disclaimer)を出さない(失敗の文を埋もれさせないため)
function setExportNote(text, kind = '') {
  elements.exportDownload.hidden = true;
  pendingExportDownload = null;
  const lines = String(text).replace(/。\s*(?=\S)/g, '。\n');
  if (kind === 'error') {
    const [first, ...rest] = lines.split('\n');
    const title = document.createElement('strong');
    title.className = 'export-note-title';
    title.textContent = first;
    elements.exportNote.replaceChildren(title, ...(rest.length ? [`\n${rest.join('\n')}`] : []));
  } else {
    elements.exportNote.textContent = lines;
  }
  elements.exportNote.classList.toggle('is-error', kind === 'error');
  elements.exportDisclaimer.hidden = kind === 'error' || kind === 'cancel';
}

// 古い形式の Word ファイル(.doc)を選んだときの文。手順①と要件の確認で使う。
// .doc も Word では開けるので、「Wordファイルではない」とだけ言わず、.docx への直し方を書く
const OLD_DOC_MESSAGE = '古い形式のWordファイル（.doc）は読み込めません。Wordで開いて .docx の形式で保存し、そのファイルを選択してください。';
function isOldWordFile(file) {
  return /\.doc$/i.test(String(file?.name || ''));
}

// 読み込んだあと、保存できるようになるまで出す理由。AI添削の前・実行中・全部失敗したあとで同じ文にする。
// 読み込む前は出さない(手順②も使えず、最初の画面を1画面に収める高さの決まりを守るため)
const EXPORT_WAIT_NOTE = 'AI添削が終わると保存できます。';
