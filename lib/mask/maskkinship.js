'use strict';

// 続柄を、性別と生まれ順を消した関係の区分の記号にする範囲(R5「続柄を関係の区分の記号にして送る」)。
// 「母」「姉」「長男」は家族の性別と生まれ順を、「夫」「妻」は患者の性別を AI へ伝えるため、〔父母1〕〔きょうだい1〕〔子1〕〔配偶者1〕にする。
// 区分は法的な区分(親権者・扶養義務者)でなく親族の関係にする(法的な区分はアプリが先に決めず、AI が関係とレポートの記載から判断する)。
// 区分は語だけで決め、文脈では決めない(「長男」はいつも子。患者本人の「長女として出生」も子)。誰のことかは AI が文脈で読む。
// 番号はここでは振らず、呼ぶ側が送る文の中で出た順に振る(lib/mask/mask.js)。ここでは同じ語を指す鍵(key)を返す
// (書き方の違い「母」「母親」「実母」は同じ鍵)。
// AI へ送る文(options.words)では語ごとに置き換え、「の」でつないだ句も合成しない(「夫の母」は「〔配偶者1〕の〔父母1〕」)。
// 誰の続柄かは元の語と同じく AI が文脈で読む。句の関係(「夫の母」は姻族)を読むのは、同じ人の書き方を比べる記載チェック(lib/localchecks/kinship.js)だけ。
// 性別のない語(両親・父母・祖父母・配偶者・子ども・孫・きょうだい・同胞・家族)は書かれたまま送る。
// 語の一部(分母・酵母・神父・工夫・丈夫・弟子・母子・父兄など)を誤って置き換えないことを、拾い漏れより重く見る(漏れても元のまま送るだけだが、
// 誤って置き換えると文の意味が変わるため)。

const CATEGORY_LABELS = Object.freeze({
  spouse: '配偶者',
  parent: '父母',
  child: '子',
  sibling: 'きょうだい',
  grandparent: '祖父母',
  grandchild: '孫',
  relative: '親族',
  inlaw: '姻族',
});

// 1字の続柄。前の字が漢字なら語の一部とみて置き換えない(PREFIXES の字と BOUNDARY_KANJI を除く)。後ろの字が after にあるときも語の一部
const SINGLE = {
  父: { category: 'parent', after: '母兄性権方系子祖' },
  母: { category: 'parent', after: '子国校体語乳性音艦集方系父屋指趾港船権児数胎' },
  兄: { category: 'sibling', after: '弟妹姉貴' },
  姉: { category: 'sibling', after: '妹弟兄貴御崎' },
  弟: { category: 'sibling', after: '子妹' },
  妹: { category: 'sibling', after: '尾' },
  夫: { category: 'spouse', after: '婦妻人々' },
  妻: { category: 'spouse', after: '子帯' },
  娘: { category: 'child', after: '婿時' },
  甥: { category: 'relative', after: '' },
  姪: { category: 'relative', after: '' },
};
// 続柄の前に付く字(生まれ順の語を除く2字以上の続柄にも当てる。「義理の母親」「元の主人」)。shown は送る文に残す字(関係・法的な扱いが変わる: 義・継・養・岳・義理の・生みの・育ての・異母・異父・前・元・後・前の・元の・内縁の・亡と、性別でも生まれ順でもない一人・ひとり・1人)、
// それ以外(実・長・次・末・老・生)は記号に含めて消す(長・次・末は生まれ順のため)。distinct は別の人として数える字
const PREFIXES = {
  parent: { 実: {}, 老: {}, 生: {}, 亡: { shown: true }, 養: { shown: true, distinct: true }, 義: { shown: true, distinct: true }, 継: { shown: true, distinct: true },
    岳: { shown: true, distinct: true }, 義理の: { shown: true, distinct: true }, 生みの: { shown: true, distinct: true }, 育ての: { shown: true, distinct: true } },
  sibling: { 実: {}, 長: { distinct: true }, 次: { distinct: true }, 末: { distinct: true }, 亡: { shown: true }, 義: { shown: true, distinct: true },
    義理の: { shown: true, distinct: true }, 異母: { shown: true, distinct: true }, 異父: { shown: true, distinct: true } },
  spouse: { 亡: { shown: true }, 前: { shown: true, distinct: true }, 元: { shown: true, distinct: true }, 後: { shown: true, distinct: true }, 前の: { shown: true, distinct: true }, 元の: { shown: true, distinct: true },
    内縁の: { shown: true, distinct: true } },
  // 一人娘・一人息子の「一人」は性別でも生まれ順でもないので残す(「一人〔子1〕」)
  child: { 実: {}, 末: { distinct: true }, 長: { distinct: true }, 次: { distinct: true }, 亡: { shown: true }, 養: { shown: true, distinct: true }, 義: { shown: true, distinct: true },
    義理の: { shown: true, distinct: true }, 一人: { shown: true, distinct: true }, ひとり: { shown: true, distinct: true }, '1人': { shown: true, distinct: true },
    '１人': { shown: true, distinct: true } },
  relative: {},
};
// 同じ意味の前の字の書き方(「義理の母」と「義母」、「ひとり娘」と「一人娘」)は、同じ人として同じ鍵にする
const PREFIX_KEYS = { 義理の: '義', ひとり: '一人', '1人': '一人', '１人': '一人' };
const ONE_PERSON = ['一人', 'ひとり', '1人', '１人'];
// 姻族の関係を示す前の字(「義母の妹」は姻族)
const INLAW_PREFIXES = ['義', '継', '岳', '義理の'];
// 1字の続柄・生まれ順の語の前にあっても語の一部にならない漢字(「同日夫が来院」「入院時母が同意」「入院後母と面会」。日付の後ろも「日」)
const BOUNDARY_KANJI = '日時後頃中';

// 2字以上の続柄。key は同じ人を指す鍵(「母親」は「母」と同じ人)
const RANKS = ['長', '次', '二', '三', '四', '五', '六', '七', '八', '末'];
/** @type {[string, string, string][]} */
const WORDS = [
  ['父親', 'parent', '父'], ['母親', 'parent', '母'], ['親父', 'parent', '父'], ['おふくろ', 'parent', '母'], ['お袋', 'parent', '母'],
  ['パパ', 'parent', '父'], ['ママ', 'parent', '母'],
  ['祖父', 'grandparent', '祖父'], ['祖母', 'grandparent', '祖母'],
  ['おじいさん', 'grandparent', '祖父'], ['おじいちゃん', 'grandparent', '祖父'], ['おばあさん', 'grandparent', '祖母'], ['おばあちゃん', 'grandparent', '祖母'],
  ['じいちゃん', 'grandparent', '祖父'], ['ばあちゃん', 'grandparent', '祖母'],
  ['息子', 'child', '息子'],
  ...RANKS.flatMap((rank) => /** @type {[string, string, string][]} */ ([[`${rank}男`, 'child', `${rank}男`], [`${rank}女`, 'child', `${rank}女`]])),
  ['兄貴', 'sibling', '兄'], ['姉貴', 'sibling', '姉'],
  ['孫娘', 'grandchild', '孫娘'], ['孫息子', 'grandchild', '孫息子'],
  ['叔父', 'relative', '叔父'], ['伯父', 'relative', '伯父'], ['叔母', 'relative', '叔母'], ['伯母', 'relative', '伯母'],
  ['甥っ子', 'relative', '甥'], ['姪っ子', 'relative', '姪'],
  ['舅', 'inlaw', '舅'], ['姑', 'inlaw', '姑'], ['兄嫁', 'inlaw', '兄嫁'], ['娘婿', 'inlaw', '娘婿'],
  ...['長', '次', '二', '三'].map((rank) => /** @type {[string, string, string]} */ ([`${rank}男嫁`, 'inlaw', `${rank}男嫁`])),
  ['主人', 'spouse', '夫'], ['旦那', 'spouse', '夫'], ['亭主', 'spouse', '夫'], ['家内', 'spouse', '妻'], ['女房', 'spouse', '妻'],
  ['奥さん', 'spouse', '妻'], ['奥様', 'spouse', '妻'],
];
const RANK_WORD = new RegExp(`^[${RANKS.join('')}][男女]$`, 'u');
// 性別のない語に置き換える(複数の人をまとめて指す語・いとこ・親と子の組)。category は「兄弟の妻」のように「の」でつなぐときの関係
/** @type {[string, string, string|null][]} */
const PLAIN = [
  ['兄弟姉妹', 'きょうだい', 'sibling'], ['兄弟', 'きょうだい', 'sibling'], ['姉妹', 'きょうだい', 'sibling'], ['兄妹', 'きょうだい', 'sibling'], ['姉弟', 'きょうだい', 'sibling'],
  ['従兄弟', 'いとこ', 'relative'], ['従姉妹', 'いとこ', 'relative'], ['従兄', 'いとこ', 'relative'], ['従姉', 'いとこ', 'relative'], ['従弟', 'いとこ', 'relative'], ['従妹', 'いとこ', 'relative'],
  ['母娘', '親子', null], ['父娘', '親子', null], ['母息子', '親子', null], ['父息子', '親子', null],
];
// 続柄の字を含むが続柄でない語・性別のない語(この語ごと読み飛ばす)
const SKIP = ['祖父母', '曾祖父母', '曽祖父母', '父母', '叔父母', '伯父母', '兄弟子', '姉妹都市', '主人公', '家内工業', '奥様方', 'ママ友', 'パパ友', 'パパ活',
  '夫婦', '夫妻', '妻子', '母子', '父子', '父兄', '弟子', '母の日', '父の日', '母親学級', '母親教室', '父親学級', '父親教室'];
// 後ろに続くと語の一部になる字(「祖父母」「叔父母」は SKIP で先に読む)
const WORD_AFTER = { 主人: '公格', 家内: '工', 姑: '息', 兄貴: '分', 姉貴: '分', 嫁: 'ぎぐげい入', 婿: '入養殿' };
// 「嫁」「婿」は、ほかの続柄の後ろ(「息子の嫁」)でだけ続柄とみる(「花嫁」と、患者の妻を「嫁」と呼ぶ書き方を分けにくいため。
// 「嫁ぐ」「嫁入り」「婿養子」は WORD_AFTER で語の一部とみる)
/** @type {[string, string][]} */
const COMPOUND_ONLY = [['嫁', 'inlaw'], ['婿', 'inlaw']];

// 「〇〇の母」で、〇〇が患者でないほかの人なら、その人の家族とみる。記載チェックの読み方では数えない(患者の家族の書き方の揺れ・同意者と
// 読み違えないため)。AI へ送る文(options.words)では置き換え、誰の家族かは AI が文脈で読む
const OTHER_PERSON_BEFORE_NO = /(?:友人|知人|友達|友だち|同級生|恋人|交際相手|婚約者|上司|同僚|隣人|隣家|隣|近所|先輩|後輩|担任|他患|同室者|相手|被害者|加害者|クラスメイト|花嫁|花婿|店|スナック|職場|勤務先|会社|宿|旅館|男性|女性|男児|女児|[A-ZＡ-Ｚ]|さん|氏|君|ちゃん|様)の$/u;
// 他人を指す語の後ろの続柄(「見知らぬおばあさん」)
const OTHER_PERSON_BEFORE = /(?:見知らぬ|知らない)$/u;
// 続柄でない呼び方にも使う語(「店のママ」「旅館の主人」「隣の奥さん」「近所のおばあさん」)。AI へ送る文でも、店・近所などの後ろと
// 「見知らぬ」の後ろでは置き換えない(置き換えると「店の〔父母1〕」のように意味が変わるため)
const ADDRESS_WORDS = new Set(['ママ', 'パパ', '主人', '旦那', '亭主', '親父', '奥さん', '奥様', 'おじいさん', 'おじいちゃん', 'おばあさん', 'おばあちゃん', 'じいちゃん', 'ばあちゃん']);
// 「店のご主人」の「ご」「お」も挟める
const PLACE_BEFORE_NO = /(?:隣人|隣家|隣|近所|店|スナック|バー|クラブ|居酒屋|飲み屋|職場|勤務先|会社|宿|旅館)の[ごお]?$/u;
// きょうだいの数を書いた語の後ろ(「3人兄弟の長男」)は句につながない
const GROUP_COUNT_BEFORE = /[0-9０-９一二三四五六七八九十]+[人名]?$/u;

const KANJI = /[㐀-鿿豈-﫿々〆ヶ]/u;
const KATAKANA = /[ァ-ヴー]/u;

/** @type {{ word: string, type: string, replacement?: string, category?: string|null, key?: string }[]} */
const ALTERNATIVES = [
  ...SKIP.map((word) => ({ word, type: 'skip' })),
  ...PLAIN.map(([word, replacement, category]) => ({ word, type: 'plain', replacement, category })),
  ...WORDS.map(([word, category, key]) => ({ word, type: 'word', category, key })),
  ...COMPOUND_ONLY.map(([word, category]) => ({ word, type: 'compound', category, key: word })),
  ...Object.keys(SINGLE).map((word) => ({ word, type: 'single', category: SINGLE[word].category, key: word })),
].sort((a, b) => b.word.length - a.word.length);
const BY_WORD = new Map(ALTERNATIVES.map((item) => [item.word, item]));
const PATTERN = new RegExp(ALTERNATIVES.map((item) => item.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gu');

// 2つの続柄をつないだ関係(「夫の母」「母の妹」「兄の母」)の区分。関係が1つに決まる組だけを句にし、
// 決まらない組(「長男の母」は患者か配偶者、「母の夫」は父か継父)は null(句にせず、後ろの続柄を別の人として数える)
/** @type {Record<string, Record<string, string>>} */
const COMBINED = {
  // 「父の長男」は患者本人のことも、きょうだいのこともあるので句にしない(「〔父母1〕の〔子2〕」と書かれた語のまま送る)
  parent: { parent: 'grandparent', sibling: 'relative' },
  sibling: { parent: 'parent', sibling: 'sibling', child: 'relative', spouse: 'inlaw', inlaw: 'inlaw' },
  child: { child: 'grandchild', sibling: 'child', spouse: 'inlaw', inlaw: 'inlaw' },
  // 配偶者の子は実子のことが多い(「前妻の長男」)ので子とし、連れ子かは本文から AI が読む
  spouse: { parent: 'inlaw', sibling: 'inlaw', child: 'child', grandparent: 'inlaw', relative: 'inlaw', inlaw: 'inlaw' },
  inlaw: { parent: 'inlaw', sibling: 'inlaw', child: 'inlaw', spouse: 'inlaw', inlaw: 'inlaw', grandparent: 'inlaw', relative: 'inlaw' },
  grandparent: { parent: 'relative', sibling: 'relative' },
  relative: { spouse: 'inlaw', inlaw: 'inlaw' },
};
/** @param {string} first @param {string} second */
function combine(first, second) {
  return COMBINED[first]?.[second] ?? null;
}
// 前の続柄と句にする間の語(「夫の実家の母」は夫の母)
const CONNECTORS = ['の', 'の実家の'];
// 配偶者の家族を指す前の語(「嫁ぎ先の母」「婚家の兄」は姻族)
const INLAW_PLACE_BEFORE = /(?:嫁ぎ先|婚家)の$/u;

/**
 * 続柄を置き換える範囲。番号は振らず、送る文に残す前の字(shown)と、同じ人を指す鍵(key)・区分(category)を返す。
 * plain の範囲は replacement(性別のない語)を持つ。句をつないだ範囲(options.words のないとき)は、つないだ語の一覧(words)を持つ
 * @param {string} text
 * @param {any[]|null} [ranges] 医師が書いた範囲(文書の位置)。あれば、その中の続柄だけ
 * @param {number} [documentOffset]
 * @param {{ words?: boolean }} [options] words は語ごとの置き換え(句をつながず、前の語から区分・鍵を決めず、ほかの人の家族も置き換える。
 *   AI へ送る文)
 */
function collectKinshipOperations(text, ranges = null, documentOffset = 0, options = {}) {
  const source = String(text);
  /** @type {any[]} */
  const operations = [];
  const inRange = (start, end) => !ranges || ranges.some((range) => documentOffset + start >= range.start && documentOffset + end <= range.end);
  // ほかの人の家族として読み飛ばした続柄の終わり(「友人の母の妹」の妹も読み飛ばす)。記載チェックの読み方(options.words なし)だけ
  let skippedEnd = -1;
  for (const match of source.matchAll(PATTERN)) {
    const item = /** @type {any} */ (BY_WORD.get(match[0]));
    let start = /** @type {number} */ (match.index);
    const end = start + match[0].length;
    if (item.type === 'skip') continue;
    const next = source[end] || '';
    if (next && WORD_AFTER[item.word]?.includes(next)) continue;
    if ((item.word === 'ママ' || item.word === 'パパ') && KATAKANA.test(next)) continue;
    // 役割の書き方(「長男として家業を継ぐ」「母親としての役割」「母となった」「父親代わり」)も置き換える。続柄の語が患者の性別を
    // 伝えるため。同じ語の記号は家族と同じになるが、誰のことかは元の語と同じく AI が文脈で読む
    const before = source.slice(Math.max(0, start - 20), start);
    const otherPerson = options.words
      ? ADDRESS_WORDS.has(item.word) && (PLACE_BEFORE_NO.test(before) || OTHER_PERSON_BEFORE.test(before))
      : OTHER_PERSON_BEFORE_NO.test(before) || OTHER_PERSON_BEFORE.test(before);
    if (otherPerson || (!options.words && source[start - 1] === 'の' && skippedEnd === start - 1)) {
      skippedEnd = end;
      continue;
    }
    let shown = '';
    let key = item.key;
    let category = item.category;
    let inlawPrefix = false;
    if (item.type === 'single' || (item.type === 'word' && !RANK_WORD.test(item.word))) {
      const single = item.type === 'single';
      if (single && next && KANJI.test(next) && SINGLE[item.word].after.includes(next)) continue;
      const prefixes = PREFIXES[category] || {};
      // 前の字は、その前が漢字でないときだけ(「入院前夫に」の「前」・「部長兄」の「長」は前の語の終わり)
      const prefix = Object.keys(prefixes).sort((a, b) => b.length - a.length)
        .find((candidate) => before.endsWith(candidate) && !KANJI.test(before.slice(-candidate.length - 1, -candidate.length))
          // 「後」は後妻・後夫の1字の語だけ。「の後」は時の語(「その後主人が」「面会の後夫と」)で、続柄の後ろ(「父の後妻」)だけ前の字
          // 「もう一人娘がいる」の「一人」は人数で、一人娘ではない
          && !(ONE_PERSON.includes(candidate) && (before.slice(0, -candidate.length).endsWith('もう') || /[0-9０-９]$/u.test(before.slice(0, -candidate.length))))
          && (candidate !== '後' || (single && (!before.slice(0, -1).endsWith('の') || operations[operations.length - 1]?.end === start - 2))));
      if (prefix) {
        start -= prefix.length;
        if (prefixes[prefix].shown) shown = prefix;
        if (prefixes[prefix].distinct) key = (PREFIX_KEYS[prefix] || prefix) + key;
        inlawPrefix = INLAW_PREFIXES.includes(prefix);
      } else if (single && before && KANJI.test(before.slice(-1)) && !BOUNDARY_KANJI.includes(before.slice(-1)) && !/もう(?:一人|ひとり|[1１]人)$/u.test(before)) {
        continue;
      }
    }
    if (item.type === 'word' && RANK_WORD.test(item.word)) {
      // 語の途中の「長男」「長女」(「年長男児」「店長女性」)は置き換えない。「第1子長男」は続柄
      const last = before.slice(-1);
      if (last && KANJI.test(last) && last !== '子' && !BOUNDARY_KANJI.includes(last)) continue;
      // きょうだいの人数を書いた語(「二男一女の長男」)は続柄でない
      if (/^[一二三四五六七八九十][男女]/u.test(source.slice(end, end + 2))) continue;
      // 「八女」は地名(八女市・八女茶・「八女に転居」)のほうがずっと多いので、続柄にしない
      if (item.word.endsWith('八女')) continue;
      // 区分は語だけで決め、文脈では決めない(「長男」はいつも子。患者の子か、きょうだいか、患者本人かは AI が文脈で読む。
      // 元の語「長男」も、誰の長男かは文脈で読むものなので、そのあいまいさをそのまま渡す)
    }
    if (!options.words && INLAW_PLACE_BEFORE.test(source.slice(Math.max(0, start - 6), start)) && item.type !== 'plain') {
      category = 'inlaw';
      key = `${/** @type {RegExpMatchArray} */ (source.slice(Math.max(0, start - 6), start).match(INLAW_PLACE_BEFORE))[0]}${key}`;
    }
    if (!inRange(start, end)) continue;
    const previous = operations[operations.length - 1];
    // 「夫の母」「息子の嫁」「兄弟の妻」: 語ごとの置き換え(options.words)でないとき、前の続柄と「の」でつながる続柄は句ごと1つの範囲・鍵にする。
    // きょうだいの数を書いた語(「3人兄弟の長男」)と、親と子の組の語(category がない)はつながない
    const groupCount = previous?.plain && GROUP_COUNT_BEFORE.test(source.slice(Math.max(0, previous.start - 4), previous.start));
    const connector = previous ? source.slice(previous.end, start) : '';
    const linked = !options.words && Boolean(previous) && CONNECTORS.includes(connector) && item.type !== 'plain' && previous.category && !groupCount;
    // 句の関係は前と後ろの語の区分の組み合わせで決め、文脈では決めない。内縁の配偶者は姻族にならないので句にしない
    const combined = linked && shown !== '内縁の' && previous.shown !== '内縁の' ?(previous.inlawPrefix || inlawPrefix ? 'inlaw' : combine(previous.rawCategory ?? previous.category, item.category)) : null;
    // 関係が1つに決まらない組(「長男の母」)は句にせず、後ろの続柄を前の続柄の家族として別の人に数える
    if (linked && !combined && !previous.pending && !previous.plain) key = `${previous.key}${connector}${key}`;
    if (linked && combined) {
      if (previous.plain) {
        previous.plain = false;
        delete previous.replacement;
        previous.key = source.slice(previous.start, previous.end);
        previous.shown = '';
        previous.inlawPrefix = false;
      }
      previous.pending = false;
      previous.words = [...(previous.words || []), { word: item.word, key: item.key, start: match.index, end }];
      previous.category = combined;
      previous.key = `${previous.key}${connector}${key}`;
      // 前の配偶者の家族(「元夫の母」「長女の元夫」)は、前・元を残す(離婚で姻族の関係が終わるため)。ほかの字(亡・義)は句の関係と合わないので消す
      const keep = ['前', '元', '後', '前の', '元の'];
      previous.shown = combined !== 'inlaw' ? '' : keep.includes(previous.shown) ? previous.shown : (keep.includes(shown) ? shown : '');
      previous.rawCategory = combined;
      previous.end = end;
      previous.surface = source.slice(previous.start, end);
      continue;
    }
    if (item.type === 'compound') {
      // 語ごとの置き換えでは、続柄の「の」の後ろの「嫁」「婿」(「〔子1〕の嫁」)をそれだけで姻族の語として置き換える
      if (options.words) {
        if (previous && !previous.pending && CONNECTORS.includes(connector) && (!previous.plain || previous.category)) {
          operations.push({ start, end, kind: 'kinship', category, rawCategory: category, key, shown: '', inlawPrefix: false, surface: source.slice(start, end),
            words: [{ word: item.word, key: item.key, start, end }] });
        }
        continue;
      }
      // 単独の「嫁」「婿」は置き換えないが、「嫁の母」の句の頭にはなる(つながらなければ最後に捨てる)
      if (!(before && KANJI.test(before.slice(-1)))) operations.push({ start, end, kind: 'kinship', category, key, shown: '', inlawPrefix: true, pending: true, surface: source.slice(start, end), words: [{ word: item.word, key: item.key, start, end }] });
      continue;
    }
    if (item.type === 'plain') {
      operations.push({ start, end, replacement: item.replacement, kind: 'kinship', plain: true, category: item.category });
      continue;
    }
    operations.push({ start, end, kind: 'kinship', category, rawCategory: item.category, key, shown, inlawPrefix, surface: source.slice(start, end),
      words: [{ word: item.word, key: item.key, start: match.index, end }] });
  }
  return operations.filter((operation) => !operation.pending);
}

module.exports = { CATEGORY_LABELS, PREFIX_KEYS, collectKinshipOperations };
