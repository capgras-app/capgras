'use strict';

// 版ごとのロゴ(画面のヘッダーの印と名前、ショートカット・タスクバー・タブのアイコンのファイル)。
// 医局版は脳の形、標準の版は丸2つを横に重ねた形。形と色は docs/画面/構成と部品.md「ロゴ」。
// 版を選ぶ所(画面を配るサーバー・インストール・窓の絵・配布物を作る道具)は、ここだけを読む
const { EDITION } = require('./app-name');

// 絵を変えたらファイルの名前も変える。Windows はアイコンを場所ごとに覚えるため、同じ名前のまま中身を替えても、
// 作ってあるショートカットは古い絵のままになる(Edge も専用の窓の絵をファビコンの URL ごとに覚える)。替えるたびに後ろの番号を上げる。道は開発フォルダー(配布物の program フォルダー)からの相対で、区切りは /
const ICON_FILES = Object.freeze({
  standard: Object.freeze({ tile: 'assets/capgras-tile-2.ico', icns: 'assets/capgras-2.icns', favicon: 'app/public/favicon-capgras-2.ico' }),
  ikyoku: Object.freeze({ tile: 'assets/ikyoku-tile.ico', icns: 'assets/ikyoku.icns', favicon: 'app/public/favicon-ikyoku.ico' }),
});

/** @param {string} [edition] */
function iconFilesFor(edition = EDITION) {
  return edition === 'ikyoku' ? ICON_FILES.ikyoku : ICON_FILES.standard;
}

// ほかの版のアイコンのファイル。配布物には、その版のアイコンだけを入れる
/** @param {string} edition */
/** @returns {Set<string>} */
function otherEditionIconFiles(edition) {
  /** @type {Set<string>} */
  const own = new Set(Object.values(iconFilesFor(edition)));
  return new Set(Object.values(ICON_FILES).flatMap((files) => Object.values(files)).filter((file) => !own.has(file)));
}

// 画面の HTML のヘッダーの、ロゴを入れる印。サーバーが配るときに版のロゴに置き換える
const BRAND_PLACEHOLDER = '__APP_BRAND__';

// 画面の HTML のファビコンの URL を入れる印。版のファイルの名前をそのまま URL にする
// (ブラウザーはファビコンを URL ごとに覚え、Edge の専用の窓は題名の帯とタスクバーにその絵を使うので、
// 絵を変えたときに名前ごと変わる URL にしないと、前の絵が残る)
const FAVICON_PLACEHOLDER = '__APP_FAVICON__';

function faviconHref(edition = EDITION) {
  return `/${iconFilesFor(edition).favicon.split('/').pop()}`;
}

// 医局版の印(脳の形。外周の一部と溝に S を紛れ込ませている)
const IKYOKU_MARK = '<svg class="brand-mark" viewBox="2 2.2 20 20" aria-hidden="true" focusable="false"><rect class="brand-mark-tile" x="2" y="2.2" width="20" height="20" rx="5"/><path class="brand-mark-line" d="M17.14 6.45A8 6.2 0 0 1 19.88 12.28M6.86 15.95A8 6.2 0 0 1 4.12 10.12M12.9 17.9l.3 1.8"/><path class="brand-mark-line" d="M17.14 6.45A8 6.2 0 0 0 4.12 10.12C4 12.4 19.9 10.2 19.88 12.28A8 6.2 0 0 1 6.86 15.95"/></svg>';

// 標準の版の印。板つき(ライト)と板なし(ダーク)の両方を置き、画面の色で片方だけを見せる(styles.css)。
// 板なしは板の分だけ丸を大きく・線を太くし、板つきと同じ大きさに見せる
const MARK_ON_PLATE = '<g class="logo-on-plate"><rect class="logo-plate" width="24" height="24" rx="6"/><circle class="logo-fill" cx="9" cy="12" r="4.3"/><circle class="logo-ring" cx="15" cy="12" r="4.3" stroke-width="2"/></g>';
const MARK_BARE = '<g class="logo-bare"><circle class="logo-fill" cx="8.2" cy="12" r="5.6"/><circle class="logo-ring" cx="15.8" cy="12" r="5.6" stroke-width="2.2"/></g>';
const STANDARD_MARK = `<svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${MARK_ON_PLATE}${MARK_BARE}</svg>`;

// 標準の版の名前。Red Hat Display(OFL)の 600 の字形を線にしたもの(書体のファイルを配らずに済ませるため)。
// 字詰めは全体 -0.01em、C と a はさらに -0.03em、r と a はさらに -0.01em(書体の r と a の詰め -0.02em はそのまま)。
// 枠の高さは書体の上下の幅(1.323em)で、文字の名前と同じ所に並ぶ。作り方は docs/画面/構成と部品.md「ロゴ」
const WORDMARK_VIEWBOX = '0 -1018 3713 1323';
const WORDMARK_PATH = 'M408 11Q330 11 264 -17Q197 -44 147 -94Q96 -143 68 -208Q41 -274 41 -350Q41 -426 68 -492Q96 -557 147 -607Q197 -656 264 -684Q331 -711 408 -711Q464 -711 516 -696Q568 -682 613 -655Q657 -628 691 -589L620 -517Q580 -564 525 -589Q469 -614 408 -614Q352 -614 305 -594Q258 -574 223 -538Q188 -502 168 -454Q148 -407 148 -350Q148 -294 168 -246Q188 -198 223 -162Q259 -127 307 -107Q355 -87 411 -87Q472 -87 526 -111Q580 -136 619 -180L688 -110Q654 -73 609 -45Q565 -18 513 -4Q462 11 408 11ZM900 9Q845 9 803 -11Q761 -30 737 -65Q713 -100 713 -146Q713 -218 768 -260Q823 -301 919 -301Q994 -301 1058 -272V-326Q1058 -380 1026 -408Q995 -435 934 -435Q899 -435 861 -424Q823 -414 776 -391L739 -467Q797 -494 847 -507Q897 -519 948 -519Q1047 -519 1102 -472Q1156 -425 1156 -338V0H1058V-44Q1024 -17 985 -4Q946 9 900 9ZM809 -148Q809 -111 841 -89Q872 -66 923 -66Q963 -66 997 -77Q1030 -89 1058 -114V-200Q1029 -217 997 -224Q966 -232 927 -232Q873 -232 841 -209Q809 -186 809 -148ZM1262 204V-509H1361V-460Q1426 -517 1517 -517Q1590 -517 1648 -482Q1706 -447 1740 -388Q1775 -329 1775 -255Q1775 -181 1740 -122Q1706 -62 1647 -27Q1589 8 1515 8Q1473 8 1434 -5Q1395 -19 1363 -43V204ZM1504 -79Q1553 -79 1592 -102Q1630 -125 1653 -165Q1676 -204 1676 -254Q1676 -304 1653 -344Q1630 -384 1592 -407Q1553 -430 1504 -430Q1461 -430 1424 -414Q1387 -398 1363 -369V-140Q1387 -111 1425 -95Q1462 -79 1504 -79ZM2111 214Q2055 214 2002 201Q1949 188 1906 164L1945 85Q1989 108 2028 119Q2068 130 2108 130Q2175 130 2209 99Q2244 68 2244 8V-50Q2177 3 2092 3Q2021 3 1962 -31Q1904 -66 1870 -125Q1836 -185 1836 -258Q1836 -330 1870 -390Q1905 -449 1963 -483Q2022 -518 2095 -518Q2136 -518 2174 -505Q2213 -491 2245 -466V-509H2344V8Q2344 107 2284 161Q2224 214 2111 214ZM2104 -83Q2148 -83 2184 -99Q2220 -114 2244 -143V-371Q2220 -399 2183 -415Q2147 -430 2104 -430Q2056 -430 2018 -408Q1979 -385 1957 -346Q1935 -306 1935 -258Q1935 -208 1957 -169Q1980 -129 2018 -106Q2057 -83 2104 -83ZM2452 0V-509H2553V-444Q2576 -481 2612 -501Q2647 -521 2692 -521Q2723 -520 2743 -512V-422Q2730 -428 2714 -430Q2699 -433 2684 -433Q2640 -433 2606 -409Q2573 -385 2553 -341V0ZM2945 9Q2890 9 2848 -11Q2806 -30 2782 -65Q2758 -100 2758 -146Q2758 -218 2813 -260Q2868 -301 2964 -301Q3039 -301 3103 -272V-326Q3103 -380 3071 -408Q3040 -435 2979 -435Q2944 -435 2906 -424Q2868 -414 2821 -391L2784 -467Q2842 -494 2892 -507Q2942 -519 2993 -519Q3092 -519 3147 -472Q3201 -425 3201 -338V0H3103V-44Q3069 -17 3030 -4Q2991 9 2945 9ZM2854 -148Q2854 -111 2886 -89Q2917 -66 2968 -66Q3008 -66 3042 -77Q3075 -89 3103 -114V-200Q3074 -217 3042 -224Q3011 -232 2972 -232Q2918 -232 2886 -209Q2854 -186 2854 -148ZM3482 10Q3416 10 3359 -10Q3301 -29 3259 -65L3314 -132Q3353 -100 3395 -84Q3437 -68 3479 -68Q3533 -68 3567 -89Q3601 -110 3601 -143Q3601 -171 3581 -187Q3561 -202 3519 -208L3427 -222Q3351 -233 3313 -269Q3275 -305 3275 -365Q3275 -411 3300 -445Q3325 -480 3370 -499Q3415 -519 3475 -519Q3531 -519 3581 -503Q3632 -487 3679 -453L3629 -387Q3586 -415 3547 -428Q3508 -441 3467 -441Q3422 -441 3393 -422Q3365 -402 3365 -371Q3365 -343 3385 -328Q3405 -313 3449 -306L3541 -293Q3617 -283 3656 -247Q3695 -211 3695 -151Q3695 -105 3667 -69Q3639 -32 3591 -11Q3543 10 3482 10Z';
const STANDARD_WORDMARK = `<svg class="brand-wordmark" viewBox="${WORDMARK_VIEWBOX}" aria-hidden="true" focusable="false"><path d="${WORDMARK_PATH}"/></svg>`;

// ヘッダーのロゴ(印と名前)。名前を読み上げるのは、ロゴを囲むリンクの aria-label
/** @param {string} edition @param {string} appName */
function brandMarkup(edition, appName) {
  return edition === 'ikyoku' ? `${IKYOKU_MARK}<strong>${appName}</strong>` : `${STANDARD_MARK}${STANDARD_WORDMARK}`;
}

module.exports = { BRAND_PLACEHOLDER, FAVICON_PLACEHOLDER, ICON_FILES, WORDMARK_PATH, WORDMARK_VIEWBOX, brandMarkup, faviconHref, iconFilesFor, otherEditionIconFiles };
