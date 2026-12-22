'use strict';

// 「閉じる」イベントには頼らず、最後の接続が失われてからの猶予だけで判断する。
// onConnected は、画面が初めてつながったときに1度だけ呼ぶ。
function createPresence({ onEmpty, onConnected = () => {}, delayMs = 5000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let count = 0;
  /** @type {any} */
  let timer = null;
  let disposed = false;
  let connectedOnce = false;
  function cancel() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function acquire(isPresence) {
    if (disposed) return () => {};
    const first = isPresence && !connectedOnce;
    if (isPresence) connectedOnce = true;
    count += 1;
    cancel();
    if (first) onConnected();
    let disconnected = false;
    return () => {
      if (disconnected || disposed) return;
      disconnected = true;
      count -= 1;
      if (count === 0 && connectedOnce) timer = setTimer(() => {
        timer = null;
        if (count === 0 && !disposed) {
          disposed = true;
          onEmpty();
        }
      }, delayMs);
    };
  }
  return {
    connect: () => acquire(true),
    // 通常APIが接続枠を使っている間も再接続待ちの画面を誤終了させない。
    // これだけでは「画面が一度接続した」とは判定しない。
    hold: () => acquire(false),
    dispose() { disposed = true; cancel(); },
  };
}

module.exports = { createPresence };
