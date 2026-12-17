'use strict';

// Run before styles load so the theme is applied before first paint.
// 利用者が選んでいないうちはダークにする。OS のライト・ダークには合わせない
(() => {
  const key = 'shitei-color-theme';
  const fallback = 'dark';
  const root = document.documentElement;
  const isTheme = (value) => value === 'dark' || value === 'light';
  // 保存できない環境でも、そのページ内で選んだテーマは保つ
  let chosen = null;
  try {
    const saved = localStorage.getItem(key);
    if (isTheme(saved)) chosen = saved;
  } catch { /* Storage may be disabled. */ }
  const current = () => chosen || fallback;
  function apply(theme) {
    root.dataset.theme = theme;
    // ツールチップは付けない(太陽・月で通じ、押してもすぐ戻せるため)。読み上げには aria-pressed で状態を伝える
    const button = document.getElementById('color-theme');
    if (button) button.setAttribute('aria-pressed', String(theme === 'dark'));
  }
  apply(current());
  document.addEventListener('DOMContentLoaded', () => {
    const button = document.getElementById('color-theme');
    if (!button) return;
    apply(current());
    button.addEventListener('click', () => {
      chosen = current() === 'dark' ? 'light' : 'dark';
      apply(chosen);
      // eslint-disable-next-line no-restricted-syntax -- 表示の色の設定(記号)だけを書く
      try { localStorage.setItem(key, chosen); } catch { /* Keep this page usable. */ }
    });
  }, { once: true });
  window.addEventListener('storage', (event) => {
    if (event.key !== key && event.key !== null) return;
    try { if (event.storageArea !== localStorage) return; } catch { return; }
    chosen = isTheme(event.newValue) ? event.newValue : null;
    apply(current());
  });
})();
