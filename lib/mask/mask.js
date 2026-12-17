'use strict';

// 匿名化(自動マスキング) — R5/D6。
// 表紙の定型欄から固有情報(患者イニシャル・生年月日・医療機関名・指導医氏名・
// 指定医番号・申請者氏名)を抽出し、性別と西暦年を含めて文書全体をマスクする。
// - 同じ実値は常に同じトークンになる(決定論的)。
// - トークン→実値の対応表はローカル保持し、コメント書き出し前に復元する(D6)。
// - マスク前の平文はログ・一時ファイルに書き出さない(R5)。
// 外から使う入口は buildMask だけ(伏せる・戻す・残りを確かめるの3つが同じ対応表を使うため、ここで組み立てて返す)。
// 部品の置き場所:
// - 表紙の欄から実値を読む: このファイル(COVER_TARGETS)
// - 本文の個人情報の候補の検出: candidates.js
// - 置き換えの計画: patterns.js(実値の照合)・maskyears.js(年・曜日)・maskdates.js(日付)・maskkinship.js(続柄)
// - 置き換えの実行: operations.js
// - 復元: restore.js / 残存検査: residual.js

const { toReport } = require('../docx/parse');
const { DATE_TOKEN, collectDateOperations, isoOfWrittenDate, restoreTable } = require('./maskdates');
const { applyMaskOperations } = require('./operations');
const { INSTITUTION_KINDS, datePattern, escapeRegExp, initialPattern, institutionShortName, institutionShortNamePattern, nameParts, valuePattern } = require('./patterns');
const { collectPhysicianDocumentRanges, collectWeekdayOperations, collectYearOperations, findDateBase, findYearBase, relativeYearLabel } = require('./maskyears');
const { collectReportText, detectBodyNameCandidates, extractDob } = require('./candidates');
const { createQuoteRestorer, createUnmask } = require('./restore');
const { createKnownValueCheck } = require('./residual');
const { CATEGORY_LABELS, collectKinshipOperations } = require('./maskkinship');
const { lifeHistoryReplacement } = require('./lifehistory');
const { addedRanges } = require('../docx/diff');

// マスク対象の抽出定義。cover の raw 文字列から実値を取り出す。
// 区切り(コロン等)の後の空白は改行を含めない([^\S\n] = 改行以外の空白)。
// これを許すと空欄項目で次行の値を誤って拾う。見出しの行に値が無いときは、次の行以降に
// 書かれた値を followingLines で拾う(様式では見出しの次が空の段落の欄があり、そこに書かれるため)。
// nextLine: false の項目は括弧の中に書く欄なので、次の行を見ない。heading は欄の中で値を探す手がかりの見出し
// (欄に記入があるのにこの見出しが見つからないときは、伏せられないので送る前に止める。buildMask)。
const COVER_TARGETS = [
  { kind: 'institution', label: '医療機関', field: 'institution', heading: '医療機関名', pattern: /医療機関名[^\S\n]*[:：]?[^\S\n]*([^\n]*)/ },
  { kind: 'institution_address', label: '所在地住所', field: 'institution', heading: '所在地住所', pattern: /所在地住所[^\S\n]*[:：]?[^\S\n]*([^\n]*)/ },
  { kind: 'transfer_institution', label: '転院先病院', field: 'transfer', heading: '転院先の病院名', pattern: /転院先の病院名[^\S\n]*[:：]?[^\S\n]*([^\n]*)/ },
  { kind: 'patient_initial', label: '患者イニシャル', field: 'patient', heading: 'イニシャル', pattern: /イニシャル[^\S\n]*[（(][^\S\n]*([^）)\n]+?)[^\S\n]*[）)]/, nextLine: false },
  { kind: 'patient_dob', label: '生年月日', field: 'patient', dob: true },
  { kind: 'supervisor_name', label: '指導医氏名', field: 'inpatient_supervisor', heading: '氏名', pattern: /氏名[^\S\n]*[:：][^\S\n]*([^\n]*)/ },
  { kind: 'supervisor_id', label: '指定医番号', field: 'inpatient_supervisor', heading: '指定医番号', pattern: /指定医番号[^\S\n]*[:：][^\S\n]*([^\n]*)/ },
  { kind: 'supervisor_name', label: '指導医氏名', field: 'outpatient_supervisor', heading: '氏名', pattern: /氏名[^\S\n]*[:：][^\S\n]*([^\n]*)/ },
  { kind: 'supervisor_id', label: '指定医番号', field: 'outpatient_supervisor', heading: '指定医番号', pattern: /指定医番号[^\S\n]*[:：][^\S\n]*([^\n]*)/ },
  // 令和7年版の⑦－３・⑧－３の署名欄。「（自筆署名）」の後ろや次の行に氏名を打ち込まれた場合。
  { kind: 'supervisor_name', label: '指導医氏名', field: 'inpatient_signature', heading: '自筆署名', pattern: /自筆署名[^\S\n]*[）)][^\S\n]*[:：]?[^\S\n]*([^\n]*)/ },
  { kind: 'supervisor_name', label: '指導医氏名', field: 'outpatient_signature', heading: '自筆署名', pattern: /自筆署名[^\S\n]*[）)][^\S\n]*[:：]?[^\S\n]*([^\n]*)/ },
  { kind: 'applicant_name', label: '申請者氏名', field: 'applicant_name', heading: '申請者氏名', pattern: /申請者氏名[^:：\n]*[:：][^\S\n]*([^\n]*)/ },
];

const NAME_KINDS = new Set(['supervisor_name', 'applicant_name']);
// 文書全体で伏せる性別の語
const GENDER_WORDS = ['男性', '女性', '男児', '女児', '男子', '女子'];
// 「女子高校」「女子大学病院」のように、学校名・施設名の中に入る性別の語
// 学校名の「女学院」「女学園」「女学校」「女学館」と、その生徒の「女学生」。「女」の1字だけを伏せ、学校の種類(学院・学園・学校・学館・学生)は残す(「〔性別2〕学院」)
const SCHOOL_FEMALE_WORDS = ['女学院', '女学園', '女学校', '女学館', '女学生'];
const SCHOOL_GENDER_WORDS = new Set(['男子', '女子', ...SCHOOL_FEMALE_WORDS]);
const ZERO_WIDTH_CLASS = `[${[0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map((code) => String.fromCodePoint(code)).join('')}]*`;
// 前の字と合わせて続柄になる「男」「女」(「長女子ども」「長男性格」「彼女子ども」)は性別の語の頭とみなさない。
// 伏せると続柄が「長〔性別〕ども」と崩れ、AI が家族の関係を読めなくなるため。間のゼロ幅文字も越えて見る
const KINSHIP_BEFORE_GENDER = `(?<![長次三四五六末彼]${ZERO_WIDTH_CLASS})`;

// マスクしてはいけない/実値として扱わない文字列(伏せ字記号・空欄・定型記号)
function isMaskable(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  if (/^〔[^〔〕]+〕$/.test(trimmed)) return false;
  // ●○・＿_ や全角空白のみ、年月日の定型など「まだ記入されていない/既に伏せ字」は対象外
  if (/^[●○◯・＿_\s.．,、:：　（）()\-ー―]+$/.test(trimmed)) return false;
  return true;
}

// 表紙の個人情報の欄の見出し語。見出しの次の行を値として拾うとき、別の項目の見出しで止めるのに使う
// (令和6年版の欄を位置で伏せる処理のために作った一覧。その処理を取り除いたあとも、この用途で残す)。
const REIWA6_LABELS = [
  { keyword: '当該症例を実務経験した医療機関名', kind: 'institution', label: '医療機関' },
  { keyword: '所在地住所', kind: 'institution_address', label: '所在地住所' },
  { keyword: '転院先の病院名', kind: 'transfer_institution', label: '転院先病院' },
  { keyword: '患者イニシャル', kind: 'patient_initial', label: '患者イニシャル' },
  { keyword: '性別', kind: 'gender', label: '性別' },
  { keyword: '生年月日', kind: 'patient_dob', label: '生年月日' },
  { keyword: '年齢', kind: 'patient_age', label: '年齢' },
  { keyword: '指導を行った精神保健指定医氏名', kind: 'supervisor_name', label: '指導医氏名' },
  { keyword: '指定医番号', kind: 'supervisor_id', label: '指定医番号' },
  { keyword: '申請者氏名', kind: 'applicant_name', label: '申請者氏名' },
  { keyword: '指導医署名', kind: 'supervisor_name', label: '指導医氏名' },
];
// 見出しの次の行を値として拾うときに止める行: 別の項目の見出し語、丸数字・※・注で始まる行、チェック欄。
const NEXT_LINE_STOP_WORDS = new RegExp([
  ...REIWA6_LABELS.map((item) => item.keyword), '医療機関名', '氏名', '指導期間', '入院形態', '署名', '最終診断名', 'ＩＣＤコード', 'ICDコード', '有の場合',
].map((word) => [...word].join('\\s*')).join('|'));
const NEXT_LINE_STOP_HEAD = /^[①-⑳※]|^注\s*[:：]/;

// 表紙の欄の raw のうち、見出しの行(matchEnd を含む行)より後ろで、次の見出しまでに書かれた行。空の行は飛ばす。
function followingLines(raw, matchEnd) {
  const values = [];
  for (const line of String(raw).slice(matchEnd).split('\n').slice(1)) {
    const text = line.trim();
    if (!text) continue;
    if (NEXT_LINE_STOP_HEAD.test(text) || NEXT_LINE_STOP_WORDS.test(text) || /[☐☑☒■□]/.test(text)) break;
    values.push(text);
  }
  return values;
}

// どの欄で止まったかを出す。直す場所が分からないと、表紙を丸ごとコピーし直すしかなくなるため。
function coverUncertainMessage(fields) {
  if (fields.some((field) => field.multiple_covers)) {
    return '表紙が2つ以上あるため、AIへ送信できません。\n表紙を1つにしてください。';
  }
  const names = (status) => fields.filter((field) => field.mapping_status === status).map((field) => field.marker).filter(Boolean);
  const duplicated = names('ambiguous');
  const missing = names('missing');
  const parts = [
    duplicated.length ? `${duplicated.join('・')}の欄が2つ以上あります。1つにしてください。` : '',
    missing.length ? `${missing.join('・')}の欄が見つかりません。元の様式から、その欄をコピーし直してください。` : '',
  ].filter(Boolean);
  return `表紙の個人情報欄を特定できないため、AIへ送信できません。\n${parts.join('\n') || '元の様式から表紙をコピーし直してください。'}`;
}

// 欄は特定できても、医師の記入があるのに値を探す手がかりの見出しが欄の中にないときは、記入を伏せられない。
// 様式の改定で見出しの文が変わったときや、見出しを消して書き込んだときに、伏せずに送らないため止める。
// 見出しは、空の様式のその欄にあるものだけを求める(前の版にだけある見出しの手がかりもあるため)。
// 空の様式のその欄に使える手がかりが1つもないのに文字の記入がある欄(様式の改定で見出しが変わった・⑨に病院名を書き足した)も
// 止める(heading は null)。記入が前の版の見出しの型に当たっても止める(見出しの前や本文の別の所に書いた値は伏せられないため)。
// チェックの印だけの記入(⑨の☑。様式の定義の印、手で打つ印、絵文字の形の印)は伏せるものがないので止めない。
// 記入は、解析が値として取り出した範囲と、空の様式のその欄の文に書き足された文字の両方で見る(見出しや区切りの「：」を
// 消すと、値として取り出せずに記入なしと見えるため)
function unlabeledCoverTargets(report) {
  const coverTable = report.diff?.blank?.tables?.[report.definition?.cover?.table_index];
  const fields = report.definition?.cover?.fields || {};
  const blankRawOf = (name) => {
    const definition = fields[name];
    if (!definition || !coverTable) return null;
    const positions = definition.cells || (definition.rows || [definition.row]).map((row) => ({ row, cell: definition.cell }));
    return positions.map(({ row, cell }) => coverTable.rows?.[row]?.cells?.[cell]?.text || '').join('\n');
  };
  // 印の字。英字(「v」「x」)は印に数えない(イニシャルを見落とさないため)。U+FE0E・U+FE0F は絵文字の形を選ぶ字
  const glyphs = new Set(['☐', '☑', '☒', '■', '□', '✓', '✔', 'レ', '○', '◯', '〇', '●', '✅', '√', '⬛', '\uFE0E', '\uFE0F',
    ...(report.definition?.checkboxes?.checked || []), ...(report.definition?.checkboxes?.unchecked || [])]);
  const meaningful = (text) => [...String(text || '')].filter((char) => !glyphs.has(char) && !/\s/u.test(char)).join('');
  const present = (target, text) => /** @type {RegExp} */ (target.pattern).test(text);
  /** @type {Array<{ field: string, heading: string | null }>} */
  const missing = [];
  for (const name of [...new Set(COVER_TARGETS.filter((target) => target.pattern).map((target) => target.field))]) {
    const field = report.cover?.[name];
    const blankRaw = blankRawOf(name);
    if (field?.mapping_status !== 'ok' || blankRaw === null) continue;
    const raw = String(field.raw || '');
    const added = addedRanges(blankRaw, raw).map(({ start, end }) => raw.slice(start, end)).join('');
    if (!meaningful(field.value) && !meaningful(added)) continue;
    const targets = COVER_TARGETS.filter((target) => target.field === name && target.pattern);
    const applicable = targets.filter((target) => present(target, blankRaw));
    if (!applicable.length) missing.push({ field: name, heading: null });
    else missing.push(...applicable.filter((target) => !present(target, raw)).map((target) => ({ field: name, heading: target.heading || null })));
  }
  return missing;
}

// 欄の中に値を探す見出しがないときの案内。欄と見出しを並べる(同じ欄の同じ見出しは1つにまとめる)。
// 空の様式のその欄に見出しがない欄(heading が null)は、書き足した文を伏せられないことと、消すことを言う
function coverUnlabeledMessage(items) {
  const places = [...new Set(items.filter(({ heading }) => heading).map(({ marker, heading }) => `${marker || '表紙'}の「${heading}」`))];
  const bare = [...new Set(items.filter(({ heading }) => !heading).map(({ marker }) => marker || '表紙'))].join('・');
  const sentences = [
    places.length ? `${places.join('・')}の見出しが見つかりません。元の様式から、その欄をコピーし直してください。` : '',
    bare ? `${bare}に書き足した文はマスキングできません。${bare}に書き足した文を消してください。` : '',
  ].filter(Boolean);
  return `表紙の個人情報をマスキングできないため、AIへ送信できません。\n${sentences.join('\n')}`;
}

/** @param {import('../docx/parse').Report|Buffer|string} input 解析した Report か docx */
async function buildMask(input, options = {}) {
  const report = await toReport(input, options);
  // 空欄と、欄そのものを特定できない状態は別。後者は既知値の残存検査だけでは守れない。
  // 「該当する場合のみ」の欄を行ごと消したもの(absent)は、記入がないので止めない(lib/docx/parse.js)。
  const uncertain = [...new Set(COVER_TARGETS.map(({ field }) => field))]
    .map((field) => report.cover?.[field])
    .filter((field) => field?.mapping_status && !['ok', 'absent'].includes(field.mapping_status));
  if (uncertain.length) {
    throw Object.assign(new Error('MASKING_COVER_UNCERTAIN'), {
      code: 'MASKING_COVER_UNCERTAIN', status: 400,
      publicMessage: coverUncertainMessage(uncertain),
    });
  }
  const unlabeled = unlabeledCoverTargets(report);
  if (unlabeled.length) {
    throw Object.assign(new Error('MASKING_COVER_UNCERTAIN'), {
      code: 'MASKING_COVER_UNCERTAIN', status: 400,
      publicMessage: coverUnlabeledMessage(unlabeled.map((target) => ({ marker: report.cover[target.field].marker, heading: target.heading }))),
    });
  }
  const entries = []; // { kind, label, value, token }
  /** @type {Map<string, string[]>} 短い名 → 表紙で外した頭(法人格・法人の名・設置者)の一覧 */
  const shortInstitutionNames = new Map();
  const tokenByValue = new Map();
  let counters = {};

  const assignToken = (kind, label, value) => {
    const key = `${kind}:${value}`;
    if (tokenByValue.has(key)) return tokenByValue.get(key);
    counters[kind] = (counters[kind] || 0) + 1;
    // 姓・名など異なる実値は別トークンにする。従来の単一値のトークン名は維持する。
    const suffix = ['supervisor_name', 'supervisor_id', 'gender'].includes(kind) || counters[kind] > 1 ? String(counters[kind]) : '';
    const token = `〔${label}${suffix}〕`;
    tokenByValue.set(key, token);
    entries.push({ kind, label, value, token });
    return token;
  };

  // 隠し文字は文書の文に入れない(lib/docx/hidden.js)が、表紙の欄の隠し文字に書かれた値も実値として拾う
  // (表紙の氏名だけを隠し文字にしたとき、本文の見える氏名を伏せ字にし損ねないため)
  const textWithHidden = new Map();
  for (const paragraph of report.document?.paragraphs || []) if (paragraph.textWithHidden) textWithHidden.set(paragraph.id, paragraph.textWithHidden);
  for (const table of report.document?.tables || []) {
    for (const row of table.rows) for (const cell of row.cells) if (cell.textWithHidden) textWithHidden.set(cell.id, cell.textWithHidden);
  }
  const coverFields = COVER_TARGETS.flatMap((target) => {
    const field = report.cover?.[target.field];
    if (!field) return [];
    const hidden = field.internal_id ? textWithHidden.get(field.internal_id) : undefined;
    return hidden ? [{ target, field }, { target, field: { ...field, raw: hidden, value: null } }] : [{ target, field }];
  });
  for (const { target, field } of coverFields) {
    if (target.dob) {
      const dob = extractDob(field);
      for (const value of dob) if (isMaskable(value)) assignToken(target.kind, target.label, value);
      continue;
    }
    const raw = String(field.raw || field.value || '');
    const match = raw.match(/** @type {RegExp} */ (target.pattern));
    if (!match) continue;
    const clean = (text) => NAME_KINDS.has(target.kind) ? text.replace(/[（(]自筆署名[）)]/g, '').trim() : text.trim();
    const sameLine = clean(match[1] || '');
    // 見出しの行に何も書かれていなければ、次の行以降の記入を値とする
    const values = sameLine || target.nextLine === false ? [sameLine] : followingLines(raw, /** @type {number} */ (match.index) + match[0].length).map(clean);
    for (const value of values) {
      if (!value || !isMaskable(value)) continue;
      assignToken(target.kind, target.label, value);
      // 患者イニシャルは結合形と各要素の両方を実値に加える(A．B → A．B と A と B)
      if (target.kind === 'patient_initial') for (const part of value.split(/[．.・\s]+/)) if (part.length >= 2 && isMaskable(part)) assignToken(target.kind, target.label, part);
      // 氏名は姓・名を単独で書かれても伏せられるよう、区切りで分けた2文字以上の各部分も加える
      // (表紙「山田 太郎」に対し本文「山田指導医」と書かれる場合)。
      if (NAME_KINDS.has(target.kind)) for (const part of nameParts(value)) if (part !== value && isMaskable(part)) assignToken(target.kind, target.label, part);
      // 医療機関名は、本文に法人格などを除いた短い名で書かれても伏せる(表紙「医療法人社団 〇〇会 あおぞら病院」に対し本文「あおぞら病院」)
      if (INSTITUTION_KINDS.has(target.kind)) {
        const found = institutionShortName(value);
        if (found && isMaskable(found.short)) {
          const key = `${target.kind}:${found.short}`;
          shortInstitutionNames.set(key, [...(shortInstitutionNames.get(key) || []), ...found.removed]);
          assignToken(target.kind, target.label, found.short);
        }
      }
    }
  }

  // 担当医になった時の患者の年齢(本文)も文脈限定でマスクする。
  // 「担当医になった時の患者の年齢：45歳」の数字部分のみを伏せ字化し、
  // 現病歴の発症年齢(「23歳頃」等)は巻き込まない。
  const ageParagraph = (report.document?.paragraphs || []).find((paragraph) => /担当医になった時の患者の年齢/.test(String(paragraph.text || '').normalize('NFKC')));
  if (ageParagraph) {
    const match = String(ageParagraph.text).match(/(担当医になった時の患者の年齢[^0-9０-９\n]*?)([0-9０-９]{1,3})(\s*歳)/);
    if (match && isMaskable(match[2])) {
      // 文脈込みの実値をそのままトークン化する(この一文にしか現れないため安全・復元可能)
      entries.push({ kind: 'patient_age', label: '年齢', value: match[0], token: `${match[1]}〔年齢〕${match[3]}` });
    }
  }

  // 性別を示す表現を可逆なトークンへ置換する。単独の「男」「女」は長男・長女等を
  // 巻き込むため、性別欄の文脈にある場合だけ対象にする。「女子」「男子」は「女子高校」「男子校」「女子大」の
  // ように学歴の語に入り、患者の性別が分かるため伏せる(「女子高校」は「〔性別n〕高校」になる)。
  const reportText = collectReportText(report);
  // 性別の語は間のゼロ幅文字を許して拾い、ゼロ幅文字を除いた語として登録する(照合は下の entry.pattern がゼロ幅文字を許す)。
  // 「女(ゼロ幅空白)子大」だけが書かれた文書でも伏せるため
  const genderWordPattern = new RegExp(`${KINSHIP_BEFORE_GENDER}(?:${GENDER_WORDS.map((word) => [...word].join(ZERO_WIDTH_CLASS)).join('|')})`, 'gu');
  for (const match of reportText.matchAll(genderWordPattern)) assignToken('gender', '性別', match[0].replace(new RegExp(ZERO_WIDTH_CLASS, 'gu'), ''));
  // 女学院・女学園・女学校・女学館・女学生は、伏せ字に学校の種類を付けたまま置き換える(番号はほかの性別の伏せ字の続き)
  const schoolFemalePattern = new RegExp(`${KINSHIP_BEFORE_GENDER}(?:${SCHOOL_FEMALE_WORDS.map((word) => [...word].join(ZERO_WIDTH_CLASS)).join('|')})`, 'gu');
  for (const match of reportText.matchAll(schoolFemalePattern)) {
    const value = match[0].replace(new RegExp(ZERO_WIDTH_CLASS, 'gu'), '');
    if (tokenByValue.has(`gender:${value}`)) continue;
    counters.gender = (counters.gender || 0) + 1;
    const token = `〔性別${counters.gender}〕${value.slice(1)}`;
    tokenByValue.set(`gender:${value}`, token);
    entries.push({ kind: 'gender', label: '性別', value, token });
  }
  const genderPatterns = [
    /(?:性別|性)[ \t　]*[:：][ \t　]*[男女](?![・／/男女])/g,
    /(?:性別|性)[ \t　]*[（(][ \t　]*[男女][ \t　]*[）)]/g,
  ];
  for (const pattern of genderPatterns) {
    for (const match of reportText.matchAll(pattern)) {
      if (isMaskable(match[0])) assignToken('gender', '性別', match[0]);
    }
  }
  // 日付の直後の曜日の伏せ字。どの曜日も同じ〔曜日〕にする(同じ曜日に同じ番号を付けると、同じ曜日の日の差が7の倍数になることと、
  // 月をまたぐ日の差(月・日の数字の差)から月の長さが分かり、基準日の月が決まるため)。元の曜日には戻さない
  const weekdayToken = () => '〔曜日〕';

  // ⑥入退院年月日の最初の入院日を基準年Xとし、本文中の年を相対化する(⑥がなければ⑦-1 の始まり、それもなければ申請日の年。findYearBase)。
  // 月日は置換対象に含めないため、そのまま保持される。
  // 基準の年がどこからも読めないときは、年を実年のまま送らず、〔年1〕〔年2〕… の伏せ字にする。番号は文書に出る年の
  // 早い順で、同じ年は同じ番号(相対年と同じく、年の前後と同じ年かは分かるが、年の差と実年は分からない)。unmask で実年へ戻す
  const yearBase = findYearBase(report);
  const admissionYear = yearBase?.year ?? null;
  const hiddenYears = new Map(); // 実年 → 伏せ字。番号は下で固有情報を伏せたあとの文書の年から振る
  // 文書に出なかった年(手で作った report の文など)は、あとから番号を足す
  const hiddenYearToken = (year) => {
    if (!hiddenYears.has(year)) hiddenYears.set(year, `〔年${hiddenYears.size + 1}〕`);
    return hiddenYears.get(year);
  };
  const yearLabel = admissionYear ? relativeYearLabel(admissionYear) : hiddenYearToken;
  const physicianDocumentRanges = collectPhysicianDocumentRanges(report);
  // 日付は基準日からの年・月・日の差(XYZ 式)にして送る(R5。lib/mask/maskdates.js)。基準日は基準の年と同じ所の日(findDateBase)。
  // maskDates: false は、年・曜日の決まりを月日を残した文で確かめる試験のためだけにある(画面・設定からは選べない)
  const maskDates = options.maskDates !== false;
  const dateBase = maskDates ? findDateBase(report) : null;
  // 表紙の生年月日(本文に別の書き方で書いたものも生年月日の伏せ字にする)
  const dobEntry = entries.find((entry) => entry.kind === 'patient_dob');
  // 表紙の生年月日は西暦でも和暦でも読む(「昭和53年3月14日」)
  const birthIso = dobEntry ? isoOfWrittenDate(dobEntry.value) : null;
  const birth = dobEntry && birthIso ? { iso: birthIso, token: dobEntry.token } : null;
  /** @param {string} text @param {any[]|null} [ranges] @param {number} [documentOffset] */
  const dateOperations = (text, ranges = null, documentOffset = 0) => (maskDates
    ? collectDateOperations(text, { base: dateBase?.iso ?? null, yearLabel, ranges, documentOffset, birth }) : []);
  // 医師が文書に自分で書いた、送る記号と同じ形の字(「X年Y月Z日」「Y+2月」)。送った記号と見分けられないので戻さない
  // AI が年や月を外して書き直した形(「Y月Z日」「Z日」)も含める
  const writtenDateTokens = new Set([...String(report.document?.text || '').matchAll(new RegExp(DATE_TOKEN.source, 'gu'))]
    .flatMap((match) => [match[0], match[0].slice(Math.max(0, match[0].indexOf('Y'))), match[0].slice(Math.max(0, match[0].indexOf('Z')))]));
  // 送った日付の記号 → 元の表記(戻すときに使う)。文書の文から作り、ほかの文(診断名など)を伏せたときに足りない記号を足す
  /** @type {Map<string, { value: string, full: boolean }>} */
  const dateRestore = new Map();
  const rememberDates = (operations) => {
    for (const [token, entry] of restoreTable(operations)) {
      const known = dateRestore.get(token);
      if (!known || (!known.full && entry.full)) dateRestore.set(token, entry);
    }
  };

  // 続柄は語ごとに関係の区分の記号にする(R5。lib/mask/maskkinship.js)。「の」でつないだ続柄も句にせず語ごとに置き換える。
  // 番号は区分ごとに、送る文の中で出た順に振る。
  // 生育・生活歴を送らない設定では、その節の続柄を数えない(送る文に欠番を作らない)。節の範囲を決められないときは
  // lib/ai/prompt.js が送信を止めるので、ここでは数える範囲を狭めない
  /** @type {{ start: number, end: number }[]} */
  const omittedRanges = [];
  if (options.sendLifeHistory === false) {
    try { omittedRanges.push(lifeHistoryReplacement(report)); } catch { /* lib/ai/prompt.js で止める */ }
  }
  /** @type {Map<string, string>} 区分と同じ人の鍵 → 記号 */
  const kinshipTokens = new Map();
  /** @type {Record<string, number>} */
  const kinshipCounters = {};
  /** @type {Map<string, string>} 記号 → 元の表記(最初に出た書き方) */
  const kinshipRestore = new Map();
  const kinshipTokenFor = (operation) => {
    const key = `${operation.category}:${operation.key}`;
    if (!kinshipTokens.has(key)) {
      kinshipCounters[operation.category] = (kinshipCounters[operation.category] || 0) + 1;
      kinshipTokens.set(key, `〔${CATEGORY_LABELS[operation.category]}${kinshipCounters[operation.category]}〕`);
    }
    const token = /** @type {string} */ (kinshipTokens.get(key));
    // 前の字(亡・義など)は記号の外に書かれたまま残るので、記号は前の字を除いた書き方に戻す
    if (!kinshipRestore.has(token)) kinshipRestore.set(token, operation.surface.slice(operation.shown.length));
    return token;
  };
  // 続柄がほかの伏せ字(氏名など固有情報)と重なったら置き換えない
  /** @param {any} operation @param {(start: number, end: number) => boolean} overlaps */
  const kinshipFitting = (operation, overlaps) => {
    return overlaps(operation.start, operation.end) ? null : operation;
  };
  // 続柄の範囲に記号を当てる。送る範囲(生活歴を送らない設定の節の外)の範囲から先に、出た順に番号を振る
  // documentOffset が null のとき(文書の外の文)は、送らない節の位置と比べない
  /** @param {any[]} operations @param {number|null} [documentOffset] */
  const numberKinship = (operations, documentOffset = null) => {
    /** @param {any} operation */
    const omitted = (operation) => documentOffset !== null && omittedRanges.some((range) => Number(documentOffset) + operation.start < range.end && Number(documentOffset) + operation.end > range.start);
    const kinship = operations.filter((operation) => operation.kind === 'kinship' && !operation.plain).sort((a, b) => a.start - b.start);
    for (const operation of [...kinship.filter((item) => !omitted(item)), ...kinship.filter(omitted)]) {
      operation.replacement = operation.shown + kinshipTokenFor(operation);
    }
    return operations;
  };

  // 長い実値から先に置換して部分一致の取りこぼしを防ぐ
  const ordered = [...entries].sort((a, b) => b.value.length - a.value.length);
  // 性別の語(「女性」「女子」など)は、文字の間に目に見えない文字(ゼロ幅文字)だけを許し、空白は許さない。
  // 空白を許すと「長女 子ども」「長女 性格」のように語の境目をまたいで伏せ、続柄が崩れて元にも戻らないため
  const isGenderWord = (entry) => entry.kind === 'gender' && (GENDER_WORDS.includes(entry.value) || SCHOOL_FEMALE_WORDS.includes(entry.value));
  for (const entry of ordered) {
    entry.pattern = entry.kind === 'patient_dob' ? datePattern(entry.value)
      : entry.kind === 'patient_initial' ? initialPattern(entry.value)
      : shortInstitutionNames.has(`${entry.kind}:${entry.value}`) ? institutionShortNamePattern(entry.value, shortInstitutionNames.get(`${entry.kind}:${entry.value}`) || [])
      : isGenderWord(entry) ? new RegExp(KINSHIP_BEFORE_GENDER + [...entry.value].map(escapeRegExp).join(ZERO_WIDTH_CLASS), 'gu') : valuePattern(entry.value);
  }
  if (!yearBase) {
    // 番号を振るのは、文書のうち医師が書いた範囲の年だけ(AI へ送る全文で伏せる年。様式の固定文の年は数えない)。
    // 生年月日など、固有情報として伏せる値の中の年も数えない
    const documentText = String(report.document?.text || '');
    const entrySpans = ordered.flatMap((entry) => [...documentText.matchAll(entry.pattern)].map((match) => [match.index, match.index + match[0].length]));
    // 日付として置き換えた所の年も、年の伏せ字としては送らないので数えない
    for (const operation of dateOperations(documentText, physicianDocumentRanges)) entrySpans.push([operation.start, operation.end]);
    const years = new Set();
    for (const operation of collectYearOperations(documentText, () => '', physicianDocumentRanges)) {
      if (entrySpans.some(([start, end]) => operation.start < end && operation.end > start)) continue;
      years.add(operation.year);
    }
    for (const year of [...years].sort((a, b) => a - b)) hiddenYears.set(year, `〔年${hiddenYears.size + 1}〕`);
  }
  // 医療機関の短い名は前に漢字が続く所(別の病院の名)に一致させないが、前の語(「母」「山田」)が伏せ字になると
  // 伏せた後の文では前が「〕」になり、送信直前の検査だけが当たる。伏せ字の直後の短い名も伏せて、検査と揃える
  const shortNameEntries = ordered.filter((entry) => shortInstitutionNames.has(`${entry.kind}:${entry.value}`));
  const afterTokenPattern = new Map(shortNameEntries.map((entry) => [entry, new RegExp(`(?<=〕)(?:${valuePattern(entry.value).source})`, 'gu')]));
  /** @param {string} out @param {(entry: { kind: string, value: string }) => boolean} use */
  const maskShortNamesAfterTokens = (out, use) => {
    for (const entry of shortNameEntries) if (use(entry)) out = out.replace(/** @type {RegExp} */ (afterTokenPattern.get(entry)), () => entry.token);
    return out;
  };
  /** @param {unknown} text @param {(entry: { kind: string, value: string }) => boolean} [use] 伏せる値を選ぶ */
  const maskWith = (text, use = () => true) => {
    let out = String(text ?? '');
    for (const entry of ordered) if (use(entry)) out = out.replace(entry.pattern, () => entry.token);
    // 日付を先に決め、年の置き換えは日付と重ならない所だけ(年月日は XYZ 式の記号に丸ごと置き換える)
    const dates = dateOperations(out);
    rememberDates(dates);
    const operations = [...dates];
    const free = (operation) => !operations.some((item) => operation.start < item.end && operation.end > item.start);
    // 年の伏せ字の番号は、日付に重ならない(送る)年にだけ振る
    for (const operation of collectYearOperations(out, () => '')) {
      if (free(operation)) operations.push({ ...operation, replacement: yearLabel(operation.year) });
    }
    for (const operation of [...collectWeekdayOperations(out, weekdayToken)]) {
      if (free(operation)) operations.push(operation);
    }
    for (const operation of collectKinshipOperations(out, null, 0, { words: true })) {
      const fitting = kinshipFitting(operation, (start, end) => !free({ start, end }));
      if (fitting) operations.push(fitting);
    }
    return maskShortNamesAfterTokens(applyMaskOperations(out, numberKinship(operations)), use);
  };
  // 文書の文の一部(本文の節・表紙の欄・診断名)は、AI へ送った文書の文と同じ置き換えにする(医師の範囲が
  // 文書の文で決まるため。別に伏せると、送った文と引用を照らす文で日付の記号が食い違う)。文書にない文は単独で伏せる
  const documentText = String(report.document?.text || '');
  /** @type {any[]|null} */
  let documentOperationsCache = null;
  const wholeDocumentOperations = () => (documentOperationsCache ??= documentMaskOperations(documentText));
  const mask = (text) => {
    const source = String(text ?? '');
    const at = source && documentText ? documentText.indexOf(source) : -1;
    if (at < 0) return maskWith(source);
    const end = at + source.length;
    const inside = wholeDocumentOperations().filter((operation) => operation.start >= at && operation.end <= end)
      .map((operation) => ({ ...operation, start: operation.start - at, end: operation.end - at }));
    // 文の端で途中から切れた置き換え(文書の中ではもっと長い伏せ字)があれば、単独で伏せる
    if (wholeDocumentOperations().some((operation) => operation.start < end && operation.end > at && (operation.start < at || operation.end > end))) return maskWith(source);
    return applyMaskOperations(source, inside);
  };
  const containsKnownValue = createKnownValueCheck(ordered);
  // 文書全文では、空テンプレートとの差分から医師が入力した範囲だけ年を相対化する。
  // テンプレート固定文や和暦併記の西暦年はそのまま残す。
  // replacements は、伏せ字のほかに置き換える範囲(様式の注書きを目印にする。lib/mask/templatenotes.js)で、
  // 元の文の位置の [{ start, end, replacement }]。重なる伏せ字の置き換えは捨てる(その範囲は送らない)
  const maskDocument = (text, replacements = []) => {
    const source = String(text ?? '');
    const inside = (operation) => replacements.some((range) => operation.start < range.end && operation.end > range.start);
    return applyMaskOperations(source, [...documentMaskOperations(source).filter((operation) => !inside(operation)), ...replacements]);
  };
  // 元テキスト上の置換範囲を返す。長い固有情報を優先し、同じ箇所を二重に置換しない。
  const documentMaskOperations = (text, documentOffset = 0) => {
    const source = String(text ?? '');
    const operations = [];
    const overlaps = (start, end) => operations.some((item) => start < item.end && end > item.start);
    for (const entry of ordered) {
      for (const match of source.matchAll(entry.pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        if (!overlaps(start, end)) operations.push({ start, end, replacement: entry.token, kind: entry.kind });
      }
    }
    // 日付は固有情報(生年月日)と重ならない所だけ、年より先に置き換える
    for (const operation of dateOperations(source, physicianDocumentRanges, documentOffset)) {
      if (!overlaps(operation.start, operation.end)) operations.push(operation);
    }
    // 置き換えの文は、固有情報との重なりを除いてから作る(先に作ると、生年月日の中の年にも伏せ字の番号を振ってしまう)
    for (const { start, end, kind, year } of collectYearOperations(source, () => '', physicianDocumentRanges, documentOffset)) {
      if (!overlaps(start, end)) operations.push({ start, end, replacement: yearLabel(year), kind });
    }
    // 曜日と続柄は、固有情報(氏名の「和夫」)と重ならない所だけ
    for (const operation of [...collectWeekdayOperations(source, weekdayToken, physicianDocumentRanges, documentOffset)]) {
      if (!overlaps(operation.start, operation.end)) operations.push(operation);
    }
    for (const operation of collectKinshipOperations(source, physicianDocumentRanges, documentOffset, { words: true })) {
      const fitting = kinshipFitting(operation, overlaps);
      if (fitting) operations.push(fitting);
    }
    // 伏せ字(「〕」で終わる置き換え)の直後の医療機関の短い名も伏せる(maskWith の maskShortNamesAfterTokens と同じ理由。
    // 年の「X年」の直後は、元の文で前が漢字なのと同じに扱う)
    for (const entry of shortNameEntries) {
      const pattern = new RegExp(valuePattern(entry.value).source, 'gu');
      for (const match of source.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        if (operations.some((item) => item.end === start && String(item.replacement).endsWith('〕')) && !overlaps(start, end)) operations.push({ start, end, replacement: entry.token, kind: entry.kind });
      }
    }
    return numberKinship(operations, documentOffset).sort((a, b) => a.start - b.start || b.end - a.end);
  };
  const unmask = createUnmask({ entries, dateRestore, dateIso: dateBase?.iso ?? null, writtenDateTokens, admissionYear, hiddenYears, kinshipRestore });
  const unmaskQuote = createQuoteRestorer({ documentText, documentOperations: wholeDocumentOperations, unmask });

  // 実名らしき候補は、「女子」「男子」を伏せる前の文で探す。「東京女子大学病院」の「女子」を先に伏せると、
  // 伏せ字の後ろの「大学病院」だけが残って一般名詞に見え、施設名を候補として拾えなくなるため。
  // 「男性」「女性」は候補の側が一般の語として扱う決まり(GENERIC_NAME_WORDS など)なので、今までどおり伏せてから探す
  // 日付の記号を戻す対応は、文書の文(医師が書いた範囲)の置き換えから先に作る(同じ記号は文書に出た表記に戻す)
  rememberDates(documentMaskOperations(String(report.document?.text || '')).filter((operation) => operation.kind === 'date'));
  const unresolved = detectBodyNameCandidates(report, ordered,
    (text) => maskWith(text, (entry) => !(entry.kind === 'gender' && SCHOOL_GENDER_WORDS.has(entry.value))));
  // yearMode: 'relative'(X年 の相対年)か 'hidden'(基準の年がなく〔年1〕… に伏せた)。指示文の区分の言い方を変えるのに使う
  return { report, entries, mask, maskDocument, documentMaskOperations, unmask, unmaskQuote, containsKnownValue, unresolved, safe: unresolved.length === 0, yearMode: yearBase ? 'relative' : 'hidden', yearBaseSource: yearBase?.source ?? null,
    // dateMode: 'xyz'(基準日からの年・月・日の差)・'hidden'(基準日がなく〔日付〕に伏せた)・'off'(日付を変えない設定)
    dateMode: !maskDates ? 'off' : (dateBase ? 'xyz' : 'hidden') };
}


module.exports = { COVER_TARGETS, buildMask };
