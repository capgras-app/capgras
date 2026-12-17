'use strict';

// ツールチップ(.help-tip)の共通の動き。個別レポートと評価基準の両方の画面で読み込む。
// 表示そのものは CSS(:hover / :focus-within)。ここでは Esc で閉じることと、位置の補正だけを受け持つ
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const active = document.activeElement;
  if (active?.closest?.('.help-tip')) active.blur();
  document.querySelectorAll('.help-tip:hover').forEach((tip) => tip.classList.add('is-dismissed'));
});
document.addEventListener('mouseout', (event) => {
  const tip = event.target.closest?.('.help-tip.is-dismissed');
  if (tip && !tip.contains(event.relatedTarget)) tip.classList.remove('is-dismissed');
});

// 説明が画面の端からはみ出さないよう、出すときに横位置を補正する。
// 上に出すと画面の上端や貼り付いたヘッダーに隠れるときは、印の下に出す。
// ただし .tip-over-header の印(ヘッダーのすぐ下の「PC内で完結」)は、下に出すとボタンに重なるので、
// ヘッダーに重ねてでも上に出す(画面の上端からはみ出すときだけ下に出す)
function placeHelpTip(target) {
  const wrapper = target?.closest?.('.help-tip');
  const tip = wrapper?.querySelector('.help-tip-text');
  if (!tip) return;
  tip.style.setProperty('--tip-shift', '0px');
  wrapper.classList.remove('tip-below');
  const margin = 8;
  const header = document.querySelector('.site-header');
  const scrollArea = wrapper.closest('.rubric-body')?.getBoundingClientRect();
  const overHeader = wrapper.classList.contains('tip-over-header');
  const headerBottom = header && !overHeader ? header.getBoundingClientRect().bottom : 0;
  const topLimit = Math.max(headerBottom, scrollArea?.top || 0, 0) + margin;
  if (tip.getBoundingClientRect().top < topLimit) wrapper.classList.add('tip-below');
  const rect = tip.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  const leftLimit = Math.max(margin, (scrollArea?.left || 0) + margin);
  const rightLimit = Math.min(width - margin, (scrollArea?.right || width) - margin);
  let shift = 0;
  if (rect.left < leftLimit) shift = leftLimit - rect.left;
  else if (rect.right > rightLimit) shift = rightLimit - rect.right;
  tip.style.setProperty('--tip-shift', `${Math.round(shift)}px`);
}
document.addEventListener('focusin', (event) => placeHelpTip(event.target));
document.addEventListener('mouseover', (event) => placeHelpTip(event.target));
