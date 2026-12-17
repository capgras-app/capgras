'use strict';

const { readDocx } = require('./docx');
const { coverFieldOfMarker, coverHeading, definitionOrCurrent, coverMarkerFromText, duplicatedHeadings, headingIdentifiesField } = require('./covermarkers');


// alternateBlankPaths: 同じ版の様式の前の掲載(厚労省が同じ番号のまま文言を直して掲載し直した)。
// レポートはどちらかの掲載から書かれているので、記入は「今の掲載と比べて記入」か「前の掲載と比べて記入」の
// どちらかに当たる文字とし、そのうえで2つの掲載の違いに当たる様式の行(行全体が同じもの)を外す。
// 書いた掲載と比べた差分には医師の記入が必ず残るので、もう一方の掲載の様式の字に医師の名前の字(「市村」の「市」「村」)が
// 当てられて記入から消えることがない(消えると、実名らしい候補の確かめ lib/mask/mask.js をすり抜ける)。
// 行の途中の一致は外さない(医師の文の一部「…・理由は本人の拒否。」の「・理由」を消さないため)。
// 似た文を同じとみなすあいまいな照合はしない(医師の答えを様式の問いと取り違えるため)
async function diffAgainstBlank(document, blankPath, alternateBlankPaths = [], definition = null) {
  const blank = await readBlank(blankPath);
  const diff = buildDiff(document, blank, definition);
  const alternates = [];
  for (const alternate of alternateBlankPaths) {
    const { document: alternateBlank, lines } = await alternateTemplateLines(blankPath, blank, alternate, definition);
    alternates.push(alternateBlank);
    combineWithAlternate(diff, document, buildDiff(document, alternateBlank, definition), lines);
  }
  return { ...diff, alternateBlanks: alternates };
}

const readBlank = async (source) => (typeof source === 'object' && source.tables ? source : readDocx(source));

// 2つの掲載の違いに当たる様式の文の行(どちら向きの差分も。前後の空白を除いて3字以上)。空の様式どうしの差分なので、
// どちらもパスで渡されたときは、パスの組ごとに1回だけ作って使い回す
const ALTERNATE_LINE_MIN = 3;
const alternateCache = new Map();
async function alternateTemplateLines(blankPath, blank, alternatePath, definition = null) {
  const key = typeof blankPath === 'string' && typeof alternatePath === 'string' ? `${blankPath}\n${alternatePath}` : null;
  if (key && alternateCache.has(key)) return alternateCache.get(key);
  const document = await readBlank(alternatePath);
  const lines = [...new Set([...buildDiff(document, blank, definition).physicianRanges, ...buildDiff(blank, document, definition).physicianRanges]
    .flatMap((range) => range.text.split('\n'))
    .map((line) => line.trim())
    .filter((line) => line.length >= ALTERNATE_LINE_MIN))];
  const value = { document, lines };
  if (key) alternateCache.set(key, value);
  return value;
}

// diff の記入を、alternateDiff の記入と合わせ(どちらかで記入の文字)、行全体が様式の行(lines)と同じ行を外して作り直す
function combineWithAlternate(diff, document, alternateDiff, lines) {
  const templateLines = new Set(lines);
  /** @type {Map<string, {text: string, meta: object}>} */
  const units = new Map();
  for (const table of document.tables || []) {
    for (const row of table.rows) {
      for (const cell of row.cells) units.set(cell.id, { text: String(cell.text || ''), meta: { internal_id: cell.id, type: 'cell', table_index: table.index, row_index: row.index, cell_index: cell.cellIndex } });
    }
  }
  for (const paragraph of document.paragraphs || []) {
    if (!paragraph.parentCellId) units.set(paragraph.id, { text: String(paragraph.text || ''), meta: { internal_id: paragraph.id, type: 'paragraph' } });
  }
  const alternateRanges = new Map(alternateDiff.entries.map((entry) => [entry.internal_id, entry.inserted_ranges]));
  const physicianRanges = [];
  for (const entry of diff.entries) {
    const unit = units.get(entry.internal_id);
    if (!unit) continue;
    const { text } = unit;
    const marks = new Uint8Array(text.length);
    for (const range of [...entry.inserted_ranges, ...(alternateRanges.get(entry.internal_id) || [])]) marks.fill(1, range.start, range.end);
    let lineStart = 0;
    for (const line of text.split('\n')) {
      const trimmedLine = line.trim();
      if (trimmedLine && templateLines.has(trimmedLine)) {
        const at = lineStart + line.indexOf(trimmedLine);
        marks.fill(0, at, at + trimmedLine.length);
      }
      lineStart += line.length + 1;
    }
    const ranges = [];
    /** @type {number|null} */
    let start = null;
    for (let index = 0; index <= text.length; index += 1) {
      const inside = index < text.length && marks[index] === 1;
      if (inside && start === null) start = index;
      if (!inside && start !== null) { ranges.push({ start, end: index, text: text.slice(start, index) }); start = null; }
    }
    entry.inserted_ranges = ranges;
    entry.changed = ranges.length > 0 || !entry.template_internal_id;
    for (const range of ranges) if (range.text.trim()) physicianRanges.push({ ...range, ...unit.meta });
  }
  diff.physicianRanges = physicianRanges;
  diff.physicianText = physicianRanges.map((range) => range.text).join('\n');
}

function buildDiff(document, blank, definition = null) {
  const coverDefinition = definitionOrCurrent(definition);
  const entries = [];
  const physicianRanges = [];
  // 表・行はインデックスではなく内容シグネチャで照合する。
  // 不要セクション削除で表番号がずれても、行追加で行番号がずれても、
  // テンプレート由来の文言が「医師の記入」扱いにならないようにするため。
  const tableAlignment = alignTables(document.tables, blank.tables);
  const coverDuplicates = duplicatedHeadings((blank.tables[0]?.rows || []).flatMap((row) => row.cells).map((cell) => cell.text));
  // 表紙の欄の見出し(チェックの印は記入で変わるので除く)。表紙の表を2つに分けた文書の後ろ半分を、表紙の表と見分けるのに使う
  const plainHeading = (text) => coverHeading(String(text || '').replace(/[☐☑🗹■□✓✔☒]/gu, ''));
  const coverHeadings = new Set((blank.tables[0]?.rows || []).flatMap((row) => row.cells).map((cell) => plainHeading(cell.text)).filter((heading) => heading && !coverDuplicates.has(heading)));

  for (const table of document.tables) {
    const blankTable = tableAlignment.get(table.index) || null;
    // 表紙の欄の読み取りは表紙の表だけにかける(関係法規欄の設問「11．」なども番号に読めるため、番号と欄の対応が
    // 改定で変わると、設問への追記をチェックの印だけと取り違える)。表紙の表を2つに分けた文書では後ろ半分が
    // ほかの表に対応するので、表紙の欄の見出しを含む表も表紙の表とみる
    const coverTable = blankTable?.index === 0
      || table.rows.some((row) => row.cells.some((cell) => coverHeadings.has(plainHeading(cell.text) || '')));
    const positionalCoverFallback = blankTable?.index === 0
      && hasCompatibleRowLayout(table.rows, blankTable.rows);
    const rowAlignment = blankTable
      ? alignRows(table.rows, blankTable.rows, { positionalFallback: positionalCoverFallback, coverTable: blankTable.index === 0 })
      : new Map();
    for (const row of table.rows) {
      const blankRow = rowAlignment.get(row.index) || null;
      for (const cell of row.cells) {
        const baseline = blankRow ? (blankRow.cells.find((candidate) => candidate.cellIndex === cell.cellIndex) || null) : null;
        const baselineMarker = coverMarkerFromText(baseline?.text);
        const targetMarker = coverMarkerFromCell(cell);
        let ranges;
        const sameHeading = blankTable?.index === 0 && Boolean(baseline) && headingIdentifiesField(cell, baseline.text, coverDuplicates);
        if (coverTable && baseline && baselineMarker && (!targetMarker || baselineMarker === targetMarker || sameHeading)) ranges = coverFormRanges(baseline.text, cell.text, coverDefinition);
        else if (baseline && blankTable?.index === 0) ranges = coverContinuationRanges(baseline.text, cell.text) ?? addedRanges(baseline.text, cell.text);
        else ranges = baseline ? addedRanges(baseline.text, cell.text) : wholeRange(cell.text);
        const item = makeEntry(cell, baseline, ranges);
        entries.push(item);
        for (const range of ranges) physicianRanges.push({ ...range, internal_id: cell.id, type: 'cell', table_index: table.index, row_index: row.index, cell_index: cell.cellIndex });
      }
    }
  }

  const blankTop = blank.paragraphs.filter((paragraph) => !paragraph.parentCellId);
  const documentTop = document.paragraphs.filter((paragraph) => !paragraph.parentCellId);
  const alignment = alignParagraphs(documentTop, blankTop);
  for (const { target, baseline } of alignment) {
    const ranges = baseline ? addedRanges(baseline.text, target.text) : wholeRange(target.text);
    const item = makeEntry(target, baseline, ranges);
    entries.push(item);
    for (const range of ranges) physicianRanges.push({ ...range, internal_id: target.id, type: 'paragraph' });
  }

  return {
    entries,
    physicianRanges: physicianRanges.filter((range) => range.text.trim()),
    physicianText: physicianRanges.map((range) => range.text).filter((text) => text.trim()).join('\n'),
    blank,
  };
}

function normalizeSignature(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[−―ー–—]/g, '-')
    .replace(/[\s　]+/g, '')
    .replace(/[☐☑🗹■□✓✔]/g, '')
    .replace(/[0-9０-９]+/g, '#')
    .slice(0, 40);
}

// 各行の先頭セル冒頭6文字(正規化済み)を表の指紋とする。
// 記入は行の途中以降に入るため、この指紋は記入で変化しない。
function rowPrefixTokens(table) {
  return (table.rows || []).flatMap((row) => {
    const text = row.cells[0]?.text || '';
    const prefix = normalizeSignature(text).slice(0, 6);
    const marker = coverMarkerFromCell(row.cells[0]);
    return [prefix, marker ? `marker:${marker}` : null].filter(Boolean);
  });
}

function rowSignature(row) {
  return normalizeSignature(row.cells.map((cell) => cell.text).join('|'));
}

function sharedPrefixLength(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return index;
}

// 文書内の表をブランクテンプレの表へ対応付ける。
// 一致する行指紋の数が最も多いブランク表を選ぶ(2行以上一致が条件)。
// セクション削除で表番号がずれても正しい表に対応付く。
function alignTables(documentTables, blankTables) {
  const map = new Map();
  const used = new Set();
  for (const table of documentTables) {
    const tokens = new Set(rowPrefixTokens(table));
    /** @type {any} */
    let best = null;
    let bestScore = 1;
    for (const blank of blankTables) {
      if (used.has(blank.index)) continue;
      let score = 0;
      for (const token of rowPrefixTokens(blank)) if (tokens.has(token)) score += 1;
      if (score > bestScore) { best = blank; bestScore = score; }
    }
    if (best) { map.set(table.index, best); used.add(best.index); }
    else map.set(table.index, null);
  }
  return map;
}

// 行の対応付け: 順序保存の前方探索で、正規化シグネチャの共通接頭辞が
// 十分長ければ同一行とみなす(記入は行の途中以降に入るため)。
// 行追加(表紙⑥等)は前方一致で見つからない場合に全行から再利用する。
function rowsMatch(left, right) {
  if (left === right) return true;
  const shared = sharedPrefixLength(left, right);
  return shared >= 4 && shared >= Math.min(6, Math.min(left.length, right.length));
}

function hasCompatibleRowLayout(documentRows, blankRows) {
  return documentRows.length === blankRows.length
    && documentRows.every((row, index) => row.cells.length === blankRows[index]?.cells.length);
}

function alignRows(documentRows, blankRows, { positionalFallback = false, coverTable = false } = {}) {
  const map = new Map();
  let cursor = 0;
  const duplicates = coverTable ? duplicatedHeadings(blankRows.map((row) => row.cells[0]?.text)) : new Set();
  const blankHeadings = new Set(blankRows.map((row) => coverHeading(row.cells[0]?.text)).filter(Boolean));
  for (const row of documentRows) {
    const signature = rowSignature(row);
    const marker = coverMarkerFromCell(row.cells[0]);
    const heading = coverHeading(row.cells[0]?.text);
    // 表紙の表では、見出しの文が同じ行にも合わせる。Word のオートコレクトで「① 」が自動の段落番号に
    // 変わると、番号が本文の文字から抜けて指紋(空の様式の側は「①」を含む)が合わなくなるため
    // (以前、①が②と表示されたレポートで、①の行が②の行に割り当てられていた)。
    // 文字で書かれた番号が食い違う行や、空の様式で見出しが重なる行(⑦－３と⑧－３)は見出しでは合わせない。
    const sameHeading = (candidate) => coverTable && headingIdentifiesField(row.cells[0], candidate.cells[0]?.text, duplicates);
    // 指紋は数字を # にそろえるので「⑦－２」と「⑧－２」は同じ指紋になる。目印が違う行には合わせない。
    const markerFits = (candidate) => {
      const candidateMarker = coverMarkerFromCell(candidate.cells[0]);
      return !marker || !candidateMarker || candidateMarker === marker || sameHeading(candidate);
    };
    const fits = (candidate) => (rowsMatch(signature, rowSignature(candidate)) && markerFits(candidate)) || sameHeading(candidate);
    let match = -1;
    for (let index = cursor; index < blankRows.length; index += 1) {
      if (fits(blankRows[index])) { match = index; break; }
    }
    // 表紙では、直前に合わせた行を複製した行(指導医の行を足したなど)は、先の同じ形の行(⑧の指導期間など)へ
    // 飛ばずに、直前と同じ行として扱う。飛ぶと後ろの行が1行ずつずれ、関係のない欄まで対応しなくなる。
    // 本文の表では、問いの行を消して答えの行を残すと、答えの行が直前の似た行に見えて取り違えるので
    // 行わない。
    const previous = coverTable && cursor > 0 ? blankRows[cursor - 1] : null;
    if (match !== cursor && previous && rowsMatch(signature, rowSignature(previous)) && markerFits(previous)) {
      map.set(row.index, previous);
      continue;
    }
    if (match >= 0) { map.set(row.index, blankRows[match]); cursor = match + 1; }
    else {
      // 番号や位置だけで合わせるのは、見出しの文が食い違わないときだけ(番号がずれた行や、見出しを入れ替えた
      // 行を、別の欄へ割り当てないため。①と②の見出しを入れ替えると、位置で
      // ①の欄に割り当てられた「最終診断名」の行の氏名が伏せられなかった)
      // 見出しを書き直しただけの行(空の様式のどの欄の見出しでもない)は、これまでどおり番号で合わせる。
      const headingAgrees = (candidate) => {
        const candidateHeading = coverHeading(candidate.cells[0]?.text);
        return heading === null || candidateHeading === null || heading === candidateHeading || !blankHeadings.has(heading);
      };
      const fallback = blankRows.find(fits)
        || (marker ? blankRows.find((candidate) => coverMarkerFromCell(candidate.cells[0]) === marker && headingAgrees(candidate)) : null)
        || (positionalFallback ? blankRows.find((candidate) => candidate.index === row.index && headingAgrees(candidate)) : null);
      map.set(row.index, fallback || null);
    }
  }
  return map;
}

function coverMarkerFromCell(cell) {
  return coverMarkerFromText(`${cell?.numberingPrefix || ''}${cell?.text || ''}`);
}

// 段落の対応付け: 順序を保ったまま、対応する段落の重みの合計が最も大きくなる組を選ぶ(最長共通部分列と同じ考え方)。
// 前から順に近い段落を当てるやり方では、注書きの塊(数十段落)を消すと次の見出しが探す範囲の外に出たり、
// 先の注書きの行に先頭のそろう別の行が先に当たったりして、そのあとの様式の文がまとめて医師の記入と見なされるため。
// 文のある段落どうしの対応1つを、空行どうしの対応をすべて足したより重くし、空行の対応のために見出し・注書きの対応を失わないようにする。
// 同じ重みの並べ方が複数あるときは、前の段落をなるべく前の様式の段落に当てる
function alignParagraphs(targets, baselines) {
  const n = targets.length;
  const m = baselines.length;
  const targetKeys = targets.map((target) => paragraphKey(target.text));
  const baselineKeys = baselines.map((baseline) => paragraphKey(baseline.text));
  const EMPTY_MATCH_WEIGHT = 1;
  const TEXT_MATCH_WEIGHT = Math.min(n, m) + 1;
  const weightOf = (i, j) => {
    const targetKey = targetKeys[i];
    const baselineKey = baselineKeys[j];
    if (!targetKey || !baselineKey) return !targetKey && !baselineKey ? EMPTY_MATCH_WEIGHT : 0;
    return rowsMatch(targetKey, baselineKey) || filledInNumbers(targetKey, baselineKey) ? TEXT_MATCH_WEIGHT : 0;
  };
  // best[i * (m + 1) + j]: targets[i..] と baselines[j..] の対応の重みの最大
  const width = m + 1;
  const best = new Uint32Array((n + 1) * width);
  const weights = new Uint32Array(n * m);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const weight = weightOf(i, j);
      weights[i * m + j] = weight;
      const skip = Math.max(best[(i + 1) * width + j], best[i * width + j + 1]);
      best[i * width + j] = weight ? Math.max(skip, weight + best[(i + 1) * width + j + 1]) : skip;
    }
  }
  const result = [];
  let j = 0;
  for (let i = 0; i < n; i += 1) {
    let baseline = null;
    // 対応させても最大が保てる、いちばん前の様式の段落を探す
    for (let k = j; k < m; k += 1) {
      if (best[i * width + k] !== best[i * width + j]) break;
      const weight = weights[i * m + k];
      if (weight && weight + best[(i + 1) * width + k + 1] === best[i * width + j]) { baseline = baselines[k]; j = k + 1; break; }
    }
    result.push({ target: targets[i], baseline });
  }
  return result;
}

// 様式の空欄に数字だけを書き入れた段落(「文字数：　　文字（※）」→「文字数：2000文字（※）」)。
// 段落の鍵は数字を # にするので、空欄だった様式の鍵と先頭がそろわず、対応を失って行全体が記入と見なされるのを防ぐ
function filledInNumbers(targetKey, baselineKey) {
  // 桁区切りの付いた数(「2,000」。NFKC で「，」も「,」になる)も1つの数として除く
  return baselineKey.length >= 4 && targetKey.includes('#') && targetKey.replace(/#(?:,#)*/g, '') === baselineKey;
}

function addedRanges(before, after) {
  if (!after || before === after) return [];
  if (!before) return wholeRange(after);
  const n = before.length;
  const m = after.length;
  if (n * m > 2_000_000) return prefixSuffixRanges(before, after);
  const previous = new Uint32Array(m + 1);
  const directions = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  for (let i = 1; i <= n; i += 1) {
    const current = new Uint32Array(m + 1);
    for (let j = 1; j <= m; j += 1) {
      if (canonicalChar(before[i - 1]) === canonicalChar(after[j - 1])) { current[j] = previous[j - 1] + 1; directions[i][j] = 1; }
      else if (previous[j] >= current[j - 1]) { current[j] = previous[j]; directions[i][j] = 2; }
      else { current[j] = current[j - 1]; directions[i][j] = 3; }
    }
    previous.set(current);
  }
  const matchedAfter = new Uint8Array(m);
  let i = n; let j = m;
  while (i > 0 && j > 0) {
    const direction = directions[i][j];
    if (direction === 1) { matchedAfter[j - 1] = 1; i -= 1; j -= 1; }
    else if (direction === 2) i -= 1;
    else j -= 1;
  }
  return rangesFromMask(after, matchedAfter);
}

function prefixSuffixRanges(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && canonicalChar(before[start]) === canonicalChar(after[start])) start += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && canonicalChar(before[beforeEnd - 1]) === canonicalChar(after[afterEnd - 1])) { beforeEnd -= 1; afterEnd -= 1; }
  return afterEnd > start ? [{ start, end: afterEnd, text: after.slice(start, afterEnd) }] : [];
}

function rangesFromMask(text, matched) {
  const ranges = [];
  /** @type {number|null} */
  let start = null;
  for (let index = 0; index <= text.length; index += 1) {
    if (index < text.length && !matched[index] && start === null) start = index;
    if ((index === text.length || matched[index]) && start !== null) {
      ranges.push({ start, end: index, text: text.slice(start, index) });
      start = null;
    }
  }
  return coalesceWhitespaceRanges(ranges, text);
}

function coalesceWhitespaceRanges(ranges, text) {
  const result = [];
  for (const range of ranges) {
    const previous = result.at(-1);
    if (previous && /^\s*$/.test(text.slice(previous.end, range.start))) {
      previous.end = range.end;
      previous.text = text.slice(previous.start, previous.end);
    } else result.push({ ...range });
  }
  return result;
}

function wholeRange(text) { return text ? [{ start: 0, end: text.length, text }] : []; }

function makeEntry(target, baseline, ranges) {
  return {
    internal_id: target.id,
    type: target.type,
    template_internal_id: baseline?.id || null,
    changed: ranges.length > 0 || !baseline,
    inserted_ranges: ranges,
  };
}

function paragraphKey(text) {
  // チェックボックスの状態変化(☐→☑)や伏せ字(●)で段落の対応付けが外れないよう除去する
  const normalized = String(text || '').normalize('NFKC').replace(/[−―ー–—]/g, '-').replace(/[\s　]+/g, '').replace(/[☐☑🗹■□✓✔●○]/g, '').replace(/[0-9０-９]+/g, '#');
  return normalized.slice(0, 40);
}

function canonicalChar(character) {
  return String(character || '').normalize('NFKC').replace(/\s/u, ' ').replace(/[−―ー–—]/u, '-');
}

// 表紙は定型フォームなので、一般的な文字列差分ではなく、ブランク側の空欄・
// チェック記号へ入力された文字だけを医師記入として採用する。これにより、
// 固定文を削除後に似た文言で打ち直しても、その文言自体を記入値へ混入させない。
function coverFormRanges(before, after, definition = null) {
  if (!after || before === after) return [];
  const marker = coverMarkerFromText(before) || coverMarkerFromText(after);
  const structured = structuredCoverRanges(String(after), coverFieldOfMarker(definitionOrCurrent(definition), marker));
  return structured ?? addedRanges(before, after);
}

// 表紙②で診断名の後に続くテンプレート固定文。全角/半角どちらの表記でも境界にする。
const COVER_DIAGNOSIS_BOILERPLATE = /[（(]\s*(?:ＩＣＤ|ICD|ｉｃｄ)|\n\s*注\s*[:：]/iu;

// 欄(様式の定義の表紙の欄 id)ごとに、記入の範囲の取り方を決める。番号ではなく欄 id で分けるのは、
// 様式の改定で番号が付け替わっても、欄を取り違えて記入の範囲を誤らないため
function structuredCoverRanges(text, fieldId) {
  if (!fieldId) return null;
  const ranges = [];
  const add = (start, end) => {
    while (start < end && /\s/u.test(text[start])) start += 1;
    while (end > start && /\s/u.test(text[end - 1])) end -= 1;
    if (end > start) ranges.push({ start, end, text: text.slice(start, end) });
  };
  const addMatches = (pattern, group = 1) => {
    for (const match of text.matchAll(pattern)) {
      const indices = match.indices?.[group];
      if (indices) add(indices[0], indices[1]);
    }
  };
  // ラベル末尾のコロン以降を記入値として取る。
  // until を渡すと、その位置(テンプレート固定文の始まり)の手前までを対象にする。
  // firstLineOnly だけだと、コロンの直後で改行して次の行に記入された値を取りこぼす。
  /** @param {{firstLineOnly?: boolean, until?: RegExp|null}} [options] */
  const addAfterLabelColon = ({ firstLineOnly = true, until = null } = {}) => {
    const firstLineEnd = text.indexOf('\n') >= 0 ? text.indexOf('\n') : text.length;
    const colon = Math.max(text.lastIndexOf(':', firstLineEnd), text.lastIndexOf('：', firstLineEnd));
    if (colon < 0) return;
    let lineEnd;
    if (until) {
      const match = text.slice(colon + 1).match(until);
      lineEnd = match ? colon + 1 + match.index : text.length;
    } else if (firstLineOnly) {
      lineEnd = text.indexOf('\n', colon) >= 0 ? text.indexOf('\n', colon) : text.length;
    } else {
      lineEnd = text.length;
    }
    add(colon + 1, lineEnd);
  };
  const addDateParts = () => addMatches(/([0-9０-９]{1,4})\s*(?:年|月|日)/dgu);

  if (fieldId === 'applicant_name') addAfterLabelColon({ firstLineOnly: false });
  else if (fieldId === 'final_diagnosis') {
    // 診断名はコロンと同じ行にも次の行にも書かれる。テンプレート固定文
    // (（ＩＣＤコード：…）と「注：…」)の手前までを診断名として取り、ICDコードは別に拾う。
    addAfterLabelColon({ until: COVER_DIAGNOSIS_BOILERPLATE });
    addMatches(/[FＦ]\s*([0-9０-９]{2}(?:\s*[.．]\s*[0-9０-９]+)?)/dgiu);
  } else if (fieldId === 'primary_admission_type' || fieldId === 'transfer' || fieldId === 'restraints') {
    addMatches(/([☑🗹■✓✔☒þ])/dgu);
  } else if (fieldId === 'institution') {
    addAfterLabelColon({ firstLineOnly: false });
  } else if (fieldId === 'patient') {
    addMatches(/(?:イニシャル|initials?)[^（(\n]*[（(]\s*([^）)\n]+?)\s*[）)]/dgiu);
    addDateParts();
  } else if (fieldId === 'admissions') {
    addDateParts();
    addMatches(/入院形態\s*[:：]\s*([^）)\n]+)/dgu);
  } else if (fieldId === 'inpatient_care_period' || fieldId === 'outpatient_care_period') {
    addDateParts();
  } else if (fieldId === 'inpatient_supervisor' || fieldId === 'outpatient_supervisor') {
    addMatches(/氏名[^\S\n]*[:：][^\S\n]*([^\n]*)/dgu);
    addMatches(/指定医番号[^\S\n]*[:：][^\S\n]*([^\n]*)/dgu);
  } else if (fieldId === 'inpatient_signature' || fieldId === 'outpatient_signature') {
    return [];
  } else {
    return null;
  }
  return mergeRanges(ranges, text);
}

function mergeRanges(ranges, text) {
  const sorted = [...ranges].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
      previous.text = text.slice(previous.start, previous.end);
    } else merged.push({ ...range });
  }
  return merged;
}

function coverContinuationRanges(before, after) {
  if (!/^\s*指導期間/u.test(String(before || ''))) return null;
  const ranges = [];
  for (const match of String(after || '').matchAll(/([0-9０-９]{1,4})\s*(?:年|月|日)/dgu)) {
    const indices = match.indices?.[1];
    if (indices) ranges.push({ start: indices[0], end: indices[1], text: after.slice(indices[0], indices[1]) });
  }
  return ranges;
}

module.exports = { addedRanges, alternateTemplateLines, buildDiff, coverFormRanges, diffAgainstBlank };
