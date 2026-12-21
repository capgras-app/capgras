'use strict';

// API の利用者認証(起動ごとのトークン)。
//
// サーバーは 127.0.0.1 だけで待ち受けるが、ループバック通信は Windows のログオンセッション間で
// 分離されないため、同じPCの別ユーザーや別プロセスからも API を呼べてしまう(追加ルールの書き換え、
// AI 利用枠の消費)。そこで起動.cmd が起動のたびに乱数トークンを作り、ブラウザには URL の
// フラグメント(#token=…、サーバーへは送られない)で渡す。ここでそれを sessionStorage に移して
// アドレスバーから消し、以後の /api/ 呼び出しすべてに X-Shitei-Token ヘッダーとして付ける。
// 同じタブ内の画面遷移(添削画面 ⇔ 評価基準)では sessionStorage が引き継がれる。

(() => {
  const STORAGE_KEY = 'shitei-api-token';
  const HEADER = 'X-Shitei-Token';

  function readStored() {
    try { return sessionStorage.getItem(STORAGE_KEY) || ''; } catch { return ''; }
  }

  function store(token) {
    // eslint-disable-next-line no-restricted-syntax -- 起動の合言葉をこのタブの間だけ持つ(タブを閉じれば消える)
    try { sessionStorage.setItem(STORAGE_KEY, token); } catch { /* 保存できなくてもこの画面では使える */ }
  }

  let token = readStored();
  const match = /(?:^#|&)token=([A-Za-z0-9_-]{32,128})(?:&|$)/.exec(window.location.hash);
  if (match) {
    token = match[1];
    store(token);
    // ブックマーク・画面共有・履歴にトークンを残さない
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/')) return originalFetch(input, init);
    const headers = new Headers(init.headers || (typeof input === 'string' ? undefined : input.headers));
    if (token) headers.set(HEADER, token);
    return originalFetch(input, { ...init, headers }).then((response) => {
      if (response.status === 401) showTokenNotice();
      return response;
    });
  };

  function showTokenNotice() {
    if (document.getElementById('token-notice')) return;
    const notice = document.createElement('div');
    notice.id = 'token-notice';
    // 開き直しが要る知らせなので、アプリの終了の案内(presence.js)と同じ形にする(ヘッダーの中の灰色の帯)
    notice.className = 'app-ended';
    notice.setAttribute('role', 'alert');
    // 開き直す入口は、Mac は Spotlight、Store 版はスタートメニューだけ(lib/shared/app-name.js の relaunchFrom)
    const mac = /Macintosh/.test(window.navigator?.userAgent || '');
    const from = window.AppName.relaunchFrom({ appName: window.AppName.APP_NAME, mac, channel: window.AppName.CHANNEL });
    const lines = [
      ['strong', 'この画面は使用できません'],
      ['span', '以前の画面や、ブックマークから開いた画面では操作できません。'],
      ['span', `${from}もう一度開いてください。`],
    ];
    for (const [tag, text] of lines) {
      const line = document.createElement(tag);
      line.textContent = text;
      notice.append(line);
    }
    (document.querySelector('.site-header') || document.body).append(notice);
  }

})();
