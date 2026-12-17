'use strict';

// 指摘のページの欄(page・pages)を作る。記載チェックの指摘と AI の指摘で同じ形にする

// page は1つのページか、引用ごとのページの並び。並びは重ねずに小さい順にし、2つ以上のページにわたるときは pages に持つ
// (画面に「p.3、p.12付近」と出す。最初のページだけでは、離れた所にある引用を探せないため)。page はいちばん前のページ
function pageFields(page) {
  const pages = [...new Set((Array.isArray(page) ? page : [page]).filter(Number.isInteger))].sort((a, b) => a - b);
  if (!pages.length) return {};
  return pages.length > 1 ? { page: pages[0], pages } : { page: pages[0] };
}

module.exports = { pageFields };
