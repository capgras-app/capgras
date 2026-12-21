'use strict';

// 置き換えの計画: 表紙から読んだ実値(氏名・医療機関名・イニシャル・日付)を、本文の書き方の揺れごと探す正規表現にする

const NAME_SEPARATOR = /[\s　・･.．,，、]+/;
// 実値の照合で無視する区切り(行内の空白・ゼロ幅文字)。表紙「東京病院」に対し本文「東　京病院」
// 「東京(ゼロ幅空白)病院」と書かれても一致させる。改行は含めない(行をまたいで無関係な
// 文字列を伏せ字にしないため)。NFKC で普通の空白になる幅の違う空白(U+2000〜U+200A など)も含める
// (送信直前の検査は NFKC の文にも当てるので、含めないと、伏せずに検査だけが当たって送信が止まる)。
const SEPARATOR_CHARS = [0x20, 0x09, 0x00a0, 0x3000,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f,
  0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map((code) => String.fromCodePoint(code)).join('');
const SEPARATOR_CLASS = `[${SEPARATOR_CHARS}]*`;
const SEPARATOR_CHAR = new RegExp(`[${SEPARATOR_CHARS}]`, 'u');
// これより長い実値は表記ゆれ照合をせず文字どおりに扱う(巨大な正規表現の生成を避ける)
const MAX_PATTERN_VALUE_LENGTH = 200;
// 全角カタカナ → 半角カタカナ表記(濁点・半濁点は2文字)。NFKC の逆引きとして作る。
const HALFWIDTH_KATAKANA = (() => {
  const map = new Map();
  const add = (half) => {
    const full = half.normalize('NFKC');
    if ([...full].length === 1 && full !== half && !map.has(full)) map.set(full, half);
  };
  for (let code = 0xff66; code <= 0xff9d; code += 1) {
    const base = String.fromCodePoint(code);
    add(`${base}${String.fromCodePoint(0xff9e)}`);
    add(`${base}${String.fromCodePoint(0xff9f)}`);
    add(base);
  }
  return map;
})();
const ASCII_WORD_CHARS = 'A-Za-z0-9Ａ-Ｚａ-ｚ０-９';
// 漢字・カタカナの字の範囲(本文の候補の検出 candidates.js と共用)
const KANJI = '一-龠々〆ヶ';
const KATAKANA = 'ァ-ヴー';

// 氏名の部分(姓・名)。区切りがあればそれで分け、無ければ漢字だけの3〜5文字の氏名について
// 先頭2〜3文字(姓の候補)と末尾2文字(名の候補)を加える。区切りの無い「山田太郎」に対し、
// 本文で「山田が同席」と姓だけ書かれる場合に備える(余分に伏せても unmask で戻る)。
function nameParts(value) {
  const parts = new Set(String(value).split(NAME_SEPARATOR).filter((part) => part.length >= 2));
  const compact = String(value).replace(NAME_SEPARATOR, '');
  if (parts.size <= 1 && /^[一-龠々〆ヶ]{3,5}$/.test(compact)) {
    parts.add(compact.slice(0, 2));
    if (compact.length >= 5) parts.add(compact.slice(0, 3));
    parts.add(compact.slice(-2));
  }
  return [...parts];
}

const INSTITUTION_KINDS = new Set(['institution', 'transfer_institution']);
// 長いものを先に並べる(「独立行政法人国立病院機構」を「独立行政法人」だけ外して「国立」を設置者の頭と見誤らないため)
const LEGAL_ENTITY_PREFIX = /^(?:独立行政法人国立病院機構|国立病院機構|社会福祉法人恩賜財団|恩賜財団|(?:社会|特定)?医療法人(?:社団|財団)?|(?:一般|公益)(?:社団|財団)法人|社会福祉法人|地方独立行政法人|独立行政法人|国立研究開発法人|国立大学法人|公立大学法人|学校法人|宗教法人|株式会社|有限会社|国家公務員共済組合連合会|日本赤十字社|国立健康危機管理研究機構|[^\s　]{0,8}?[都道府県市]立病院機構|社団医療法人|社団法人|財団法人)/;
// 設置者を表す頭(「ひかり県立」「東京都立」「市立」「国立」)。8字までの地名と「〇立」だけを外す。
// 大学の名(「〇〇県立医科大学」「〇〇市立大学」「〇〇県立看護大学」)は設置者の頭も名の一部なので外さない
const FOUNDER_PREFIX = /^(?:[^\s　]{0,8}?[都道府県市区町村]立|[^\s　]{0,14}?(?:組合|連合|医師会|企業団)立|国立|公立|私立)(?=[^\s　])(?![^\s　]{0,8}?大学|病院機構)/;
// 医療機関の名によく入る一般の語。短い名からこれらを除いて何も残らなければ、短い名は一般の語だけとみなす
// (「第一病院」「メンタルクリニック」「医学部附属病院」を足すと、別の病院の名の一部を伏せてしまうため)
const GENERIC_INSTITUTION_WORDS = ['リハビリテーション', 'クリニック', 'ホスピタル', 'メンタル', 'センター', '心療内科', '精神科', '医学部', '研究所',
  '急性期', '赤十字', 'こころの', 'こども', '子ども', '附属', '付属', '大学', '医療', '病院', '医院', '診療所', '総合', '中央', '市民', '記念', '療養',
  '精神', '神経', '分院', '本院', '厚生', '療育', '保健', '福祉', '小児', '駅前', '第一', '第二', '第三', '救急', '地域', '看護', '歯科', '周産期',
  '感染症', '循環器', '脳神経', '心臓', 'がん', '高度', '基幹', '災害', '発達', '児童', '思春期', '老年', '認知症', '依存症', '労災', '診療'];
// 一般の語を除いた残りがこの1字だけでも一般の語とみなす(「東病院」「新病院」)。名前の中の1字(「南光」「墨東」)は除かない
const GENERIC_INSTITUTION_CHARS = new Set(['東', '西', '南', '北', '新']);
function isGenericInstitutionName(compact) {
  // 長音記号(ー)は「センター」のような語の一部なので除かない
  let rest = compact.replace(/[・･、,.\-－‐()（）]/g, '');
  for (const word of GENERIC_INSTITUTION_WORDS) rest = rest.split(word).join('');
  return !rest || GENERIC_INSTITUTION_CHARS.has(rest);
}

// 短い名の照合。前に漢字・カタカナ・英数字が続く所(別の病院の名の後ろ半分)には一致させない。
// ただし表紙で外した頭(の後ろの2字以上。「ひかり県立」なら「県立」も)に続けて書いた形は伏せる。
// 「共立若葉病院」のように表紙に無い頭は、別の病院として実名候補に残す
function institutionShortNamePattern(value, removed) {
  const base = valuePattern(value);
  const tails = new Set();
  // 表紙の書き方と NFKC の書き方の両方から作る(表紙が全角英字・半角カナでも、本文の別の書き方を同じとみなす)
  for (const piece of removed) for (const form of new Set([piece, piece.normalize('NFKC')])) {
    const chars = [...form.replace(/[\s　]+/g, '')].filter((char) => !SEPARATOR_CHAR.test(char));
    // 頭の後ろの2字以上は、どれも最後の2字で終わるので、最後の2字だけを見れば足りる(全部を並べると、長い法人の名で照合が重くなる)
    if (chars.length >= 2) tails.add(chars.slice(-2).join(''));
  }
  // 頭も本文と表紙で全角・半角・半角カナを書き分けても同じとみなす(送信直前の検査は NFKC の文にも当てるため)
  // 頭の字の間の空白・ゼロ幅文字も、実値と同じく無視する(「県 立」と書いただけで、短い名を伏せ損ねないため)
  const allowed = [...tails].map((tail) => [...tail].map(charClass).join(SEPARATOR_CLASS));
  // 半角カナの濁点(ﾞ・ﾟ)は NFKC で結合の濁点になるので、それも前の字に含める
  const before = `(?:(?<![${KANJI}${KATAKANA}ｦ-ﾟ゙-゜${ASCII_WORD_CHARS}])${allowed.length ? `|(?<=${allowed.join('|')})` : ''})`;
  return new RegExp(`${before}(?:${base.source})`, base.flags);
}

// 医療機関名から、法人格・「〇〇会」「〇〇機構」(空白で区切ったもの)・設置者の頭を除いた短い名と、外した頭の一覧。
// 除く物がなければ null。名前の残りが一般の語だけ・2字以下なら、別の病院や一般の文を伏せるので足さない
function institutionShortName(value) {
  const whole = String(value).trim();
  let core = whole;
  /** @type {string[]} */
  const removed = [];
  const strip = (pattern) => {
    const next = core.replace(pattern, '');
    if (next !== core) removed.push(core.slice(0, core.length - next.length));
    core = next;
  };
  let previous;
  do {
    previous = core;
    strip(LEGAL_ENTITY_PREFIX);
    if (core !== previous) {
      strip(/^[\s　]+/);
      // 法人格の直後は法人の名。空白で区切ったら最初の区切りまで(「学校法人〇〇大学　〇〇大学病院」)、
      // 区切らなければ「〇〇会」まで(「医療法人和合会和合病院」)を外す
      const before = core;
      strip(/^[^\s　]+[\s　]+(?=[^\s　])/);
      if (core === before) strip(/^[^\s　]+?会(?=[^\s　]{3,})/);
    }
    strip(/^[^\s　]*(?:会|機構)[\s　]+(?=[^\s　])/);
    strip(FOUNDER_PREFIX);
  } while (core !== previous);
  const compact = core.replace(/[\s　]+/g, '');
  if (core === whole || compact.length < 3 || isGenericInstitutionName(compact)) return null;
  return { short: core, removed };
}

// 実値1件を、表記ゆれを許容する正規表現にする。
// - 文字の間の行内空白・ゼロ幅文字を無視する
// - 英数字は半角・全角・大文字小文字、カタカナは全角・半角を同一視する(NFKC相当)
// - 英数字だけの値(イニシャル等)は、より長い英単語・規則IDの一部には一致させない
// 置換・位置計算は元の文字列上で行うため、元テキストを正規化して照合する方式は採らない。
function valuePattern(value) {
  const normalized = String(value).normalize('NFKC');
  if (normalized.length > MAX_PATTERN_VALUE_LENGTH) return new RegExp(escapeRegExp(String(value)), 'gu');
  const chars = [...normalized].filter((char) => !SEPARATOR_CHAR.test(char));
  if (!chars.length) return new RegExp(escapeRegExp(String(value)), 'gu');
  // 正規化した表記に加え、互換漢字を含む元の表記にも必ず一致させる。
  const normalizedSource = chars.map(charClass).join(SEPARATOR_CLASS);
  const originalSource = [...String(value)].filter((char) => !SEPARATOR_CHAR.test(char)).map(charClass).join(SEPARATOR_CLASS);
  const source = normalizedSource === originalSource ? normalizedSource : '(?:' + normalizedSource + '|' + originalSource + ')';
  const asciiOnly = chars.every((char) => /** @type {number} */ (char.codePointAt(0)) < 0x80);
  return new RegExp(asciiOnly ? `(?<![${ASCII_WORD_CHARS}])${source}(?![${ASCII_WORD_CHARS}])` : source, 'gu');
}

// 患者イニシャル(英字を区切ったもの)は、区切りの字を問わずに照合する(表紙「K．S」に対し本文「K・S」「K、S」
// 「K S」「K.S.」)。表紙が区切った所には本文にも区切りを1字以上求め、表紙が続けて書いた所(「Ch．K」の Ch)は続けて書いた
// 形だけにする(区切りのない「KS」は、患者が「C．T」のとき「頭部CT」を伏せるように、医療の略語と見分けられないため)。
// 表紙がまったく区切らない「KS」なら、本文の区切りのない形も区切った形も伏せる。
// 前後に英数字が続く所(「OK・S」「KSS」)と、点・中黒・ハイフン・スラッシュを挟んで英字が続く所(「K.S.A」「T.K.S」
// 「m-ECT」「AD/HD」)には一致させない。ただし敬称の後ろ(「Mr.K.S」「Dr.K.S」)は伏せる。
// 区切りの字は行内の空白・ゼロ幅文字・ピリオド・句点・中黒・読点・カンマ・ハイフンと、NFKC でそれらだけになる字
// (送信直前の検査は NFKC の文にも当てるため、伏せずに検査だけが当たって送信が止まらないように、手で並べずに集める)。
// 改行はまたがない。スラッシュは表紙がスラッシュで区切ったときだけ(「s/o」「h/o」「F/U」「R/O」のような略語を伏せないため)
// U+1680 は NFKC で空白にならないが、行内の空白(\s)に入るので足す
const INITIAL_BASE_SPACES = ' \t 　';
const INITIAL_BASE_POINTS = '.。・･·‧-‐−–—―ー';
const INITIAL_BASE_COMMAS = '、,';
function charsNormalizingTo(base) {
  const allowed = new Set([...base]);
  const found = new Set(allowed);
  for (let code = 0x80; code <= 0xffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCharCode(code);
    const normalized = char.normalize('NFKC');
    if (normalized && [...normalized].every((part) => allowed.has(part))) found.add(char);
  }
  return [...found].map(escapeClassChar).join('');
}
// 集めるのに時間がかかるので、患者イニシャルを初めて伏せるときに1回だけ作る
/** @type {{gap: string, dots: string, title: string} | null} */
let initialChars = null;
function initialCharClasses() {
  if (!initialChars) {
    const spaces = charsNormalizingTo(INITIAL_BASE_SPACES) + '\\u200b\\u200c\\u200d\\u2060\\ufeff';
    const points = charsNormalizingTo(INITIAL_BASE_POINTS);
    // dots: 前後に挟まると別の英字の並びの続き(「T.K.S」「m-ECT」「AD/HD」)とみなす字
    // title: 敬称と点(「Mr.」「Ｄｒ．」「Dr﹒」)。後ろのイニシャルは別の英字の並びの続きではない。
    // 全角の英字と NFKC で点になる字も含める(送信直前の検査は NFKC の文にも当てるため)
    const word = (letters) => [...letters].map((char) => `[${char}${char.toUpperCase()}${String.fromCodePoint(/** @type {number} */ (char.codePointAt(0)) + 0xfee0)}${String.fromCodePoint(/** @type {number} */ (char.toUpperCase().codePointAt(0)) + 0xfee0)}]`).join('');
    const title = `(?<![${ASCII_LETTERS}])(?:${['mrs', 'mr', 'ms', 'mx', 'drs', 'dr', 'prof'].map(word).join('|')})[${charsNormalizingTo('.')}]+`;
    initialChars = { gap: `${spaces}${points}${charsNormalizingTo(INITIAL_BASE_COMMAS)}`, dots: `[${points}${charsNormalizingTo('/')}]`, title };
  }
  return initialChars;
}
const ASCII_LETTERS = 'A-Za-zＡ-Ｚａ-ｚ';
function initialPattern(value) {
  const normalized = String(value).normalize('NFKC').trim();
  // 英字の間には区切りが必ず1つ要り、同じ文字列の分け方が1通りなので、長い値でも照合は重くならない
  // nosemgrep: rules.javascript.lang.security.audit.detect-redos
  if (!/^[A-Za-z]+(?:[^\S\n\r]*[.。・、,/\-·‧][^\S\n\r]*[A-Za-z]+|[^\S\n\r]+[A-Za-z]+)*[.。]?$/.test(normalized)) return valuePattern(value);
  const groups = normalized.replace(/[.。]$/, '').split(/[^A-Za-z]+/).filter(Boolean);
  const letterCount = groups.join('').length;
  if (letterCount < 2 || letterCount > 4) return valuePattern(value);
  const { gap: gapChars, dots: INITIAL_DOTS, title: INITIAL_TITLE } = initialCharClasses();
  const gap = `[${gapChars}${normalized.includes('/') ? '/／' : ''}]`;
  const group = (letters) => [...letters].map(charClass).join('');
  // 表紙がまったく区切らない「MG」「ECT」は、大文字・小文字も表紙のとおりにだけ一致させる(「10 mg」を伏せないため)
  const sameCase = (char) => `[${char}${String.fromCodePoint(/** @type {number} */ (char.codePointAt(0)) + 0xfee0)}]`;
  const source = groups.length === 1
    ? [...groups[0]].map(sameCase).join(`${gap}*`)
    : groups.map(group).join(`${gap}+`);
  // 点は続けて書いても(「A…K.S」は NFKC で「A...K.S」)同じとみなし、元の文と NFKC の文で一致が変わらないようにする
  const before = `(?<![${ASCII_WORD_CHARS}])(?:(?<=${INITIAL_TITLE})|(?<![${ASCII_LETTERS}]${INITIAL_DOTS}+))`;
  return new RegExp(`${before}${source}[.．]?(?![${ASCII_WORD_CHARS}]|${INITIAL_DOTS}+[${ASCII_LETTERS}])`, 'gu');
}

// 生年月日は年・月・日の数値で照合し、区切り(年月日 / . -)・ゼロ埋め・全角半角の違いを同一視する。
function datePattern(value) {
  const match = String(value).normalize('NFKC').match(/^(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*日?$/);
  if (!match) return valuePattern(value);
  const digits = (number) => [...String(Number(number))].map(charClass).join('');
  const zero = charClass('0');
  const gap = `[${SEPARATOR_CHARS}]*`;
  const separator = (kanji) => `${gap}(?:${kanji}|[/.\\-／．－‐ー−])${gap}`;
  const source = `${[...match[1]].map(charClass).join('')}${separator('年')}${zero}*${digits(match[2])}${separator('月')}${zero}*${digits(match[3])}(?:${gap}日)?`;
  return new RegExp(`(?<![${ASCII_WORD_CHARS}])${source}(?![${ASCII_WORD_CHARS}])`, 'gu');
}

function charClass(char) {
  const variants = new Set([char]);
  if (/^[A-Za-z]$/.test(char)) { variants.add(char.toUpperCase()); variants.add(char.toLowerCase()); }
  for (const variant of [...variants]) {
    const code = variant.codePointAt(0);
    if (code >= 0x21 && code <= 0x7e) variants.add(String.fromCodePoint(code + 0xfee0)); // 全角英数記号
  }
  if (char === '.') variants.add('。'); // イニシャルの「A。B」
  if (char === '-') { variants.add('ー'); variants.add('―'); variants.add('‐'); variants.add('−'); }
  const half = HALFWIDTH_KATAKANA.get(char);
  const singles = [...variants];
  const single = singles.length === 1 ? escapeRegExp(singles[0]) : `[${singles.map(escapeClassChar).join('')}]`;
  // 半角カタカナは濁点付きが2文字になるため、文字クラスではなく選択で表す
  return half ? `(?:${single}|${escapeRegExp(half)})` : single;
}

// u フラグ付きで使うため、文字クラスの外で不要な \- などのエスケープは付けない(構文エラーになる)
function escapeRegExp(value) { return String(value).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); }
function escapeClassChar(value) { return String(value).replace(/[\]\\^-]/g, '\\$&'); }

module.exports = { INSTITUTION_KINDS, KANJI, KATAKANA, datePattern, escapeRegExp, initialPattern, institutionShortName, institutionShortNamePattern, nameParts, valuePattern };
