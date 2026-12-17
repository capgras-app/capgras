'use strict';
// ChatGPT のプラン(Sign in with ChatGPT)で添削するときの手順②(ログイン前・ログイン中・ログイン後)と、最初の案内・エラーの案内。
// AI 添削の方式は画面で決めず、サーバーに問い合わせる(/api/ai/provider)。ログインが要る方式(ChatGPT のプラン)のときだけ
// この手順を出し、ログインの要らない方式(Codex CLI)なら送信先の説明の文をその方式のものに替える。
// 決めた形は docs/画面/構成と部品.md の「手順カード」。
// index.html が並べた順に読む。画面のスクリプトは同じ大域の名前を共有する(読み込む順は index.html)

const SIWC_USAGE_URL = 'https://chatgpt.com/settings/usage';
const SIWC_POLL_MS = 1500;

// mode: 'checking'(サーバーに問い合わせ中)・'siwc'(ログインの要る方式)・'codex'(ログインの要らない方式とサーバーが答えた)・
// 'unknown'(問い合わせに失敗)。ログインの要らない方式の画面にするのは、サーバーがそう答えたときだけ(問い合わせに失敗しただけで
// ほかの方式へ送り、ログインと年齢の確かめを通らずに添削しないため)
// provider・providerName はサーバーが決めた方式の名前と、画面に出す名前(/api/ai/provider)
// 通信の仕組みがない所(画面のテストの作り物)では、今までどおり Codex CLI の画面にする
const siwcState = { mode: typeof fetch === 'function' ? 'checking' : 'codex', provider: null, providerName: null, enabled: false, signedIn: false, welcomeShown: false, loginInProgress: false, cancelled: false, pollTimer: null, pollFailures: 0, pollGeneration: 0, initPromise: null };
const SIWC_POLL_MAX_FAILURES = 5;
const siwcElements = {
  panel: document.querySelector('#siwc-panel'),
  state: document.querySelector('#siwc-state'),
  login: document.querySelector('#siwc-login'),
  loginNote: document.querySelector('#siwc-login-note'),
  privacyLink: document.querySelector('#siwc-privacy-link'),
  privacyNotice: document.querySelector('#single-privacy-notice'),
  cancel: document.querySelector('#siwc-cancel'),
  cancelNote: document.querySelector('#siwc-cancel-note'),
  runRow: document.querySelector('#ai-run-row'),
  providerName: document.querySelector('#ai-provider-name'),
  sendHelp: document.querySelector('#send-help'),
  privacySend: document.querySelector('#privacy-send-text'),
  welcome: document.querySelector('#siwc-welcome-modal'),
  welcomeLead: document.querySelector('#siwc-welcome-lead'),
  welcomeOk: document.querySelector('#siwc-welcome-ok'),
};

// 最初の案内の文。1文ずつ改行し、文の途中では改行しない。
// 学習の設定の注意は、目に入るよう琥珀の囲みに分けて index.html に書く
const SIWC_WELCOME_LINES = [
  'このアプリのAI添削は、ChatGPT のプランの利用枠を使います。',
];

// AI 添削を始めてよい方式か。問い合わせ中・失敗のときは止め、もう一度問い合わせる(app-ai.js の openAiPreview)
function siwcProviderReady() {
  if (siwcState.mode === 'codex') return true;
  if (siwcState.mode === 'siwc') {
    if (siwcState.signedIn && !siwcState.loginInProgress) return true;
    // ログインしていない(一部の回だけログインが切れた再実行など)。送らずにログインへ案内する
    showAiError(siwcErrorInfo('NOT_LOGGED_IN'));
    return false;
  }
  showAiError({ summary: 'AI添削の準備を確かめられませんでした。', action: 'もう一度お試しください。' });
  // 問い合わせ中なら重ねない。失敗が決まったときだけ、すぐ問い合わせ直す(次に押したときに使えるように)
  if (siwcState.mode === 'unknown') initSiwc();
  return false;
}

function siwcRequest(path, method = 'GET') {
  // eslint-disable-next-line no-restricted-syntax -- 失敗はどの呼び出しも決まった文で出し、例外の文は出さない
  return fetch(`/api/siwc/${path}`, { method });
}

// 「使用量を見る」のリンク。ログインしたのと同じ既定のブラウザーでサーバーに開かせる
// (リンクのままだと、アプリの窓のブラウザーで開き、もう一度ログインを求められる)。開けなければリンクの先をここで開き、
// 以後はふつうのリンクにする(応答を待つ間に押した操作の扱いが切れ、ここで開くのをブラウザーが止めても、次に押せば開くため)
function siwcUsageLink(className) {
  const link = Object.assign(document.createElement('a'), { className, href: SIWC_USAGE_URL, target: '_blank', rel: 'noopener noreferrer', textContent: '使用量を見る' });
  let direct = false;
  link.addEventListener('click', async (event) => {
    if (direct) return;
    event.preventDefault();
    try {
      const response = await siwcRequest('usage', 'POST');
      if (!response.ok) throw new Error('');
    } catch {
      direct = true;
      window.open(SIWC_USAGE_URL, '_blank', 'noopener,noreferrer');
    }
  });
  return link;
}

// 手順②の中身を、ログインの状態に合わせて出し分ける
function renderSiwc() {
  const { panel, state, login, loginNote, cancel, cancelNote, runRow, providerName } = siwcElements;
  panel.hidden = !siwcState.enabled;
  if (!siwcState.enabled) return;
  providerName.hidden = true;
  const signedIn = siwcState.signedIn && !siwcState.loginInProgress;
  runRow.hidden = !signedIn;
  login.hidden = signedIn || siwcState.loginInProgress;
  loginNote.hidden = login.hidden;
  cancel.hidden = !siwcState.loginInProgress;
  // ブラウザーのページを閉じた・開かなかったときの戻り道。ログインの待ちは長く、回転の印だけでは止めてよいか分からないため
  cancelNote.hidden = cancel.hidden;
  state.replaceChildren();
  // ログインする前は状態の行を出さない(ログインのボタンで分かるため)
  state.hidden = !signedIn && !siwcState.loginInProgress;
  if (signedIn) {
    // 「ChatGPT のプランを使用中」と、使用量・ログアウト(公式の画面の決まり: 使用中の表示と Manage usage)。
    // 印は付けない(番号の丸の「手順が終わった」チェック印と同じ形になり、意味を取り違えるため)
    const text = Object.assign(document.createElement('span'), { className: 'siwc-state-text', textContent: 'ChatGPT のプランを使用中' });
    const usage = siwcUsageLink('siwc-link');
    const logout = Object.assign(document.createElement('button'), { className: 'siwc-link is-quiet', type: 'button', textContent: 'ログアウト' });
    logout.addEventListener('click', siwcLogout);
    state.append(text, usage, logout);
  } else if (siwcState.loginInProgress) {
    const spinner = Object.assign(document.createElement('span'), { className: 'spinner' });
    spinner.setAttribute('aria-hidden', 'true');
    state.append(spinner, Object.assign(document.createElement('span'), { className: 'siwc-state-text', textContent: 'ブラウザーでログインと許可をしてください。' }));
  }
}

// 送信先の説明を、予備の Codex CLI の方式の文にする。HTML の文は既定の ChatGPT のプランのもの。
// (問い合わせに失敗しても既定の方式の送り先を出すため。以前は HTML が Codex CLI の文で、問い合わせのあとに替えていた)
function applyCodexTexts() {
  const { providerName, sendHelp, privacySend } = siwcElements;
  // 方式名「Codex（ChatGPT）」も、Codex CLI の方式と決まったときだけ出す(問い合わせの失敗で ChatGPT のプランの説明と並べない)
  providerName.hidden = false;
  sendHelp.textContent = 'マスキング済みの内容をCodexへ送信します。';
  privacySend.textContent = 'AI添削では、利用者が実行したときにのみ、マスキング済みの内容をOpenAIのCodexへ送信します。';
}

function applySiwcStatus(data) {
  siwcState.signedIn = Boolean(data?.signedIn);
  siwcState.loginInProgress = Boolean(data?.loginInProgress);
  // サーバーの答えにあるときだけ替える(画面の中で作った状態で、覚えたことを消さない)
  if (data && 'welcomeShown' in data) siwcState.welcomeShown = Boolean(data.welcomeShown);
  renderSiwc();
}

// サーバーに ChatGPT のプランの状態を問い合わせる。問い合わせ中なら、その問い合わせを共有する
function initSiwc() {
  if (typeof fetch !== 'function') { applyCodexTexts(); return Promise.resolve(); }
  if (siwcState.initPromise) return siwcState.initPromise;
  siwcState.mode = 'checking';
  siwcState.initPromise = loadSiwcStatus().finally(() => { siwcState.initPromise = null; });
  return siwcState.initPromise;
}

async function loadSiwcStatus() {
  try {
    // 方式はサーバーが決める。答えを読めなければ送らない(mode は unknown のまま)
    // eslint-disable-next-line no-restricted-syntax -- 読めなければ送らないだけで、例外の文は出さない
    const providerResponse = await fetch('/api/ai/provider');
    const info = await providerResponse.json().catch(() => ({}));
    // 方式の名前とログインが要るか(真偽値)がそろわない答えは読めないものとする(欠けた答えでログインを飛ばさないため)
    if (!providerResponse.ok || typeof info?.provider !== 'string' || typeof info?.login !== 'boolean') {
      siwcState.mode = 'unknown';
      return;
    }
    siwcState.provider = info.provider;
    siwcState.providerName = typeof info.name === 'string' ? info.name : null;
    if (info.login !== true) {
      siwcState.mode = 'codex'; // ログインの要らない方式の画面にする
      if (info.provider === 'codex') applyCodexTexts();
      return;
    }
    const response = await siwcRequest('status');
    const data = await response.json().catch(() => ({}));
    // 方式の答えと食い違う(ログインの要る方式なのに無効と返る)ときも、ほかの方式の画面にはせず送らない
    if (!response.ok || !data?.enabled) {
      siwcState.mode = 'unknown';
      return;
    }
    siwcState.mode = 'siwc';
    siwcState.enabled = true;
    applySiwcStatus(data);
    if (siwcState.loginInProgress) startSiwcPolling();
    // ログインし終えてから案内を閉じる前に再読み込みしたときも、まだなら案内を出す
    else if (siwcState.signedIn) openSiwcWelcomeOnce();
  } catch {
    siwcState.mode = 'unknown';
  }
}

async function siwcLogin() {
  if (siwcState.loginInProgress) return;
  elements.aiError.hidden = true;
  siwcState.cancelled = false;
  try {
    const response = await siwcRequest('login', 'POST');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '');
    applySiwcStatus({ ...data, loginInProgress: true });
    siwcElements.cancel.focus();
    startSiwcPolling();
  } catch {
    showAiError({ summary: 'ChatGPT にログインできませんでした。', action: 'もう一度ログインしてください。' });
  }
}

async function siwcCancelLogin() {
  siwcState.cancelled = true;
  try {
    const response = await siwcRequest('cancel', 'POST');
    if (!response.ok) throw new Error('');
  } catch {
    // サーバーに届かなければ、問い合わせをやめて画面だけログイン前に戻す
    stopSiwcPolling();
    applySiwcStatus({ signedIn: false, loginInProgress: false });
  }
}

async function siwcLogout() {
  try {
    const response = await siwcRequest('logout', 'POST');
    const data = await response.json();
    // 失敗の応答(トークンを消せなかったなど)を、ログアウトできたように見せない
    if (!response.ok) throw new Error('');
    applySiwcStatus(data);
    siwcElements.login.focus();
  } catch {
    showAiError({ summary: 'ログアウトできませんでした。', action: 'もう一度お試しください。' });
  }
}

function startSiwcPolling() {
  clearTimeout(siwcState.pollTimer);
  siwcState.pollTimer = setTimeout(pollSiwcLogin, SIWC_POLL_MS);
}

// 止めたら番号を進め、止める前に始まった問い合わせの応答では、画面も次の問い合わせも変えない
function stopSiwcPolling() {
  clearTimeout(siwcState.pollTimer);
  siwcState.pollTimer = null;
  siwcState.pollFailures = 0;
  siwcState.pollGeneration += 1;
}

async function pollSiwcLogin() {
  const generation = siwcState.pollGeneration;
  let data;
  try {
    const response = await siwcRequest('status');
    if (generation !== siwcState.pollGeneration) return;
    if (!response.ok) throw new Error('');
    data = await response.json();
    if (generation !== siwcState.pollGeneration) return;
    siwcState.pollFailures = 0;
  } catch {
    if (generation !== siwcState.pollGeneration) return;
    // 続けて失敗したら(アプリが終了したなど)問い合わせをやめ、ログイン前に戻して知らせる
    siwcState.pollFailures += 1;
    if (siwcState.pollFailures < SIWC_POLL_MAX_FAILURES) {
      startSiwcPolling();
      return;
    }
    stopSiwcPolling();
    applySiwcStatus({ signedIn: false, loginInProgress: false });
    showAiError({ summary: 'ログインの状態を確かめられませんでした。', action: `${window.AppName.APP_NAME}が動いているか確かめて、もう一度ログインしてください。` });
    return;
  }
  if (data.loginInProgress) {
    startSiwcPolling();
    return;
  }
  stopSiwcPolling();
  applySiwcStatus(data);
  if (data.signedIn) {
    openSiwcWelcomeOnce();
    if (!openDialog()) focusSiwcNext();
    return;
  }
  // 自分で「やめる」を押したときは、エラーにしない
  if (!siwcState.cancelled && data.lastLoginError && data.lastLoginError !== 'LOGIN_CANCELLED') {
    const loginErrors = {
      LOGIN_DECLINED: { summary: 'ChatGPT のプランの利用が許可されませんでした。', action: 'もう一度ログインして、許可してください。' },
      // OpenAI がコードの交換を断った(無料プランのアカウントで起きる)。1文ずつ改行する
      LOGIN_REJECTED: { summary: 'ChatGPT にログインできませんでした。', action: ['無料プランでは使えません。', '有料プランのアカウントでログインしてください。'] },
      // 理由が分からないと、アカウントやプランを疑わせるため
      LOGIN_TIMEOUT: { summary: '時間内にログインが終わりませんでした。', action: 'もう一度ログインしてください。' },
      // 受け取りの番号はほかに開いているこのアプリのログインが使っていることが多く、そのままやり直しても同じ失敗になるため
      LOGIN_PORT_BUSY: { summary: 'ChatGPT にログインできませんでした。', action: [`ほかに開いている ${window.AppName.APP_NAME} の画面を閉じてください。`, 'そのあと、もう一度ログインしてください。'] },
    };
    showAiError(loginErrors[data.lastLoginError] || { summary: 'ChatGPT にログインできませんでした。', action: 'もう一度ログインしてください。' });
  }
  siwcElements.login.focus();
}

// 初めてログインしたあとに一度だけ出す案内(公式の画面の決まり)。出したかはサーバーが PC ごとに覚える
// (ブラウザーごとに覚えると、別のブラウザー・ポートで開くとまた出たため)。覚えておけなければ、次のログインでまた出す
function openSiwcWelcomeOnce() {
  if (siwcState.welcomeShown || openDialog()) return;
  setModalLines(siwcElements.welcomeLead, SIWC_WELCOME_LINES);
  siwcElements.welcome.hidden = false;
  siwcElements.welcomeOk.focus();
}

function closeSiwcWelcome() {
  siwcState.welcomeShown = true;
  siwcRequest('welcome', 'POST').catch(() => { /* 覚えておけなくても閉じる */ });
  siwcElements.welcome.hidden = true;
  focusSiwcNext();
}

// ログインし終えたあとの操作位置。ファイルを読み込む前は「AI添削を実行」が押せないので、手順②の見出しへ(closeAiModal と同じ)
// 要件の確認を表示しているとき(手順②が見えない)は、選んでいるモードのボタンへ戻す
function focusSiwcNext() {
  const visible = (element) => Boolean(element && element.getClientRects().length);
  const candidates = [
    !elements.aiButton.disabled && !siwcElements.runRow.hidden ? elements.aiButton : null,
    document.getElementById('step2-title'),
    document.querySelector('.mode-button[aria-pressed="true"]'),
  ];
  candidates.find(visible)?.focus({ preventScroll: true });
}

// ChatGPT のプランのときのエラーの案内。1行目に何が起きたか、2行目に次にすること。
// usageLink は「使用量を見る」、login はログインのボタンを案内の中に置く。知らないコードはサーバーの文を1行目に出す
// 年齢を確かめられないときに、何を読めなかったかを言う文。サーバーが返す理由(lib/ai/age-gate.js の AgeReason)ごとに、
// 欄を番号と名前で指す(読み取れなかった項目の札とそろえる)。⑥は、記入のある行があれば、入院日の空欄・形の違い・添え書きを1つの文で言う。
// 知らない理由(古いサーバー)は、欄を言わない文にする。確認の窓(app-ai.js)と、確かめずに送ったときの案内で使う
const SIWC_AGE_ADMISSIONS = '⑥入退院年月日に、様式と違う書き方の行があります。';
const SIWC_AGE_REASONS = Object.freeze({
  patient_birth: '⑤生年月日が空欄か、読み取れません。',
  patient_other: '⑤生年月日の欄に、生年月日のほかの日付や年があります。',
  body_age: '本文冒頭の年齢が、⑤生年月日から数えた年齢と違います。',
  // 年齢の段落に数があるのに読めない(「⓬歳」など)
  body_age_unread: '本文冒頭の年齢が空欄か、読み取れません。',
  date_before_birth: '表紙に、⑤生年月日より前の日付があります。',
  admissions_blank: '⑥入退院年月日が空欄か、読み取れません。',
  admissions_start: SIWC_AGE_ADMISSIONS,
  admissions_format: SIWC_AGE_ADMISSIONS,
  care_format: '⑦-1担当期間の始まりが空欄か、読み取れません。',
  outpatient_format: '⑧-1通院の担当期間の始まりが空欄か、読み取れません。',
  // 表紙の欄の外に数や日付の記入がある(医師が表紙の表に足した行の入院の日付は、⑥として読めない)
  cover_outside_fields: '表紙に、様式の欄の外の日付や数字があります。',
  // 申請日・⑦-2・⑧-2 の月日を空けた・伏せた書きかけの日付(「2027年　月　日」)。欄の外ではないので、上の文と分ける
  cover_date_partial: '表紙に、月日が空欄か読み取れない日付があります。',
});
function siwcAgeReason(reason) {
  return Object.hasOwn(SIWC_AGE_REASONS, reason) ? SIWC_AGE_REASONS[reason] : '表紙の⑤生年月日と⑥〜⑧-1の日付を読み取れません。';
}

function siwcErrorInfo(code, serverMessage = '', reason = null) {
  const retry = 'もう一度お試しください。';
  const map = {
    USAGE_LIMIT: { summary: 'このアプリが今使える上限に達しました。', action: '時間をおいてから、もう一度お試しください。', usageLink: true },
    NOT_LOGGED_IN: { summary: 'ChatGPT のログインが切れました。', action: 'もう一度ログインしてから、お試しください。', login: true },
    SIWC_AGE_UNDER13: { summary: '13歳未満の症例は、AI添削できません。', action: 'ChatGPT のプランを使う方式の利用規約に当たりうるためです。' },
    // 送る内容の確認で13歳以上だったと確かめれば送れる。ふつうは確認の窓で確かめるので、ここに出るのは窓を通らずに送ったときだけ
    SIWC_AGE_UNKNOWN: { summary: '表紙から患者の年齢を確かめられません。', action: [siwcAgeReason(reason), 'もう一度「AI添削を実行」を押し、確認欄にチェックしてから「この内容でAI添削を実行」を押してください。'] },
    NETWORK: { summary: 'OpenAI に接続できませんでした。', action: `通信状態を確かめて、${retry}` },
    TIMEOUT: { summary: 'AIの応答が15分以内に返りませんでした。', action: `時間をおいて、${retry}` },
    PARSE_FAILED: { summary: 'AIの出力を読み取れませんでした。', action: retry },
    FETCH_FAILED: { summary: 'アプリと通信できませんでした。', action: 'コンソール画面が開いたままか確かめてください。' },
  };
  // サーバーの文(SERVICE_UNAVAILABLE の「しばらくしてから…」など)は、次にすることまで含むので2行目を足さない
  return map[code] || { summary: serverMessage || 'AI添削ができませんでした。', action: '' };
}

// ログインが切れたと分かったら、手順②をログイン前の形に戻す
function siwcSignedOut() {
  siwcState.signedIn = false;
  renderSiwc();
}

// ログインの前に、手順のカードの下の取り扱いの注意を開いて見せる(SIWC の利用規約 2.3: データを扱う前にプライバシー通知を示す)
function openSiwcPrivacyNotice(event) {
  const notice = siwcElements.privacyNotice;
  if (!notice) return;
  event.preventDefault();
  // 閉じていたら開くだけにし、見える所への送りは開いたときの処理(app.js)に任せる(列が留まっている間はページを送らないため)
  if (notice.open) notice.scrollIntoView({ block: 'nearest' });
  else notice.open = true;
  notice.querySelector('summary')?.focus({ preventScroll: true });
}

siwcElements.login?.addEventListener('click', siwcLogin);
siwcElements.privacyLink?.addEventListener('click', openSiwcPrivacyNotice);
siwcElements.cancel?.addEventListener('click', siwcCancelLogin);
siwcElements.welcomeOk?.addEventListener('click', closeSiwcWelcome);
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && siwcElements.welcome && !siwcElements.welcome.hidden) closeSiwcWelcome(); });
initSiwc();
