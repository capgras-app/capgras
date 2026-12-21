'use strict';

// auth.js のfetchラッパーでトークンをヘッダーに付ける。URLには載せない。
// 各画面につき接続は1本。終了の判定にはタブを閉じた合図を使わない。
(() => {
  function showEndedNotice() {
    if (document.getElementById('app-ended-notice')) return;
    // 終了は多くが利用者の操作による正常な終わりなので、赤い警告にしない。
    // 結果を読み返せるよう画面は覆わず、どこまでスクロールしても見えるようヘッダーの中(貼り付く)に置く。
    const notice = document.createElement('div');
    notice.id = 'app-ended-notice';
    notice.className = 'app-ended';
    notice.setAttribute('role', 'alert');
    // 開き直す入口は auth.js と同じ言い方にする(lib/shared/app-name.js の relaunchFrom)
    const mac = /Macintosh/.test(window.navigator?.userAgent || '');
    const from = window.AppName.relaunchFrom({ appName: window.AppName.APP_NAME, mac, channel: window.AppName.CHANNEL });
    const lines = [
      ['strong', `${window.AppName.APP_NAME}は終了しています`],
      ['span', '表示中の結果は確認できますが、保存とAI添削はできません。'],
      ['span', `続けるには、${from}もう一度開いてください。`],
    ];
    for (const [tag, text] of lines) {
      const line = document.createElement(tag);
      line.textContent = text;
      notice.append(line);
    }
    (document.querySelector('.site-header') || document.querySelector('main')).append(notice);
  }

  async function connect() {
    let reader;
    try {
      // eslint-disable-next-line no-restricted-syntax -- つながらないときはヘッダーの灰色の知らせで伝え、例外の文は出さない
      const response = await window.fetch('/api/presence', { cache: 'no-store', priority: 'low' });
      if (!response.ok) {
        await response.body?.cancel();
        // 401の案内はauth.jsに任せる。
        if (response.status !== 401) showEndedNotice();
        return;
      }
      reader = response.body.getReader();
      document.getElementById('app-ended-notice')?.remove();
      const decoder = new TextDecoder();
      let pending = '';
      let renew = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let end;
        while ((end = pending.indexOf('\n')) !== -1) {
          if (pending.slice(0, end) === 'renew') renew = true;
          pending = pending.slice(end + 1);
        }
        // プロトコルは短い行だけ。本文を無制限にためない。
        if (pending.length > 64) throw new Error('PRESENCE_PROTOCOL_INVALID');
      }
      // サーバーが接続枠を譲るための正常更新では、終了の案内を出さない。
      if (!renew) showEndedNotice();
    } catch {
      showEndedNotice();
    } finally {
      reader?.releaseLock();
      window.setTimeout(connect, 1000);
    }
  }

  void connect();
})();
