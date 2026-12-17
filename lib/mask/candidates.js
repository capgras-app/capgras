'use strict';

// 個人情報の候補の検出: 表紙で読めない実名らしい語(本文の氏名・施設名・学校・勤め先・地名)を探す。
const { findListedFacilities } = require('./facilitylist');
const { KANJI, KATAKANA } = require('./patterns');
// 見つかった候補は送る前に止める理由になる(buildMask の unresolved)

function collectReportText(report) {
  const values = [report.document?.text];
  for (const paragraph of report.document?.paragraphs || []) values.push(paragraph.text);
  for (const field of Object.values(report.cover || {})) values.push(field?.raw, field?.value);
  for (const section of Object.values(report.body?.sections || {})) values.push(section?.physician_text, section?.text);
  return values.filter((value) => typeof value === 'string' && value).join('\n');
}

function extractDob(patientField) {
  // 「生年月日（西暦）YYYY年M月D日」等。伏せ字(●年)なら値は取れない。
  // 全角数字・スラッシュ区切り・和暦でも拾えるよう NFKC 正規化してから探す。
  // 置換は valuePattern が全角・半角を同一視するため、正規化後の文字列を実値にしてよい。
  const raw = String(patientField.raw || '').normalize('NFKC');
  const results = [];
  const marker = raw.indexOf('生年月日');
  const scope = marker >= 0 ? raw.slice(marker) : raw;
  const patterns = [
    /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g,
    /(\d{4})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{1,2})(?!\d)/g,
    /(?:昭和|平成|令和|大正)\s*(?:\d{1,2}|元)\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/g,
  ];
  for (const pattern of patterns) for (const m of scope.matchAll(pattern)) results.push(m[0].trim());
  return results;
}

// 実名・施設名・地名・連絡先らしき表現をヒューリスティック検出する(R5)。
// ケースレポートでは他者は続柄(母・弟)や固有名詞 A/B/C/D で匿名化される想定のため、
// それらに当てはまらない表現を候補として返し、AI送信前に利用者の確認を求める(fail-closed)。
// 対象は医師が入力した全範囲(表紙・関係法規の自由記載・表・本文)で、既知の実値を伏せた後の文字列。
// 様式の段落に対応したうえで書き換えた段落は、記入の字だけでなく段落の全文でも探す。医師の文の先頭が消した様式の行と
// そろうと、そろった字が記入から外れて氏名と敬称が分かれ(「川口さん」が「川」「さん」に)、記入の字だけでは見つからないため
function detectBodyNameCandidates(report, maskedEntries, mask = (text) => text) {
  const physicianText = report.diff?.physicianText
    || Object.values(report.body?.sections || {}).map((s) => s.physician_text || '').join('\n');
  return detectPiiCandidates(mask([physicianText, ...rewrittenTemplateParagraphs(report)].join('\n')), maskedEntries.map((entry) => entry.value));
}

// 本文の表のセル(関係法規の答えの欄など)も同じに扱う(様式の文が「日」で終わるセルに「母の春日さんが同意した。」と
// 書き足すと、様式の「日」が「春日」の「日」に当たって氏名が分かれる)。表紙の表のセルは、欄ごとに記入の範囲を決めて
// 伏せるので含めない(様式の見出しの文が候補に出ないため)
function rewrittenTemplateParagraphs(report) {
  const texts = new Map((report.document?.paragraphs || []).filter((paragraph) => !paragraph.parentCellId).map((paragraph) => [paragraph.id, paragraph.text]));
  for (const table of report.document?.tables || []) for (const row of table.rows || []) for (const cell of row.cells || []) texts.set(cell.id, cell.text);
  const coverTemplateIds = new Set((report.diff?.blank?.tables?.[0]?.rows || []).flatMap((row) => row.cells).map((cell) => cell.id));
  return (report.diff?.entries || [])
    .filter((entry) => (entry.type === 'paragraph' || entry.type === 'cell') && !coverTemplateIds.has(entry.template_internal_id))
    .filter((entry) => entry.template_internal_id && (entry.inserted_ranges || []).some((range) => String(range.text || '').trim()))
    .map((entry) => texts.get(entry.internal_id))
    .filter((text) => typeof text === 'string' && text);
}

// 氏名の後ろに付く敬称・職名。長いものを先に並べる(「看護師長」を「師長」より優先)。
// 「氏」は「氏名」の一部を拾わないよう後ろに「名」が続く場合を除く。
const NAME_SUFFIXES = ['看護師長', '看護師', '指導医', '主治医', '担当医', '医師', '先生', '師長', '院長', '部長', '課長', '係長', 'さん', 'ちゃん', '様', '氏(?!名)', '君'];
// 敬称の前に来ても人名ではない語(役職・続柄・部署など)。
const GENERIC_NAME_WORDS = new Set([
  '担当', '主治', '指定', '精神', '当該', '外来', '入院', '前', '主', '病棟', '研修', '上級', '指導', '当直', '救急', '専門', '産業',
  '常勤', '非常勤', '前医', '近医', '当院', '他院', '精神科', '内科', '外科', '心療内科', '神経内科', '小児科', '看護', '保健', '病院',
  '作業療法', '理学療法', '薬剤', '臨床心理', '心理', '相談', '生活', '支援', '福祉', '地域', '訪問', '介護', '施設', '職員', '店員',
  '業者', '患者', '本人', '家族', '同僚', '上司', '友人', '知人', '担任', '教頭', '校長', '社長', '店長', '叔母', '伯母', '叔父', '伯父',
  '祖母', '祖父', '義母', '義父', '実母', '実父', '養母', '養父', '継母', '継父', '息子', '兄弟', '姉妹', '夫婦', '両親', '母親', '父親',
  '営業', '総務', '経理', '人事', '製造', '技術', '開発', '企画', '管理', '生産', '品質', '販売', '業務', '事業', '本部', '支店', '工場',
  '退院後生活環境相談', '精神保健福祉', '特定', '主治医等', '指定医', '保健指定医', '健指定医', '申請者', '担当看護', '受け持ち', '受持', '男性', '女性', '高齢', '年配',
]);
const GENERIC_KATAKANA_WORDS = new Set(['ヘルパー', 'ケアマネ', 'ケアマネジャー', 'ケアマネージャー', 'ナース', 'ワーカー', 'ドクター', 'スタッフ', 'マネージャー', 'ママ', 'パパ', 'オーナー', 'カウンセラー', 'セラピスト', 'ソーシャルワーカー']);
// 医療機関名の前に来ても固有名ではない語。前後から繰り返し取り除き、何も残らなければ一般名詞とみなす。
const GENERIC_FACILITY_WORDS = [
  '認知症疾患', '耳鼻咽喉科', '脳神経外科', '産婦人科', '整形外科', '心療内科', '神経内科', '精神科救急', '応急入院指定', '精神科',
  '紹介元', '紹介先', '転院先', '入院先', '搬送先', 'かかりつけ', '総合', '大学', '単科', '精神', '一般', '公立', '私立', '国立', '県立',
  '市立', '町立', '村立', '都立', '府立', '道立', '区立', '民間', '地域', '救急', '専門', '協力', '連携', '紹介', '前医', '近医', '身体科',
  '内科', '外科', '小児科', '歯科', '眼科', '皮膚科', '耳鼻科', '療養型', '療養', '回復期', '急性期', '慢性期', '認知症', '老人', '高齢者',
  '子ども', '小児', '児童', '女性', '他科', '地元', '都内', '県内', '市内', '区内', '近隣', '隣県', '遠方', '基幹', '拠点', '指定', '措置',
  '婦人科', '泌尿器科', '消化器科', '胃腸科', '肛門科', '精神神経科', '神経科', 'レディース', 'レディス', 'ウィメンズ',
  '有床', '無床', 'メンタル', '病院', '当院', '前院', '他院', '自院', '同院', '当', '前', '他', '同', '近', '別', '某', '各', '複数', '数',
].sort((a, b) => b.length - a.length);
// 広い形(ひらがなの名・診療科で終わる名)でだけ足す一般の語。5つの語の形(「都立神経病院」「循環器病院」)には当てない
const GENERIC_FACILITY_WORDS_WIDE = [...GENERIC_FACILITY_WORDS,
  // 診療科で終わる名の前に来る診療科・臓器の語(「消化器内科」「一般内科」「美容外科」は施設名でない)
  '消化器', '循環器', '呼吸器', '脳神経', '神経', '心臓血管', '心臓', '血管', '形成', '美容', '乳腺', '肛門', '胃腸', '腎臓', '泌尿器', '糖尿病', '代謝',
  '内分泌', '血液', '腫瘍', '感染症', 'リウマチ', 'アレルギー', '膠原病', '老年', '漢方', '総合診療', '救命救急', '麻酔', '放射線', 'リハビリテーション',
  '整形', '心療', '婦人', '産科', '耳鼻咽喉', '口腔', '矯正', '外来', '病棟', '医療', '診療', '精神神経', '小児精神', '児童精神', '思春期',
  '一般病院', '総合病院', '大学病院', '精神病院', '精神科病院', '単科病院',
  // 診療科の語の頭(「産婦人科」を「産」+「婦人科」、「脳外科」を「脳」+「外科」と読んだとき)
  '産', '脳', '手', '肝臓', '脊椎', '緩和ケア', '皮膚', '院内', 'こども',
  // 時・受診のしかたの語(「現在神経科」「以前内科」「初診病院」)
  '現在', '以前', '当時', '今回', '前回', '初診', '再診', '入院', '通院', '受診', '併診', '定期', '継続', '一時', '同時', '同日', '翌日', '後日',
].sort((a, b) => b.length - a.length);
const PREFECTURES = ['北海道', '東京都', '京都府', '大阪府', ...'青森 岩手 宮城 秋田 山形 福島 茨城 栃木 群馬 埼玉 千葉 神奈川 新潟 富山 石川 福井 山梨 長野 岐阜 静岡 愛知 三重 滋賀 兵庫 奈良 和歌山 鳥取 島根 岡山 広島 山口 徳島 香川 愛媛 高知 福岡 佐賀 長崎 熊本 大分 宮崎 鹿児島 沖縄'.split(' ').map((name) => `${name}県`)];
const GENERIC_CITY_WORDS = new Set(['都', '大都', '政令', '中核', '特例', '指定', '同', '当', '本', '他', '各', '近隣', '卸売', '地方', '新', '旧']);

// 個人情報の見出しと、その後ろの値。見出しは表記ゆれ(「指定医No.」「署名」など)を含め、区切りは
// 「：」「:」か括弧閉じ(「（自筆署名）」の後ろ)。値は伏せ字・空白・句読点の手前まで。
// 見出しの文字の間の空白(「氏 名」)、括弧の後ろのコロン(「（自筆署名）：」)も許す。
// 比べる文字列は detectPiiCandidates で NFKC にそろえてある(全角の「：）Ｎｏ」も半角になる)。
const PERSONAL_LABELS = ['自筆署名', '氏名', '署名', '指定医番号', '指定医No.', '指定医NO.', '指定医No', '指定医NO', '医籍番号', '病院名', '医療機関名', '施設名', '所在地', '住所', 'イニシャル'];
const SPACED_LABEL = `(?:${PERSONAL_LABELS.map((label) => [...label].map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\S\\n]*')).join('|')})`;
const LABEL_SEPARATOR = '[^\\S\\n]*(?:\\)[^\\S\\n]*:?|:)[^\\S\\n]*';
// 値は括弧で囲んで書かれることがある(「指定医番号：（987654321）」)。括弧は値から外して判定する。
const LABELED_VALUE_PATTERN = new RegExp(`(${SPACED_LABEL}${LABEL_SEPARATOR})(\\(?[^\\n〔、。,:()]{0,20}\\)?)`, 'g');
const LINE_STARTS_WITH_LABEL = new RegExp(`^[^\\S\\n]*[(]?[^\\S\\n]*${SPACED_LABEL}`);
// 次の行が番号で始まる(「①確認事項」「１．確認事項」「(2)…」)。丸数字は NFKC で「1」になるので、正規化の前の行で見る。
// 数字だけの値(指定医番号の「987654321」)は番号とみなさない。
const RAW_LINE_STARTS_WITH_NUMBER = /^[\s　]*[①-⑳❶-❿]/u;
const LINE_STARTS_WITH_NUMBER = /^\s*(?:\d{1,2}\s*[.、)]|\(\s*\d{1,2}\s*\))/;
// 0〜20字のどれにも一致するので、match は必ず結果を返す
const bareLabeledValue = (text) => /** @type {RegExpMatchArray} */ (String(text).trim().replace(/^\(\s*/, '').match(/^[^\n〔、。,:()]{0,20}/))[0].trim();
// 見出しの後ろに来ても個人情報ではない語
const GENERIC_LABELED_VALUES = new Set(['なし', '無し', '無', '有', '不明', '未記入', '空欄', '該当なし', '同上', '上記', '別紙', '省略',
  '自宅', '実家', '自室', '施設', '当院', '他院', '病院', '-', '－', '—', '―', '・', '/', '／']);
// 匿名化済みの書き方(「〇〇県」「A病院」「○○市」など)
const ANONYMIZED_VALUE = /^(?:[〇○◯●◎×✕＊*]+|[A-ZＡ-Ｚ])(?:都|道|府|県|市|区|町|村|郡|病院|クリニック|医院|診療所|医療センター|施設)?$/;
function isGenericLabeledValue(value) {
  return !value || GENERIC_LABELED_VALUES.has(value) || ANONYMIZED_VALUE.test(value);
}

// 「署名：架空太郎」のように見出しの後ろに書かれた値。見出しの行に値がなければ、すぐ次の1行を値とみる
// (「署名：」と「架空太郎」を別の段落に書いた場合。次の行が別の見出しや番号で始まるときは見ない)。
// 次の行の値は先頭の語で切らずに行の値全体で判定する(「A Smith」を「A」に切ると匿名化済みに見えるため)。
// rawLines は正規化の前の行(text と同じ行数)。
function labeledValues(text, rawLines = String(text).split('\n')) {
  const results = [];
  const lines = String(text).split('\n');
  lines.forEach((line, index) => {
    for (const m of line.matchAll(LABELED_VALUE_PATTERN)) {
      let value = bareLabeledValue(m[2]);
      let shown = m[0].trim();
      if (!value && m.index + m[0].length >= line.trimEnd().length) {
        const next = lines[index + 1];
        const startsWithNumber = RAW_LINE_STARTS_WITH_NUMBER.test(rawLines[index + 1] || '') || LINE_STARTS_WITH_NUMBER.test(next || '');
        if (next !== undefined && next.trim() && !LINE_STARTS_WITH_LABEL.test(next) && !startsWithNumber) {
          value = bareLabeledValue(next);
          shown = `${shown} ${value}`;
        }
      }
      if (!isGenericLabeledValue(value)) results.push(shown);
    }
  });
  return results;
}

function detectPiiCandidates(rawText, knownValues = []) {
  // 伏せ字トークン〔…〕の中の語(「指導医氏名」等)を拾わないよう、先に空のトークンへ置き換える
  // 行ごとに置き換えて、正規化の前後で行がずれないようにする(見出しの次の行を見るときに前の行と比べるため)
  const rawLines = String(rawText || '').split('\n');
  const text = rawLines.map((line) => line.normalize('NFKC').replace(/〔[^〔〕]*〕/g, '〔〕')).join('\n');
  const known = new Set(knownValues.map((value) => String(value).normalize('NFKC')));
  const candidates = new Map();
  const add = (value, reason) => {
    const key = String(value).trim();
    if (key && !candidates.has(key)) candidates.set(key, { text: key, reason });
  };

  const suffixes = NAME_SUFFIXES.join('|');
  for (const m of text.matchAll(new RegExp(`([${KANJI}]{2,4})(${suffixes})`, 'g'))) {
    if (!GENERIC_NAME_WORDS.has(m[1]) && !known.has(m[1])) add(m[0], '氏名+敬称の可能性');
  }
  for (const m of text.matchAll(new RegExp(`([${KATAKANA}]{2,10})(さん|ちゃん|様|氏|医師|先生)`, 'g'))) {
    if (!GENERIC_KATAKANA_WORDS.has(m[1])) add(m[0], '氏名+敬称の可能性');
  }
  for (const m of text.matchAll(/\b(?:Dr|DR|Mr|Mrs|Ms)\.?\s*([A-Z][A-Za-z]+)/g)) add(m[0], '氏名の可能性');
  for (const m of text.matchAll(new RegExp(`\\b([A-Z][a-z]{2,})\\s*(${suffixes})`, 'g'))) add(m[0], '氏名+敬称の可能性');
  for (const m of text.matchAll(new RegExp(`(?:PSW|MSW|CW|Ns|Dr|OT|PT)\\s*\\.?\\s*([${KANJI}]{2,4})(?![${KANJI}])`, 'g'))) {
    if (!GENERIC_NAME_WORDS.has(m[1])) add(m[0], '氏名の可能性');
  }

  // 「署名：架空太郎」「指定医番号：987654321」「（自筆署名）架空太郎」のように、個人情報の見出しの後ろに
  // 書かれた値。表紙の欄に正しく書かれた値は先に伏せ字(〔〕)になっているので拾わない。表紙の欄を消して
  // 記入を本文へ移した場合や、本文に見出し付きで書いた場合に、伏せられずに送られるのを防ぐ
  // (表紙が完全なレポートでも同じく素通りしていた)。
  for (const shown of labeledValues(text, rawLines)) add(shown, '見出し付きの個人情報の可能性');

  // 漢字・カタカナ・英数字の名と5つの語の形(「青葉病院医師より」「望月病院」も拾う)。下の広い形はこれに足すだけ
  for (const m of text.matchAll(new RegExp(`([${KANJI}${KATAKANA}A-Za-z0-9]{1,12})(病院|クリニック|医院|診療所|医療センター)`, 'g'))) {
    if (!isGenericFacilityPrefix(m[1])) add(m[0], '医療機関名の可能性');
  }
  // ひらがなの名・診療科で終わる名(「さくら病院」「ふるや内科」「かまたこころのクリニック」)
  for (const m of text.matchAll(FACILITY_PATTERN)) {
    if (DEPARTMENT_SUFFIXES.has(m[3]) && /^(?:的|系|学|領域|疾患|治療|病棟|医(?!院|療センター))/u.test(text.slice(/** @type {number} */ (m.index) + m[0].length))) continue;
    const name = facilityNamePart(m[1]);
    // 「・」はカタカナの名と「クリニック」などの間のもの(「メープル・クリニック」)だけを名に含める
    if (name && !isGenericFacilityPrefix(name, GENERIC_FACILITY_WORDS_WIDE)) add(`${name}${m[2] || ''}${m[3]}`, '医療機関名の可能性');
  }
  // 全国の病院・診療所の正式な名の一覧と照らす(名の形から拾えない「あまのクリニック」なども、正式な名のとおりなら拾う)。
  // 同じ所を2度確かめさせないよう、上で拾った候補に含まれる名は足さず、一覧の名が上の施設名の候補を含むときは長い一覧の名1つにする
  // (「𠮷田医院」を、名の形からは「田医院」と拾う)
  // 短い候補は、一覧の名の中だけに出るときに限ってまとめる。別の所に単独で書かれていれば残す(まとめると、
  // 一覧の名が送らない節にだけあるとき、送る節の短い名が確かめられずに送られる)
  for (const name of findListedFacilities(text)) {
    const outside = text.split(name).join('\n');
    for (const [key, candidate] of candidates) {
      if (candidate.reason === '医療機関名の可能性' && key !== name && name.includes(key) && !outside.includes(key)) candidates.delete(key);
    }
    // 一覧の名を含む長い候補があっても、その外にも書かれていれば足す
    const longer = [...candidates.keys()].filter((key) => key.includes(name));
    if (longer.includes(name)) continue;
    if (longer.reduce((rest, key) => rest.split(key).join('\n'), text).includes(name)) add(name, '医療機関名の可能性');
  }
  for (const prefecture of PREFECTURES) if (text.includes(prefecture)) add(prefecture, '地名の可能性');
  for (const m of text.matchAll(new RegExp(`([${KANJI}]{2,4})(市|郡)(?![場販況街井])`, 'g'))) {
    if (!GENERIC_CITY_WORDS.has(m[1])) add(m[0], '地名の可能性');
  }
  // 学校名・勤務先・区町村(ひらがなの名前「あおば高校」も)。前の文の語(「X-5年3月高校卒業」「当時高校」「卒業した高校」
  // 「地元の高校」)まで名前に含めないよう、namePart で名前の部分だけを取り出し、一般の語だけなら拾わない。
  // 名前の部分は短いほうから試す(「青葉中学校」を「青葉中」+「学校」でなく「青葉」+「中学校」と読むため)
  const named = (pattern, wordsFor, reason, extraCut = '') => {
    for (const m of text.matchAll(pattern)) {
      const name = namePart(m[1], extraCut);
      if (name && !isGenericPrefix(name, wordsFor(m[2]))) add(`${name}${m[2]}`, reason);
    }
  };
  named(new RegExp(`([${NAME_CHARS}]{1,12}?)(${SCHOOL_SUFFIXES.join('|')})(?!病院|附属病院|付属病院|医学部附属病院|医学部付属病院|医療センター|クリニック)`, 'g'),
    (suffix) => (suffix.endsWith('学校') ? [...GENERIC_SCHOOL_WORDS, ...SCHOOL_TYPE_WORDS] : GENERIC_SCHOOL_WORDS), '学校名の可能性');
  named(new RegExp(`([${NAME_CHARS}]{1,15}?)(${WORKPLACE_SUFFIXES.join('|')})(?!業|会社|関係|系|職|員|医|廃|マン|高校|高等|大学|現場|作業)`, 'g'), () => GENERIC_WORKPLACE_WORDS, '勤務先の可能性');
  // 会社の種類が前に付く形(NFKC で「㈱」「（株）」は「(株)」になる)。名前は後ろの文の始まりの手前まで
  for (const m of text.matchAll(new RegExp(`(株式会社|有限会社|合同会社|\\(株\\)|\\(有\\))[^\\S\\n]*([${NAME_CHARS}]{1,15})`, 'g'))) {
    const { name, rest } = companyName(m[2]);
    // 名前の後ろが「商事」など(「株式会社ひかり商事」)は、後ろに付く語の形で拾ってある
    if (!name || WORKPLACE_SUFFIXES.some((suffix) => rest.startsWith(suffix) || name.endsWith(suffix)) || isGenericPrefix(name, GENERIC_WORKPLACE_WORDS)) continue;
    add(`${m[1]}${name}`, '勤務先の可能性');
  }
  // 区・町・村は一般の語(「地区」「城下町」「農村」)に多く入るので、住む・生まれた・移った文脈の前だけを拾う。
  // 市・郡・都道府県の後ろから名前とする(「横浜市青葉区」は、市の候補「横浜市」と「青葉区」)
  named(new RegExp(`([${KANJI}${HIRAGANA}${KATAKANA}]{1,8})(区|町|村)(?=[^\\S\\n]*(?:${PLACE_CONTEXT.join('|')}))`, 'g'),
    (suffix) => [...GENERIC_CITY_WORDS, ...GENERIC_PLACE_WORDS, ...(GENERIC_PLACE_WORDS_BY_SUFFIX[suffix] || [])], '地名の可能性', '市郡都道府県');
  for (const m of text.matchAll(/0\d{1,4}[-(]\d{1,4}[-)]\d{3,4}/g)) add(m[0], '電話番号の可能性');
  for (const m of text.matchAll(/〒\s*\d{3}-?\d{4}/g)) add(m[0], '郵便番号の可能性');
  for (const m of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) add(m[0], 'メールアドレスの可能性');
  return [...candidates.values()];
}

// 学校名・勤務先の後ろに付く語。長いものを先に並べる(「高等学校」を「学校」より、「中学校」を「中学」より先に)
const SCHOOL_SUFFIXES = ['特別支援学校', '高等専門学校', '中等教育学校', '高等支援学校', '養護学校', '専門学校', '高等学校', '看護学校', '短期大学',
  'こども園', '中学校', '小学校', '大学院', '幼稚園', '保育園', '保育所', '大学', '高専', '高校', '中学', '小学', '短大', '学園', '学院', '学校'];
const WORKPLACE_SUFFIXES = ['株式会社', '有限会社', '合同会社', '信用金庫', '信用組合', '製作所', '工務店', '銀行', '信金', '商事', '物産', '商店',
  '電機', '産業', '建設', '運輸', '運送', '証券'];
// 前の文の語の終わりとみなす字(「X-5年3月高校卒業」「卒業後大学」「当時高校」)。この字の後ろから名前とする
const NAME_BOUNDARY = '0-9年月頃後時';
// 学校名の前に来ても固有名ではない語。前後から繰り返し取り除き、何も残らなければ一般の語とみなす
const GENERIC_SCHOOL_WORDS = [
  '特別支援', '中高一貫', '定時制', '通信制', '全日制', '四年制', '二年制', '三年制', '年制', '制', '大学附属', '附属', '付属', '進学', '公立', '私立',
  '国立', '県立', '市立', '都立', '府立', '道立', '町立', '村立', '区立', '地元', '近所', '近隣', '地域', '近く', '同じ', '別', '他', '某', '各',
  '普通科', '普通', '工業', '商業', '農業', '水産', '看護', '福祉', '情報', '美術', '芸術', '音楽', '体育', '調理', '製菓', '美容', '理容', '医療',
  '医科', '歯科', '薬科', '教育', '外国語', '語学', '経済', '経営', '文系', '理系', '有名', '名門', '志望', '第一志望', '女子', '男子', '共学',
  '夜間', '短期', '地方', '都内', '県内', '市内', '区内', '隣県', '海外', '国内', '中堅', '難関', '総合', '単科', 'マンモス',
  '調理師', '理容師', '美容師', '看護師', '保育士', '介護福祉', '医学部', '医学', '研究科', '大学', '進',
  // 学校の語の前に書かれやすい語(「出身高校」「在学中学業」「入院中学校から」「本人小学3年時」「長女中学生」)
  '出身', '卒業', '在籍', '在学', '受験', '母校', '転校先', '転校', '入学', '中退', '退学', '当時', '本人', '患者', '入院', '通院', '同',
  '長男', '長女', '次男', '次女', '三男', '三女', '息子', '娘', '兄', '姉', '弟', '妹', '父', '母', '夫', '妻', '子', '孫', '同胞',
  '高', '中', '小', '大',
].sort((a, b) => b.length - a.length);
// 「学校」の前に来ると学校の種類になる語(「専門学校」「高等学校」を、名前「専門」+「学校」と読まないため)。
// 「専修大学」のようにほかの語の前では名前になるので、「〜学校」の前のときだけ使う
const SCHOOL_TYPE_WORDS = ['専門', '専修', '各種', '高等', '中等', '養護', '高等支援', '中等教育'];
const GENERIC_WORKPLACE_WORDS = [
  '大手', '中小', '零細', '地元', '地方', '外資', '都市', '信託', 'ネット', 'メガ', '某', '同', '前', '元', '現', '別', '他', '近所', '家業',
  '実家', '土木', '建設', '不動産', '運送', '派遣', '投資', '日系', '国内', '海外', '住宅', 'ビル', '道路', '鉄道', '個人', '地場', '基幹',
  '公共', '総合', '製造', '第一次', '第二次', '第三次',
].sort((a, b) => b.length - a.length);
const GENERIC_PLACE_WORDS = ['同じ', '隣', '田舎', '地元', '近く', '近所', '同'];
/** @type {Record<string, string[]>} */
const GENERIC_PLACE_WORDS_BY_SUFFIX = {
  区: ['地', '学', '校', '選挙', '特別', '行政', '管轄', '住宅', '工業', '商業', '文教'],
  町: ['城下', '門前', '宿場', '温泉', '港', '漁師', '下', '職人', '商人', '繁華'],
  村: ['山', '漁', '農', '寒', '山間', '過疎'],
};
// 区・町・村の後ろに来ると地名とみなす語(住む・生まれた・育った・移った)
const PLACE_CONTEXT = ['在住', 'に在住', 'に住', 'で生ま', 'で出生', 'にて出生', 'にて生まれ', '生まれ', '出身', 'の出身', 'で育', 'で生活', 'で暮らし',
  'に転居', 'へ転居', 'から転居', '内に転居', '内で転居', 'に引っ越', 'へ引っ越', 'から引っ越', 'に移', 'へ移', 'に戻', 'へ戻', 'に帰郷',
  'の実家', 'にある実家', 'で一人暮らし', 'で独居'];

const HIRAGANA = 'ぁ-ゖ';
const NAME_CHARS = `${KANJI}${KATAKANA}${HIRAGANA}A-Za-z0-9`;
const PARTICLES = 'をにがはでとのへも';
const isHiragana = (char) => /[ぁ-ゖ]/.test(char);
// ひらがなだけの名前とみなさない語(副詞・接続の語)
const COMMON_HIRAGANA_WORDS = new Set(['それから', 'そして', 'その', 'この', 'あの', 'どの', 'まだ', 'すでに', 'やがて', 'のちに', 'ふたたび', 'いずれ',
  'さらに', 'ついに', 'やっと', 'しかし', 'ところが', 'なお', 'また', 'ちょうど', 'なんとか', 'あまり', 'ずっと', 'すぐ', 'すぐに', 'まもなく',
  'ようやく', 'そのまま', 'いったん', 'かつて', 'もともと', 'いわゆる', 'ほぼ', 'とくに', 'おもに']);
// 学校名などの前の文字の並びから、名前の部分を取り出す(名前でなければ '')。
// - 年月・数字・「後」「時」(と extraCut の字)の後ろから名前とする
// - ひらがなだけなら、1字・副詞・助詞で終わるもの(「ふつうの」「そこで」)は名前ではない。頭の字は削らない(「のぞみ」)
// - 漢字などの後ろにひらがなが続く最後の所(送り仮名・助詞の始まり)より前は前の文の語として捨て、頭の助詞を除く。
//   ひらがなだけが残り、送り仮名・助詞の終わり方か2字以下なら名前ではない(「卒業した高校」の「した」、「祖父の代からの」の「からの」)
function namePart(prefix, extraCut = '') {
  const text = String(prefix).replace(new RegExp(`^.*[${NAME_BOUNDARY}${extraCut}]`, 'u'), '');
  if (!text) return '';
  if ([...text].every(isHiragana)) {
    // 名前の終わりに来にくい助詞(「の」「で」など)、学校どうしをつなぐ語(「小学校から中学校」の「から」「および」)、
    // 送り仮名の終わり(「なじめなかった」「まじめな」「やめさせられ」)で終わるものを除く。
    // 「か」「と」「い」「る」は名前の終わりにもなる(「あすか」「みなと」「みらい」「ひかる」)ので除かない
    return text.length < 2 || /(?:[のでにをはが]|から|まで|より|など|ほど|くらい|ごろ|および|または|ないし|もしくは|ならびに|[ただなずれ])$/.test(text) || COMMON_HIRAGANA_WORDS.has(text) ? '' : text;
  }
  let cut = -1;
  for (let i = 1; i < text.length; i += 1) if (!isHiragana(text[i - 1]) && isHiragana(text[i])) cut = i;
  if (cut < 0) return text;
  const rest = text.slice(cut);
  // 送り仮名・助詞の形で終わるもの(「卒業した」「通っていた」「代からの」)だけを除き、名前のひらがな(「青葉みらい」の「みらい」)は残す
  if ([...rest].every(isHiragana) && (rest.length <= 2 || OKURIGANA_END.test(rest) || COMMON_HIRAGANA_WORDS.has(rest))) return '';
  // 名前のひらがなは前の漢字と合わせて1つの名前とする(「北のぞみ」「青葉みらい」を「ぞみ」「みらい」に切らない)
  return text;
}
// 漢字の後ろのひらがなが送り仮名・助詞と分かる終わり方(「受けたい」「休みがちな」「近くにある」「厳しすぎる」「受からず」「勧められるまま」)
const OKURIGANA_END = /(?:した|して|する|った|って|いた|いる|れた|れる|んだ|んで|きた|ない|たい|しい|ある|る|ず|まま|な|だった|である|ような|らしい|[のでにを]|から|まで|より|および|または|ないし|もしくは)$/;

// 「株式会社」などの後ろの並びから会社名を取り出す。ひらがなの後ろに漢字などが続く最初の所(後ろの文の始まり。
// 「はなまるに就職」「山田に勤務」)より前を名前とし、末尾の助詞を除く。rest は名前の後ろの文
function companyName(run) {
  const text = String(run);
  let end = text.length;
  for (let i = 1; i < text.length; i += 1) if (isHiragana(text[i - 1]) && !isHiragana(text[i])) { end = i; break; }
  const name = text.slice(0, end).replace(new RegExp(`[${PARTICLES}]+$`), '');
  return { name, rest: text.slice(name.length) };
}

// prefix の前後から一般の語を繰り返し取り除き、何も残らない・匿名化記号1文字(A・甲・ア・〇)・数字だけ・
// 一般の語を除いたあとにひらがなの送り仮名だけが残る(「いわゆる名門」の「いわゆる」)なら一般の語とみなす
// 1字の一般の語(「大」「同」「中」)は、残り全体がその字のときだけ一般の語とする(端から削ると「大同大学」の「大同」が消えるため)
function isGenericPrefix(prefix, words) {
  const original = String(prefix);
  const longWords = words.filter((word) => word.length > 1);
  const singles = new Set(words.filter((word) => word.length === 1));
  let rest = original;
  for (let changed = true; changed && rest;) {
    changed = false;
    for (const word of longWords) {
      if (rest.startsWith(word)) { rest = rest.slice(word.length); changed = true; }
      else if (rest.endsWith(word)) { rest = rest.slice(0, -word.length); changed = true; }
    }
  }
  if (!rest || singles.has(rest) || /^(?:[A-Z]|[0-9]+|[甲乙丙丁戊己]|[ァ-ヶ]|[〇○◯●×＊*]+)$/.test(rest)) return true;
  return rest !== original && [...rest].every(isHiragana) && (rest.length <= 2 || OKURIGANA_END.test(rest) || COMMON_HIRAGANA_WORDS.has(rest));
}

// 医療機関の名の終わりの語。診療所は「〇〇眼科」「〇〇内科」のように診療科で終わる名が多いので、診療科も含める。
// 長いものを先に並べる(「山田整形外科」を「山田整形」+「外科」と読まないため)
const FACILITY_SUFFIXES = ['精神神経科', '神経精神科', '医療センター', 'クリニック', 'ホスピタル', 'サナトリウム', '耳鼻咽喉科', '脳神経外科', '心療内科', '整形外科', '産婦人科',
  '泌尿器科', '診療所', '療養所', '療育園', '精神科', '神経科', '皮膚科', '小児科', '婦人科', '胃腸科', '肛門科', '耳鼻科', '病院', '医院', '内科',
  '外科', '眼科', '歯科'];
// 名の部分はひらがなも含めて取る。診療科の語の後ろに診療科の言い方が続く所(「内科的」「精神科医」「外科系」)は施設名とみなさない
const FACILITY_PATTERN = new RegExp(`([${NAME_CHARS}]{1,15}?)((?<=[${KATAKANA}])・)?(${FACILITY_SUFFIXES.join('|')})`, 'gu');
const DEPARTMENT_SUFFIXES = new Set(FACILITY_SUFFIXES.filter((suffix) => suffix.endsWith('科')));
// 医療機関名の候補の名の部分。前の文の言葉(「前医の」「受診した」「から」)を除く。
// 漢字などのすぐ後ろの助詞(「前医の山田」「前医のすみれ」の「の」)と「から」「まで」「より」で切る。
// ひらがなの後ろの「の」(「みどりの丘」)は名の一部なので切らない。
// 名の終わりのひらがなが送り仮名・助詞の形(「受診した」「近くの」「大きな」)なら名とみなさない。
// 学校名と違い、ひらがなだけの名の「た」「だ」「れ」の終わり(「おおた」「たけだ」「すみれ」)は名として残す
const FACILITY_HIRAGANA_END = /(?:した|して|する|った|って|いた|いる|れた|れる|んだ|んで|きた|ない|たい|しい|ある|まま|だった|である|ような|らしい|ため|ところ|うち|あと|とき|ころ|ので|けど|たら|[のでにをはがへてずば]|から|まで|より|など|ほど|ごろ|および|または)$/u;
// 施設の前に来る、名でないひらがなだけの言葉(「いろいろな病院」)
const FACILITY_COMMON_HIRAGANA = new Set(['いろいろな', 'いろんな', 'さまざまな', 'おおきな', 'ちいさな', 'ほかの', 'べつの', 'おなじ', 'あちこちの', 'かかりつけ',
  'ある', 'とある', 'まず', 'しばらく', 'そのころ', 'いまも', 'いまは', 'とりあえず', 'いちおう', 'しぶしぶ', 'いやいや', 'しかたなく', 'やむなく', 'またもや',
  'しかるべき', 'これといった', 'ふたたび', 'なった', 'いった', 'あった', 'かよった', 'いた', 'きた', 'でた', 'こども', 'ずっと', 'すぐ', 'はじめて', 'もう', 'また', 'さらに',
  'ため', 'ところ', 'うち', 'あと', 'とき', 'ころ', 'まえ', 'のち', 'ほう', 'さい']);
function facilityNamePart(prefix) {
  // 「こころのクリニック」「心の診療所」の「こころの」「心の」は名の一部なので、前の文を切る前に取り分ける
  const kept = String(prefix).match(/(?:こころ|心|からだ|ねむり|眠り)の$/u)?.[0] ?? '';
  if (kept) {
    const body = facilityNamePartBody(String(prefix).slice(0, -kept.length), true);
    // 「中心の」「都心の」「安心の」のように漢字1字と「心」で一つの語になるものは名でない
    return kept === '心の' && /^\p{Script=Han}$/u.test(body) ? '' : body + kept;
  }
  return facilityNamePartBody(prefix, false);
}
/** @param {string} prefix @param {boolean} beforeKept */
function facilityNamePartBody(prefix, beforeKept) {
  // 年月日の数字と「年」「頃」の後ろから(「月」「後」「時」は「望月」「後藤」のように名に入るので切らない)
  // 「その後」「退院後」「当時」のような時の言い方の後ろからも
  let text = String(prefix).replace(/^.*[0-9年頃]/u, '')
    .replace(/^.*(?:その|以|今|直|退院|入院|発症|受診|初診|卒業|就職|出産|結婚|離婚|転居)[後時]/u, '')
    .replace(/^.*(?:から|まで|より|(?<=[^ぁ-ゖ])[のでにをはがへとも])/u, '')
    // 頭に残った助詞(「大学病院の精神神経科」の「の」)と、「近くの」「街の」「小さな」のような場所・大きさの言い方
    .replace(/^[のでにをはがへとも](?=[^ぁ-ゖ])/u, '')
    .replace(/^(?:(?:近く|ちかく|近所|地元|街|町|まち|自宅近く|家の近く|みんな)の|小さな|大きな|ちいさな|おおきな)/u, '');
  // 途中の送り仮名・助詞の形のひらがな(「不眠が続いたため近医」の「いたため」)の後ろから
  // (名の中の「の」で終わるひらがな「みどりの丘」の「みどりの」では切らない)
  const runs = [...text.matchAll(/[ぁ-ゖ]+(?=[^ぁ-ゖ])/gu)].filter((run) => /(?:ため|ところ|うち|あと|ので|けど|たら|[てずば]|した|いた|った|れた|んだ|きた|ない|ような)$/u.test(run[0]));
  const last = runs.at(-1);
  if (last) text = text.slice(/** @type {number} */ (last.index) + last[0].length);
  const tail = text.match(/[ぁ-ゖ]+$/u)?.[0];
  if (!text || !tail) return text;
  // 「こころの」の前は、名の頭として残せる形だけを残す(「青葉」「さくら」)。送り仮名の形なら「こころの」だけにする
  if (beforeKept && tail === text) return FACILITY_COMMON_HIRAGANA.has(tail) || /(?:[のでにをはがへて]|から|まで|より)$/u.test(tail) ? '' : text;
  if (COMMON_HIRAGANA_WORDS.has(tail) || FACILITY_COMMON_HIRAGANA.has(tail)) return '';
  // ひらがなだけの名(「ほった」「ほんだ」)は、送り仮名の形でも名とみなし、助詞・「て」で終わるもの(「ちかくの」「あって」)だけを除く。
  // 漢字の後ろのひらがな(「受診した」「大きな」)は、送り仮名・助詞の形と2字以下を除く
  // ひらがなだけの名の頭の助詞(「退院後はしばらく」の「は」)は除いてから一般の言葉か見る
  if (tail === text) {
    const word = tail.replace(/^[はがをにでへとも]/u, '');
    return tail.length < 2 || FACILITY_COMMON_HIRAGANA.has(word) || (tail.length <= 2 && /[ずば]$/u.test(tail)) || /(?:[のでにをはがへて]|から|まで|より|など|ほど|ごろ|ていた|ている)$/u.test(tail) ? '' : text;
  }
  return FACILITY_HIRAGANA_END.test(tail) || tail.length <= 2 ? '' : text;
}
// 一覧に入れても、名でなく一般の言い方としてよく書かれる名(「総合病院」「中央病院」「こころのクリニック」の形でなく、
// 診療科・時の語と後ろの語だけのもの)。tools/facility-names/build.js が一覧から除く
/** @param {string} name */
function isGenericFacilityName(name) {
  const text = String(name).normalize('NFKC');
  const suffix = FACILITY_SUFFIXES.find((word) => text.endsWith(word));
  if (!suffix) return false;
  const prefix = text.slice(0, -suffix.length);
  return !prefix || isGenericFacilityPrefix(prefix, GENERIC_FACILITY_WORDS_WIDE);
}
function isGenericFacilityPrefix(prefix, words = GENERIC_FACILITY_WORDS) {
  let rest = String(prefix);
  for (let changed = true; changed && rest;) {
    changed = false;
    for (const word of words) {
      if (rest.startsWith(word)) { rest = rest.slice(word.length); changed = true; }
      else if (rest.endsWith(word)) { rest = rest.slice(0, -word.length); changed = true; }
    }
  }
  // 「A病院」「B総合病院」のように匿名化記号1文字だけが残るものは固有名ではない
  return !rest || /^[A-Z]$/.test(rest);
}

module.exports = { collectReportText, detectBodyNameCandidates, detectPiiCandidates, extractDob, isGenericFacilityName };
