'use strict';

// AI へ送る文の日付を、基準日からの年・月・日それぞれの数の差(XYZ 式。X年Y+2月Z-12日)にする置き換え(R5)。
// 年は暦の年の差(年だけの書き方の X-1年 と同じ数)、月は月の数字の差、日は日の数字の差。月日は一意に決まらず、
// 期間の長さ(何か月・何日)と前後はおおよそ読める。
// - 年月日のそろった日付: X±a年Y±b月Z±k日(基準日そのものは X年Y月Z日)
// - 年と月だけ(「2024年5月頃」「2024年5月下旬」): X±a年Y±b月(「頃」「下旬」の字は残す)
// - 年の書かれない月日・月・日(「5月3日」「4/1」「同月15日」「翌年3月」「、20日に」): 書かれた部分だけ(Y±b月Z±k日・Y±b月・Z±k日)。
//   年は補わない(「同月」「翌年」の字は残す)
// - 基準日がないとき(表紙から読めない): 〔日付〕
// 時刻・相対の書き方(同日・翌日・3日後)・月齢(1歳6月)・薬の量(1/2錠・8mg/日)は変えない。
// 置き換えの範囲は元の文の上の位置で返し、当てるのは呼ぶ側(lib/mask/mask.js)。

const { isoOf } = require('../docx/datemath');
// 年の書き方(西暦・和暦・和暦の頭文字・併記)の読み取りは lib/docx/years.js(Word のコメントの位置決めと共通)
const { N, GAP, ERA, ERA_NUMBER, YEAR_KANJI, toNumber, yearOf } = require('../docx/years');

// 区切りの「-」に使われる字(ハイフン・全角・ダッシュ・マイナス)
const DASH = '\\-－‐‑‒–—―−ー';
// 取りこぼしの網: 年・月・日の字の間にほかの字が入った書き方。上の形で置き換えきれなかった所は〔日付〕にする
const LOOSE = [
  // 2桁の年(「24年5月20日」)。年の数字が実の年の下2桁なので残さない
  new RegExp(`(?<![0-9０-９])${N}{2}${GAP}年${GAP}${N}{1,2}${GAP}月${GAP}${N}{1,2}${GAP}日`, 'gu'),
  new RegExp(`(?:[12１２]${N}{3}|${ERA}[^\\n0-9０-９]{0,2}?(?:${N}{1,2}|元))[^\\n0-9０-９。、]{0,6}?年[^\\n0-9０-９。、]{0,3}?${N}{1,2}[^\\n0-9０-９。、]{0,3}?月[^\\n0-9０-９。、]{0,3}?${N}{1,2}[^\\n0-9０-９。、]{0,3}?日`, 'gu'),
  new RegExp(`(?<![0-9０-９])${N}{4}[^\\n0-9０-９]{0,2}?[/／.．${DASH}][^\\n0-9０-９]{0,2}?${N}{1,2}[^\\n0-9０-９]{0,2}?[/／.．${DASH}][^\\n0-9０-９]{0,2}?${N}{1,2}(?![0-9０-９])`, 'gu'),
];
// 期間の日数・回数の「日」(3日間・3日後・3日目・1日3回・1日10mg)は日付ではない。後ろの時刻(「3日 10時」「3日10:00」)は日付のまま
const NOT_DAY_COUNT = `(?!${GAP}(?:間|後|目|以内|以上|未満|以下|ぶり|分|おき|毎|ごと|程度|ほど|前後|半|${N}+${GAP}(?:回|錠|包|mg|ｍｇ|g|ｇ|mL|ml|単位|本|杯|時間|日|週|か月|ヶ月)))`;
// 月の付いた日付(「7月3日」)の後ろ。月が付けば日数・回数の「日」ではないので、量・回数・「前後」が続いても日付(「7月3日 2回目」
// 「7月10日 10mgに増量」「5月10日前後」)。期間の言い方(「7月3日間」は書かないが、念のため「間」)だけ除く
const NOT_MONTH_DAY_COUNT = `(?!${GAP}(?:間|以内|ぶり|おき))`;
// 並べた日(「10・11日」「10、11、12日」)
const DAY_LIST = `(?<d>${N}{1,2})(?<dl>(?:${GAP}[・、，,]${GAP}${N}{1,2})*)${GAP}日`;
// 月の付いた日の並び・範囲(「5月10・11・12日」「5月3〜6日」)
const MONTH_DAY_LIST = `(?<d>${N}{1,2})(?<dl>(?:${GAP}[・、，,〜～~${DASH}]${GAP}${N}{1,2})*)${GAP}日`;
// 区切った日付の後ろの日だけの並び(「5/10・11」)。時刻・回数・量・単位の続く数(「5/10、11時」)と、次の区切った日付は除く
const SLASH_DAY_LIST = `(?<dl>(?:${GAP}[・、，,]${GAP}${N}{1,2}(?![0-9０-９.．/／:：]|${GAP}(?:[A-Za-zＡ-Ｚａ-ｚμµ%％℃㎎㎖㏄㏏]|日|時|歳|才|回|錠|包|本|袋|枚|管|個|杯|滴|剤|単位|カプセル|アンプル|ミリ|キロ|倍|度|秒|割|階|番|号|つ|ｍｇ|ｇ|点|人|名|例|件|分|か月|ヶ月|週|年|月)))*)`;
// 月の範囲・並び(「5〜6月」「5・6・7月」)の前の月
const MONTH_HEAD = `(?<mh>(?:${N}{1,2}${GAP}[〜～~・、${DASH}]${GAP})+)?`;
// 医師が自分で伏せて書いた「Y+2月」「Z-12日」の数字(送る記号と同じ形)は日付として拾わない
const NOT_TOKEN = `(?<![XYZＸＹＺ]${GAP}[+＋－−\\-]${GAP})`;
// 年の書かれない月日の前の「同年」「翌年」など(年の決め方に使い、置き換える範囲に含める)
const YEAR_WORD = `(?:(?<yw>同年|当年|翌年|前年|昨年|去年|同)${GAP}(?:の${GAP})?)?`;

// 区切った日付の和暦の年(「S53」「S.53」「平成27」)。頭文字の後ろの点は年の数が続くときだけ
const SEPARATED_ERA = `(?<lt>[RHSTＲＨＳＴrhstｒｈｓｔ])(?:${GAP}[.．](?=${GAP}${N}))?${GAP}(?<ly>${N}{1,2}|元)|(?<era>${ERA})${GAP}(?<ey>${ERA_NUMBER})`;

const PATTERNS = {
  // 2024年5月3日・令和6年5月3日・2024年（令和6年）5月3日・R6年5月3日・2024年5月10・11日
  fullKanji: new RegExp(`${YEAR_KANJI}${GAP}(?<m>${N}{1,2})${GAP}月${GAP}${MONTH_DAY_LIST}${NOT_MONTH_DAY_COUNT}`, 'gdu'),
  // 西暦か和暦の頭文字(R・H・S)の年・月・日を「/」「.」「-」で区切った日付(区切りは同じ字)
  fullSeparated: new RegExp(`(?<![0-9０-９A-Za-zＡ-Ｚａ-ｚ.．/／${DASH}])(?:(?<w>[12１２]${N}{3})|${SEPARATED_ERA})${GAP}(?<sep>[/／.．${DASH}])${GAP}(?<m>${N}{1,2})${GAP}\\k<sep>${GAP}(?<d>${N}{1,2})(?![0-9０-９]|[.．/／][0-9０-９])${SLASH_DAY_LIST}`, 'gdu'),
  // 2024年5月・2024年5月頃・2024年5〜6月(日が続くものは上で拾う)。「頃」「下旬」の字は置き換えない
  yearMonth: new RegExp(`${YEAR_KANJI}${GAP}${MONTH_HEAD}(?<m>${N}{1,2})${GAP}月(?!${GAP}${N})`, 'gdu'),
  // 区切った年と月(「2024/5」「H27.4」「S.53.3」「平成27.4」)と、後ろに並べた月(「2024/5〜6」「2024/5・6」)。
  // 西暦は19・20で始まる4桁だけで、前が英字(「CK 2010.5」「ver 2019.5」)・量や検査の値の語(「体重2010.5」「尿量1950.5」)のものは除く。
  // 日が続くもの・量・単位(英字を含む)の続く数は除く
  yearMonthSeparated: new RegExp(`(?<![0-9０-９A-Za-zＡ-Ｚａ-ｚ.．/／${DASH}])(?:(?<![A-Za-zＡ-Ｚａ-ｚ]${GAP})(?<!(?:体重|身長|量|値|スコア|得点|点数|数|率|圧|温|BMI)${GAP})(?<w>(?:19|20|１９|２０)${N}{2})|${SEPARATED_ERA})${GAP}[/／.．]${GAP}(?<m>${N}{1,2})(?<ml>(?:${GAP}[〜～~・、${DASH}]${GAP}${N}{1,2}(?![0-9０-９.．/／]))*)(?![0-9０-９]|${GAP}[/／.．${DASH}]${GAP}${N}|${GAP}(?:[A-Za-zＡ-Ｚａ-ｚμ%％℃]|ｍｇ|ｇ|点|錠|歳|か月|ヶ月|年|月|日))`, 'gdu'),
  // 年のない月日(5月3日・翌年1月3日)。月齢・期間(1歳6月3日・3か月)の数字は拾わない
  monthDay: new RegExp(`${YEAR_WORD}(?<![0-9０-９歳ヶケカか箇個])${NOT_TOKEN}(?<m>${N}{1,2})${GAP}月${GAP}${MONTH_DAY_LIST}${NOT_MONTH_DAY_COUNT}`, 'gdu'),
  // 同月15日・翌月3日・前月20日
  relativeMonthDay: new RegExp(`(?<rel>同|翌|前|先|当)${GAP}月${GAP}${MONTH_DAY_LIST}${NOT_MONTH_DAY_COUNT}`, 'gdu'),
  // 年のない「5/3」。分数・量・点数(1/2錠・8mg/日・24/30点・NRS 3/10・4/5例)は拾わない
  monthDaySlash: new RegExp(`(?<![0-9０-９A-Za-zＡ-Ｚａ-ｚ.．/／${DASH}:：]|[A-Za-zＡ-Ｚａ-ｚ]${GAP})${NOT_TOKEN}(?<m>${N}{1,2})${GAP}[/／]${GAP}(?<d>${N}{1,2})(?![0-9０-９.．/／]|${GAP}(?:錠|量|包|本|回|杯|袋|枚|管|A|T|C|mg|mL|ml|g|μg|ｍｇ|ｇ|%|％|点|程度|倍|ずつ|分|に減|に増|日分|人|名|件|例|時間|以下|以上))${SLASH_DAY_LIST}`, 'gdu'),
  // 年のない月(5月・翌年3月・5〜6月)。月齢(1歳6月・生後6月)・期間(3か月・6月間)・回数(毎月)は拾わない
  monthOnly: new RegExp(`${YEAR_WORD}(?<![0-9０-９歳ヶケカか箇個第毎週]${GAP})(?<!生後${GAP})${NOT_TOKEN}${MONTH_HEAD}(?<m>${N}{1,2})${GAP}月(?!${GAP}(?:${N}|間|齢|目|以内|以上|ぶり|経過|分|おき|ごと))`, 'gdu'),
  // 直前の日付と同じ文で、つなぎの字のあとに日だけ書いた日(「4月15日に入院し、20日に隔離」「4月20日・25日」「、20・21日」)。
  // 日数の言い方(「3日で軽快」「3日にわたり」「1日に3回」「1日中」「2日連続」「3日かけて」「10日余り」)は除く
  dayOnly: new RegExp(`(?<=[、，,・〜～~${DASH}と]${GAP})(?<![0-9０-９月/／.．])${NOT_TOKEN}${DAY_LIST}${NOT_DAY_COUNT}(?!${GAP}(?:に${GAP}${N}|で|中|連続|続|かけ|余り|あまり|にわた|を要|くらい|ぐらい))`, 'gdu'),
};
// 法令の施行・公布など公の日付(「改正法（2024年4月1日施行）」「2024年4月1日以後に入院した者」)。患者のことではなく、
// 差にすると AI が実の日付を知っていることから基準日が分かってしまうので、元のまま送る。
// - 施行・公布・改正が続き、同じ文に法令の語があるもの(検査・治療を「施行した」は患者の日付なので除く)
// - 法改正の境の日(2014年・2022年・2023年・2024年・2026年の4月1日と前日)に「以後・以降・以前・より前・の改正」が続くもの
// 「まで」「から」「より」だけが続くものは、法改正の境の日のときだけ決めきれない日付にする(isPublicDate)
const PUBLIC_AFTER = `(?<after>${GAP}(?:から|より|に|の)?${GAP}(?:施行|公布|改正|以後|以降|以前|より前|まで|から|より))`;
const PUBLIC_DATES = [
  new RegExp(`(?:${YEAR_KANJI}${GAP})?(?<pm>${N}{1,2})${GAP}月${GAP}(?<pd>${N}{1,2})${GAP}日${PUBLIC_AFTER}`, 'gu'),
  // 区切った書き方(「2024/4/1施行」「R6.4.1施行」)
  new RegExp(`(?<![0-9０-９A-Za-zＡ-Ｚａ-ｚ.．/／${DASH}])(?:(?<w>[12１２]${N}{3})|${SEPARATED_ERA})${GAP}(?<sep>[/／.．${DASH}])${GAP}(?<pm>${N}{1,2})${GAP}\\k<sep>${GAP}(?<pd>${N}{1,2})${PUBLIC_AFTER}`, 'gu'),
];
// 法令の名前のすぐ後ろの括弧の中の日付(「改正精神保健福祉法（2022年12月16日公布）」)。その日付は法令のことなので、
// 同じ文に患者の出来事の語(「…に基づき入院した」)があっても公の日付とみる
// 法令の名前は法令を指す言い方だけで見る。治療の名前の「法」(「電気けいれん療法」「自律訓練法」「内観法」)は
// 患者に行ったことなので、その日付は患者の日付。括弧の外でも、法令の名前のすぐ後ろ(「…法は」「…法は、」「…法により、」
// 「…法 」)の日付は法令の日付。ただし日付の後ろの句(読点・括弧の閉じまで)に患者の出来事の語があるもの
// (「…法、5月3日に施行された隔離」)と、日付を囲む括弧の直前が患者の出来事の語のもの(「隔離（…法、…施行）」)は患者の日付
const LAW_NAME = '(?:福祉|保健|医療|観察|支援|基本|保護|対策|防止|保険|衛生|権利|処遇|促進|措置|改正|本|同|新|旧|刑|民|憲)法|法律|法令|条例|省令|政令|告示|施行令|施行規則|局長通知|課長通知';
const AFTER_LAW_NAME = new RegExp(`(?:${LAW_NAME})[ \\t　]*(?:(?:の(?:一部)?改正)?[ \\t　]*[（(][^（()）]{0,30}|(?:により|では|で)?の?(?:施行日|公布日)?[はがも]?[、，：:]?)[ \\t　]*$`, 'u');
// 法令の語。「療法」「方法」「法的」の「法」に当たらないよう、法令を指す言い方だけにする
const LAW_WORDS = new RegExp(`${LAW_NAME}|法第|改正法`, 'u');
// 患者の出来事の語(同じ文にあれば、その日付は患者の日付とみる)
const PATIENT_EVENT = /隔離|拘束|制限|入院|退院|外泊|外出|転棟|転院|帰宅|面会|受診|初診|診察|告知|解除|投与|検査|治療|療法|ECT|電気けいれん/u;
// 法改正の境の日と前日。AI へ示す時期の目印の日付と、AI が知っている改正の日(成年年齢の引き下げ 2022年、共同親権の民法の改正 2026年を含む)。
// 医師が書いた境の日を置き換えると、AI の知る実の日付から基準日が分かるため
const LAW_BOUNDARIES = new Set(['2014-04-01', '2014-03-31', '2022-04-01', '2022-03-31', '2023-04-01', '2023-03-31', '2024-04-01', '2024-03-31', '2026-04-01', '2026-03-31']);
// 日付のすぐあとに書かれやすい出来事の語(「治療薬」「治療効果」「検査値」は出来事でない)
const STRONG_EVENTS = '(?:医療保護|措置|緊急措置|応急|任意|再)?入院|退院|外泊|外出|受診|初診|再診|面会|隔離|拘束|解除|転院|転棟|来院|診察|告知|発症|再燃|帰宅|治療(?![薬効])|加療|手術|検査(?!値)';
// 服薬・投薬は薬の量のあと(「眠前1/2服薬」)にも書くので、飲む時・薬の名前のあとでは日付の手がかりにしない
const DATE_EVENTS = `${STRONG_EVENTS}|服薬|投薬|内服|服用|処方|導入`;
// 日付の少し後ろの施行・公布・改正(「施行し」は患者に行ったことなので除く)。同じ文に法令の語があれば法令の日付かもしれない
// (「…日に、改正法が施行された」の読点1つと、正式な長い法律の名前を挟むものも拾う)
const LAW_AFTER = new RegExp(`^${GAP}(?:から|より|に|の|付)?${GAP}[、，]?[^、。，,\\n\\r]{0,40}?(?:施行|公布|改正)(?![ \\t　]*し)`, 'u');
// 日付のすぐ前の施行・公布・改正(「改正法の施行日（2020年4月1日）」「同法の施行は2020年4月1日」「法の改正（…）」)
const LAW_BEFORE = /(?:施行|公布|改正)日?(?:は|である|が|の|：|:)?[ \t　]*[（(]?[ \t　]*$/u;
const RANGE_JOIN = new RegExp(`^${GAP}[〜～~${DASH}・、，,]${GAP}$`, 'u');
// 範囲の終わり(「〜6日」「〜6月2日」「から6月2日」「-4/5」「〜12」)。日だけの終わりは「から」では取らない(「から6日」は日数かもしれない)
// 範囲の始まりの日付の後ろの曜日の括弧(「5/24(金)-5/26(日)」)。数字を含まない短い括弧だけ
const WEEKDAY_PAREN = `(?:${GAP}[（(［\\[【][^）)\\]］】0-9０-９\\n]{1,9}[）)\\]］】])?`;
const RANGE_TAIL = new RegExp(`^${WEEKDAY_PAREN}${GAP}(?:(?<tilde>[〜～~${DASH}])|(?<kara>から|より))${GAP}(?:(?<m>${N}{1,2})${GAP}月${GAP})?(?<d>${N}{1,2})${GAP}日${NOT_DAY_COUNT}`, 'u');
// 区切った日付の後ろの終わりは、後ろが文の区切り・助詞のときだけ(「〜3か月」「〜2週間」「-3kg」は日付でない)。
// 「-」でつなぐときは月まで書いたもの(「-4/5」)だけ(「-3」は数の幅かもしれない)
// 終わりに月まで書いたもの(「-5/12」「〜5/12」)は、後ろの字を問わず日付
const RANGE_TAIL_SLASH_MONTH = new RegExp(`^${WEEKDAY_PAREN}${GAP}(?<conn>[〜～~${DASH}])${GAP}(?<m>${N}{1,2})${GAP}[/／.．]${GAP}(?<d>${N}{1,2})(?![0-9０-９/／.．])`, 'u');
const RANGE_TAIL_SLASH = new RegExp(`^${WEEKDAY_PAREN}${GAP}(?<conn>[〜～~${DASH}])${GAP}(?:(?<m>${N}{1,2})${GAP}[/／.．]${GAP})?(?<d>${N}{1,2})(?=${GAP}(?:[、。，,）)」』\\]\\n]|に|から|まで|の|は|を|頃|ごろ|${DATE_EVENTS}|$))`, 'u');
// 分数として書かれやすい形。後ろに日付の言い方が続くときだけ日付とみる
const FRACTIONS = new Set(['1/2', '1/3', '2/3', '1/4', '3/4']);
// 日付の言い方: 曜日・「から」「まで」「より」「頃」・出来事の語(「に」の有無を問わない)・範囲や並べた日(「〜1/5」「、1/3」)。
// ただし「から」「より」「まで」のあとに量の変え方(増量・減量・漸増・開始・錠・mg・「1/4へ減量」)が続くものは薬の量(「1/2から増量」)
const DOSE_CHANGE = '増量|減量|漸増|漸減|開始|再開|始め|内服|服用|投与|減ら|増や|の増量|の減量';
const DATE_CONTEXT_AFTER = new RegExp(`^${GAP}(?:[（(［\\[](?:[月火水木金土日]|[A-Za-z]{3})|(?:から|まで|より)(?!${GAP}(?:[0-9０-９.．/／]+${GAP}(?:錠|mg|ｍｇ|g|ｇ|包|A|T|[へに]${GAP}(?:減|増))|${DOSE_CHANGE}))|頃|ごろ|夜間|未明|深夜|午前|午後|夕方|(?:朝|昼|夕|夜)${GAP}(?:(?:より|から|に)(?!${GAP}(?:${DOSE_CHANGE}|服薬|投薬))|まで|頃|ごろ|${STRONG_EVENTS})|(?:[にはの、，,](?!${GAP}(?:して|とし|割))${GAP}(?:[^、。，,\\n\\r0-9０-９量]{0,20}?(?:${DATE_EVENTS})))|(?:${DATE_EVENTS})|の外来|[〜～~]${GAP}${N}{1,2}${GAP}(?:日|${DATE_EVENTS})|[〜～~${DASH}、，,・]${GAP}${N}{1,2}${GAP}[/／]${GAP}${N}{1,2}(?![0-9０-９]|${GAP}(?:錠|mg|ｍｇ|g|ｇ|包|A|T|量|ずつ|に減|に増|[${DASH}]${GAP}[0-9０-９])))`, 'u');
// 分数の形の直前が飲む時・薬の名前(カタカナ)なら薬の量(「眠前1/2」「リスペリドン1/2から」「朝1/2-1/2-0」)。
// 「翌朝」「同日夕」「翌日朝」は経過の言い方なので飲む時とみない。後ろにすぐ出来事の語(「に退院」)が続くときも日付
const DOSE_BEFORE = /(?:(?<![翌同当今昨明前毎]|[翌同当前]日)(?:朝|昼|夕)|眠前|寝前|就寝前|頓用|頓服|食前|食後|各|[ァ-ヶｦ-ﾟー]{2,}(?:OD)?(?:錠|散|液|細粒)?)[ \t　]*$/u;
const EVENT_RIGHT_AFTER = new RegExp(`^${GAP}(?:に${GAP})?(?:${STRONG_EVENTS})`, 'u');
// 並べた分数の形(「1/2、1/3は外泊」)の2つ目は、1つ目が日付なら日付
const FRACTION_LIST_JOIN = new RegExp(`^${GAP}[、，,・]${GAP}$`, 'u');
// 公の日付か患者の日付か決めきれない日付・基準日がない日付の記号(元が1つに決まらないので戻さない)
const UNKNOWN_DATE = '〔日付〕';


// 送った日付の記号(X-1年Y+2月Z-12日・Y+2月Z-12日・Y-1月・Z+3日)。年だけ(X-1年)は年の置き換えの記号なので含めない
const SIGNED = '(?:[+-][0-9]+)?';
const DATE_TOKEN = new RegExp(`(?<![A-Za-zＡ-Ｚａ-ｚ])(?:X${SIGNED}年Y${SIGNED}月(?:Z${SIGNED}日)?|Y${SIGNED}月(?:Z${SIGNED}日)?|Z${SIGNED}日)`, 'gu');

// 差の書き方(0 は X年・Y月・Z日)
const signed = (letter, delta, unit) => `${letter}${delta === 0 ? '' : `${delta > 0 ? '+' : ''}${delta}`}${unit}`;

/** @typedef {{ start: number, end: number, replacement: string, kind: string, original: string, restorable: boolean, full: boolean, relative?: boolean, isPublic?: boolean }} DateOperation */

/**
 * 文の中の日付を、基準日からの年・月・日の差(XYZ 式)か〔日付〕にする置き換えの範囲を返す。
 * @param {string} text
 * @param {{ base: string|null, yearLabel: (year: number) => string, ranges?: {start: number, end: number}[]|null, documentOffset?: number, birth?: { iso: string, token: string }|null }} options
 *   base は基準日(YYYY-MM-DD。なければ null)、yearLabel は年の部分の書き方(年だけの書き方と同じ X-1年)、
 *   ranges があれば医師が書いた範囲の日付だけ
 * @returns {DateOperation[]}
 */
function collectDateOperations(text, { base, yearLabel, ranges = null, documentOffset = 0, birth = null }) {
  const source = String(text);
  const [baseMonth, baseDay] = base ? [Number(base.slice(5, 7)), Number(base.slice(8, 10))] : [0, 0];
  const birthParts = birth ? { year: Number(birth.iso.slice(0, 4)), month: Number(birth.iso.slice(5, 7)), day: Number(birth.iso.slice(8, 10)) } : null;
  /** @type {DateOperation[]} */
  const operations = [];
  // 元のまま送る公の日付(PUBLIC_DATES)。置き換えも取りこぼしの網も当てない
  // 表紙の生年月日と同じ日は、境の日などの公の日付の書き方でも、生年月日として伏せる(下の年月日の置き換え)
  const birthDay = (match) => {
    const groups = /** @type {Record<string, string>} */ (match.groups);
    const year = yearOf(groups);
    return Boolean(birth && year && validIso(year, toNumber(groups.pm), toNumber(groups.pd)) === birth.iso);
  };
  const publicMatches = PUBLIC_DATES.flatMap((pattern) => [...source.matchAll(pattern)]).filter((match) => !birthDay(match))
    .map((match) => ({ match, judged: isPublicDate(source, match) }));
  const kept = publicMatches.filter(({ judged }) => judged === 'public')
    .map(({ match }) => ({ start: /** @type {number} */ (match.index), end: /** @type {number} */ (match.index) + match[0].length }));
  // 公の日付か患者の日付か決めきれない日付(法令の語と患者の出来事の語が近くにある)は〔日付〕にする。XYZ 式にすると、
  // 公の日付だったときに基準日が分かり、元のままにすると、患者の日付だったときにその日付が送られるため
  const uncertain = publicMatches.filter(({ judged }) => judged === 'uncertain')
    .map(({ match }) => ({ start: /** @type {number} */ (match.index), end: /** @type {number} */ (match.index) + match[0].length - String(match.groups?.after ?? '').length }));
  const taken = (start, end) => [...operations, ...kept].some((item) => start < item.end && end > item.start);
  // 医師が書いたか: 日付の数字のどれかが医師の範囲に入る(年の置き換えと同じく、数字の位置で見る。様式の「年 月 日」の字は様式の側)
  const physician = (start, end) => {
    if (!ranges) return true;
    for (const digits of source.slice(start, end).matchAll(/[0-9０-９]+/gu)) {
      const from = documentOffset + start + /** @type {number} */ (digits.index);
      const to = from + digits[0].length;
      if (ranges.some((range) => from >= range.start && to <= range.end)) return true;
    }
    return false;
  };
  // 書かれた部分(年・月・日)だけを差にする。基準日がない・月日の数が範囲の外なら〔日付〕
  /** @param {{ year?: number|null, month?: number|null, day?: number|null }} parts */
  const render = ({ year = null, month = null, day = null }) => {
    if (!base || (month !== null && (month < 1 || month > 12)) || (day !== null && (day < 1 || day > 31))) return null;
    return `${year === null ? '' : yearLabel(year)}${month === null ? '' : signed('Y', month - baseMonth, '月')}${day === null ? '' : signed('Z', day - baseDay, '日')}`;
  };
  // full は年月日を書いた表記(同じ記号を戻すときに先に使う)。relative は「同月」「同年」「日だけ」(直前の日付に結びつく書き方)。
  // original は戻すときの表記。並びの前の項(「10・11日」の「10」、「5〜6月」の「5」)のように単位の字が後ろにあるものは、
  // 記号の単位の字(日・月)を足す(区切り記号で書いた「4/5」には足さない)
  /** @param {number} start @param {number} end @param {string|null} replacement @param {{ full?: boolean, relative?: boolean }} [flags] */
  const push = (start, end, replacement, { full = false, relative = false } = {}) => {
    const written = source.slice(start, end);
    const unit = replacement?.at(-1) ?? '';
    const original = /[日月]/u.test(unit) && /[0-9０-９]$/u.test(written) && !new RegExp(`[/／.．${DASH}]`, 'u').test(written) ? written + unit : written;
    operations.push({ start, end, replacement: replacement ?? UNKNOWN_DATE, kind: 'date', original, restorable: replacement !== null, full, relative });
  };
  const span = (match, name) => /** @type {[number, number]} */ (/** @type {any} */ (match).indices.groups[name]);
  // 並びの数字(「10・11・12日」「5・6・7月」「5/10・11」)。head は先頭の数字の組の名前、list は続く並びの組の名前
  /** @returns {{ start: number, end: number, value: number }[]} */
  const numbersIn = (from, text) => [...String(text ?? '').matchAll(/[0-9０-９]+/gu)]
    .map((run) => ({ start: from + /** @type {number} */ (run.index), end: from + /** @type {number} */ (run.index) + run[0].length, value: toNumber(run[0]) }));
  const dayItems = (match) => {
    const [dayStart, dayEnd] = span(match, 'd');
    return [{ start: dayStart, end: dayEnd, value: toNumber(match.groups.d) }, ...(match.groups.dl ? numbersIn(span(match, 'dl')[0], match.groups.dl) : [])];
  };
  const monthItems = (match) => {
    const [monthStart, monthEnd] = span(match, 'm');
    return [...(match.groups.mh ? numbersIn(span(match, 'mh')[0], match.groups.mh) : []), { start: monthStart, end: monthEnd, value: toNumber(match.groups.m) },
      ...(match.groups.ml ? numbersIn(span(match, 'ml')[0], match.groups.ml) : [])];
  };
  // 並びを1項ずつ置き換える。最初の項は first(年・月の字を含む所)から、最後の項は単位の字(日・月)まで。最初の項だけ年・月を書く
  /** @param {number} first @param {{ start: number, end: number, value: number }[]} items @param {number} end @param {(value: number, index: number) => string|null} renderItem @param {{ full?: boolean, relative?: boolean }} [flags] */
  const pushList = (first, items, end, renderItem, { full = false, relative = false } = {}) => {
    items.forEach((item, index) => {
      push(index === 0 ? first : item.start, index === items.length - 1 ? end : item.end, renderItem(item.value, index), { full: full && index === 0, relative });
    });
  };

  // 年まで書かれた年月日。並べた日(「10・11・12日」「3〜6日」)と範囲の終わり(「〜6日」)も置き換える
  for (const kind of ['fullKanji', 'fullSeparated']) {
    for (const match of source.matchAll(PATTERNS[kind])) {
      const start = /** @type {number} */ (match.index);
      const groups = /** @type {Record<string, string>} */ (match.groups);
      const end = start + match[0].length;
      if (taken(start, end) || !physician(start, end)) continue;
      const year = yearOf(groups);
      const month = toNumber(groups.m);
      const items = dayItems(match);
      // 表紙の生年月日と同じ日を和暦・略記(「昭和60年6月10日」「S60.6.10」)で書いたものは、生年月日の伏せ字にする
      // (差にすると、基準日から生まれた月日が分かるため)
      if (birth && validIso(year, month, items[0].value) === birth.iso) {
        const firstEnd = items.length === 1 ? end : items[0].end;
        operations.push({ start, end: firstEnd, replacement: birth.token, kind: 'patient_dob', original: source.slice(start, firstEnd), restorable: false, full: false });
        // 並べた後ろの日は、差から生まれた日と基準日の日の関係が分かるので〔日付〕
        items.slice(1).forEach((item, index) => push(item.start, index === items.length - 2 ? end : item.end, null));
        continue;
      }
      pushList(start, items, end, (day, index) => render(index === 0 ? { year, month, day } : { day }), { full: true });
      if (items.length === 1) pushTail(end, kind === 'fullSeparated');
    }
  }
  for (const match of [...source.matchAll(PATTERNS.yearMonth), ...source.matchAll(PATTERNS.yearMonthSeparated)]) {
    const start = /** @type {number} */ (match.index);
    const groups = /** @type {Record<string, string>} */ (match.groups);
    const end = start + match[0].length;
    if (taken(start, end) || !physician(start, end)) continue;
    const year = yearOf(groups);
    const items = monthItems(match);
    if (items.some((item) => item.value < 1 || item.value > 12)) continue;
    // 生まれた年と月(「昭和53年3月生まれ」)は、差から生まれた月が分かるので〔日付〕
    if (birthParts && items.length === 1 && year === birthParts.year && items[0].value === birthParts.month) {
      push(start, end, null);
      continue;
    }
    pushList(start, items, end, (month, index) => render(index === 0 ? { year, month } : { month }), { full: true });
  }

  // 年の書かれない日付。書かれた月・日だけを差にする(年は補わない)。「同月」「翌年」の字は残す
  /** @type {{ end: number, tail: boolean }|null} */
  let lastSlash = null;
  for (const kind of ['relativeMonthDay', 'monthDay', 'monthDaySlash', 'monthOnly', 'dayOnly']) {
    for (const match of source.matchAll(PATTERNS[kind])) {
      const groups = /** @type {Record<string, string>} */ (match.groups);
      const end = /** @type {number} */ (match.index) + match[0].length;
      const days = groups.d ? dayItems(match) : [];
      const months = kind === 'monthOnly' ? monthItems(match) : [];
      // 置き換えは数字から(「同月」「翌年」の字は残す)
      const start = kind === 'monthOnly' ? months[0].start : kind === 'relativeMonthDay' || kind === 'dayOnly' ? days[0].start : span(match, 'm')[0];
      if (taken(start, end) || !physician(start, end)) continue;
      const month = kind === 'relativeMonthDay' || kind === 'dayOnly' ? null : toNumber(groups.m);
      if (months.some((item) => item.value < 1 || item.value > 12) || (month !== null && (month < 1 || month > 12))) continue;
      if (days.some((item) => item.value < 1 || item.value > 31)) continue;
      // 分数の形(「1/2」)は、後ろに日付の言い方(「から」「まで」「に退院」など)が続くときだけ日付とみる(「眠前1/2」は量)
      if (kind === 'monthDaySlash' && FRACTIONS.has(`${month}/${days[0].value}`)) {
        if (DOSE_BEFORE.test(source.slice(sentenceStart(source, start), start)) && !EVENT_RIGHT_AFTER.test(source.slice(end))) continue;
        const listed = lastSlash !== null && !lastSlash.tail && FRACTION_LIST_JOIN.test(source.slice(lastSlash.end, start));
        if (!listed && !DATE_CONTEXT_AFTER.test(source.slice(end))) continue;
      }
      // 年のない生まれた月日(「3月14日生まれ」「誕生日の3/14」)は、差から生まれた月日が分かるので〔日付〕
      if (birthParts && days.length === 1 && month === birthParts.month && days[0].value === birthParts.day) {
        push(start, end, null);
        continue;
      }
      // 「同月」「日だけ」「同年」「翌年」などは直前の日付に結びつく(下で、直前が公の日付・〔日付〕なら〔日付〕にする)
      const relative = kind === 'relativeMonthDay' || kind === 'dayOnly' || Boolean(groups.yw);
      if (kind === 'monthOnly') {
        pushList(start, months, end, (value) => render({ month: value }), { relative });
        continue;
      }
      pushList(start, days, end, (day, index) => render(index === 0 ? { month, day } : { day }), { relative });
      let tail = false;
      if (days.length === 1 && kind !== 'dayOnly') {
        const found = kind === 'monthDaySlash' ? slashTail(source.slice(end)) : source.slice(end).match(RANGE_TAIL);
        if (found?.groups && tailAccepted(found, end)) {
          const tailStart = end + /** @type {number} */ (found.index) + found[0].search(/[0-9０-９]/u);
          const tailEnd = end + found[0].length;
          if (!taken(tailStart, tailEnd)) {
            push(tailStart, tailEnd, tailReplacement(found.groups), { relative });
            tail = true;
          }
        }
      }
      if (kind === 'monthDaySlash') lastSlash = { end, tail };
    }
  }

  // 取りこぼしの網。置き換えで覆いきれない数字の残る所は、重なる置き換えを外し、全体を〔日付〕にする
  for (const pattern of LOOSE) {
    for (const match of source.matchAll(pattern)) {
      const start = /** @type {number} */ (match.index);
      const end = start + match[0].length;
      if (!physician(start, end) || covered([...operations, ...kept], source, start, end)) continue;
      for (let index = operations.length - 1; index >= 0; index -= 1) {
        if (operations[index].start < end && operations[index].end > start) operations.splice(index, 1);
      }
      push(start, end, null);
    }
  }
  // 法令の日付かもしれない日付は〔日付〕にする。公の日付の書き方(PUBLIC_DATES)に合わない書き方(「4/1施行」「2013年4月施行」
  // 「…日に改正法が公布された」)も、同じ文に法令の語があり、少し後ろに施行・公布・改正が続けば(「施行し」を除く)ここで拾う。
  // 日付のすぐ前に施行・公布・改正があるもの(「施行日（…）」)も拾う。ただし日付と施行のあいだ、または日付の前の句(読点から)に
  // 患者の出来事の語があるもの(「4月20日から隔離を施行」「4月16日に告知施行」「同法に基づく隔離を4月20日〜25日施行」)は、
  // 患者に行ったことなので置き換えたまま。
  // 範囲・並べた日(「5月3日〜5日に施行された」)は、後ろの日付が〔日付〕なら前の日付も〔日付〕にする
  // (後ろが元のままの公の日付のときは、前の日付の後ろに読点1つと施行が続くので LAW_AFTER が拾う)
  const sorted = [...operations].sort((a, b) => b.start - a.start);
  /** @type {{ start: number, hidden: boolean }|null} */
  let following = null;
  for (const operation of sorted) {
    const stops = ['。', '\n', '\r'].map((char) => source.indexOf(char, operation.end)).filter((index) => index >= 0);
    const sentence = source.slice(sentenceStart(source, operation.start), stops.length ? Math.min(...stops) : source.length);
    const head = source.slice(sentenceStart(source, operation.start), operation.start);
    const clause = head.slice(Math.max(head.lastIndexOf('、'), head.lastIndexOf('，')) + 1);
    const after = source.slice(operation.end).match(LAW_AFTER);
    const lawNear = (after !== null && !PATIENT_EVENT.test(after[0])) || LAW_BEFORE.test(clause);
    const lawDate = lawNear && LAW_WORDS.test(sentence) && !PATIENT_EVENT.test(clause.replace(LAW_BEFORE, ''));
    const joined = following?.hidden && RANGE_JOIN.test(source.slice(operation.end, following.start));
    // 生年月日の伏せ字はそのまま(並べた後ろの日を〔日付〕にしても、生年月日は生年月日として読めるように)
    if (operation.kind !== 'patient_dob' && (uncertain.some((item) => operation.start < item.end && operation.end > item.start) || lawDate || joined)) {
      Object.assign(operation, { replacement: UNKNOWN_DATE, restorable: false });
    }
    following = { start: operation.start, hidden: operation.replacement === UNKNOWN_DATE };
  }
  // 公の日付は元の字のまま置き換える範囲として返す(呼ぶ側が年の置き換えをその上に重ねないように)
  for (const item of kept) {
    operations.push({ start: item.start, end: item.end, replacement: source.slice(item.start, item.end), kind: 'date', original: source.slice(item.start, item.end), restorable: false, full: false, isPublic: true });
  }
  // 「同月15日」「、20日に」は直前の日付と同じ月の日と読める。直前の日付が元のまま送る公の日付か〔日付〕なら、
  // 日の差から基準日の日が分かる(公の日付)か、伏せた意味がなくなるので、〔日付〕にする。前から順に見る(〔日付〕が続けて移る)
  const ordered = operations.sort((a, b) => a.start - b.start);
  for (const [index, operation] of ordered.entries()) {
    if (!operation.relative || index === 0) continue;
    const previous = ordered[index - 1];
    if (SECTION_HEADING.test(source.slice(previous.end, operation.start))) continue;
    if (previous.isPublic || previous.replacement === UNKNOWN_DATE || previous.kind === 'patient_dob') Object.assign(operation, { replacement: UNKNOWN_DATE, restorable: false });
  }
  return ordered;

  // 年まで書かれた日付の後ろの範囲の終わり
  function pushTail(end, separated) {
    const rest = source.slice(end);
    const tail = (separated ? slashTail(rest) : null) || rest.match(RANGE_TAIL);
    if (!tail?.groups || !tailAccepted(tail, end)) return;
    // 区切った日付を「-」でつなぐ終わりは、月まで書いたものだけ(「2020/4/15-3」の「3」は数の幅かもしれない)
    if (tail.groups.conn && !/[〜～~]/u.test(tail.groups.conn) && !tail.groups.m) return;
    const tailStart = end + /** @type {number} */ (tail.index) + tail[0].search(/[0-9０-９]/u);
    const tailEnd = end + tail[0].length;
    if (taken(tailStart, tailEnd)) return;
    push(tailStart, tailEnd, tailReplacement(tail.groups));
  }

  // 「から」「より」の後ろの日だけの終わりは、「まで」「にかけて」が続くときだけ日付(「から6日」は日数かもしれない)
  function tailAccepted(found, end) {
    if (!(found.groups.kara && !found.groups.m)) return true;
    return new RegExp(`^${GAP}(?:まで|にかけ)`, 'u').test(source.slice(end + /** @type {number} */ (found.index) + found[0].length));
  }

  // 範囲の終わり(書かれた月・日だけ)
  function tailReplacement(groups) {
    return render({ month: groups.m ? toNumber(groups.m) : null, day: toNumber(groups.d) });
  }
}

// 区切った日付の後ろの範囲の終わり。月まで書いたものを先に、なければ日だけ(後ろが区切り・助詞のとき)
function slashTail(rest) {
  return rest.match(RANGE_TAIL_SLASH_MONTH) || rest.match(RANGE_TAIL_SLASH);
}

// at を含む文の始まり(句点・改行の次)
function sentenceStart(source, at) {
  return Math.max(0, String(source).lastIndexOf('。', at - 1) + 1, String(source).lastIndexOf('\n', at - 1) + 1, String(source).lastIndexOf('\r', at - 1) + 1);
}


// 法令の日付として元のまま送るか(PUBLIC_DATES の決まり)。'public' は元のまま、'uncertain' は〔日付〕、false は患者の日付
function isPublicDate(source, match) {
  const judged = judgePublicDate(source, match);
  if (judged) return 'public';
  // 法令の語があり、施行・公布・改正が続く(「施行し」でない)のに公の日付と決めきれないもの
  const groups = /** @type {Record<string, string>} */ (match.groups);
  const at = /** @type {number} */ (match.index);
  const end = at + match[0].length;
  const stops = ['。', '\n', '\r'].map((char) => source.indexOf(char, end)).filter((index) => index >= 0);
  const sentence = source.slice(sentenceStart(source, at), at) + source.slice(end, stops.length ? Math.min(...stops) : source.length);
  const performed = /^[ \t　]*し/u.test(source.slice(end));
  // 法改正の境の日に「まで」「から」「より」だけが続くもの(「2026年3月31日までは」)。法改正の説明なら元のままでないと、
  // AI へ示す、または AI が知っている同じ日付と照らして基準日が分かり、患者の日付なら元のままでは送れないので〔日付〕にする。
  // 「施行し」を除く判定(performed)は掛けない(「までしか」の「し」に当たるため)
  const year = yearOf(groups);
  const iso = year ? validIso(year, toNumber(groups.pm), toNumber(groups.pd)) : null;
  if (iso && LAW_BOUNDARIES.has(iso) && /^[ \t　]*(?:まで|から|より)[ \t　]*$/u.test(groups.after)) return 'uncertain';
  return /施行|公布|改正/u.test(groups.after) && !performed && LAW_WORDS.test(sentence) ? 'uncertain' : false;
}

function judgePublicDate(source, match) {
  const groups = /** @type {Record<string, string>} */ (match.groups);
  const at = /** @type {number} */ (match.index);
  const end = at + match[0].length;
  const stops = ['。', '\n', '\r'].map((char) => source.indexOf(char, end)).filter((index) => index >= 0);
  const sentence = source.slice(sentenceStart(source, at), at) + source.slice(end, stops.length ? Math.min(...stops) : source.length);
  // 「施行した」「施行し」は患者に行ったこと(隔離・検査・治療)なので、法令の語が同じ文にあっても公の日付にしない
  // (法令の施行は「施行された」「…施行」と書く)。隔離・拘束・入院など患者の出来事の語が同じ文にあるときも残さない
  const performed = /^[ \t　]*し/u.test(source.slice(end));
  // 公布は法令にだけ使う言い方なので、同じ文に法令の語があれば法令の日付(法令の語がなければ「交付」の変換の誤りかもしれない)
  if (/公布/u.test(groups.after) && !performed && LAW_WORDS.test(sentence)) return true;
  const prefix = source.slice(sentenceStart(source, at), at);
  // 法令の名前のすぐ後ろの日付は、その日付が法令のことと読める範囲に患者の出来事の語がないときだけ公の日付とみる。
  // - 括弧の中(「…法（2022年12月16日公布）に基づき入院した」): 括弧の中と括弧の直前
  // - 受け身(「…法は2024年4月1日に施行され、…入院した」): 日付より前と、法令の施行の句(読点まで)
  // - それ以外(「…法により、5月3日施行、隔離」「隔離：…法 5月3日施行」): 文全体
  if (/施行|公布|改正/u.test(groups.after) && !performed && AFTER_LAW_NAME.test(prefix)) {
    const rest = source.slice(end, stops.length ? Math.min(...stops) : source.length);
    const open = Math.max(prefix.lastIndexOf('（'), prefix.lastIndexOf('('));
    const enclosed = open > Math.max(prefix.lastIndexOf('）'), prefix.lastIndexOf(')'));
    let scope;
    if (enclosed) {
      const close = rest.search(/[）)]/u);
      scope = prefix.slice(Math.max(0, open - 8)) + (close >= 0 ? rest.slice(0, close) : rest);
    } else if (/^[ \t　]*され/u.test(rest)) {
      const comma = rest.search(/[、，]/u);
      scope = prefix + (comma >= 0 ? rest.slice(0, comma) : rest);
    } else {
      scope = prefix + rest;
    }
    if (!PATIENT_EVENT.test(scope)) return true;
  }
  if (/施行|公布|改正/u.test(groups.after) && !performed && LAW_WORDS.test(sentence) && !PATIENT_EVENT.test(sentence)) return true;
  const year = yearOf(groups);
  const iso = year ? validIso(year, toNumber(groups.pm), toNumber(groups.pd)) : null;
  return Boolean(iso && LAW_BOUNDARIES.has(iso) && !performed && /施行|公布|以後|以降|以前|より前|改正/u.test(groups.after));
}

// 節の見出し(行頭の【…】。「（【考察】必要に応じて記載）」も含む)。＜入院前経過＞→＜入院時の状況＞→＜入院後経過＞は
// 続いた経過なので、＜…＞はまたいでよい
const SECTION_HEADING = /[\n\r][ \t　]*[（(]?【/u;

// [start, end) の数字がすべて置き換えの中にあるか(数字のない字は残ってよい)
function covered(operations, source, start, end) {
  for (let at = start; at < end; at += 1) {
    if (!/[0-9０-９]/u.test(source[at])) continue;
    if (!operations.some((operation) => at >= operation.start && at < operation.end)) return false;
  }
  return true;
}

function validIso(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  const valid = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return valid ? isoOf(year, month, day) : null;
}

// 送った日付の記号を元の表記へ戻す対応を作る。同じ記号は、年月日を書いた表記(範囲の終わりの「6日」より)を、そのうち最初に出たものを使う
function restoreTable(operations) {
  const table = new Map();
  for (const operation of operations) {
    if (!operation.restorable) continue;
    const known = table.get(operation.replacement);
    if (!known || (!known.full && operation.full)) table.set(operation.replacement, { value: operation.original, full: operation.full });
  }
  return table;
}

// 日付の記号を戻す。送った記号は送った元の表記に戻す。AI が書き換えた記号(年を外した「Y+2月Z-12日」など)は、
// 基準日(base)から月・日の数を計算して戻す(年の部分 X-1年 は呼ぶ側が年の戻し方で戻す)。AI が〔〕で囲んだ記号も戻す。
// 〔日付〕は元が1つに決まらないので戻さない。written は医師が文書に自分で書いた記号と同じ形の字(「X年Y月Z日」)で、
// 送った記号と見分けられないので戻さない
/** @param {string} text @param {Map<string, { value: string }>} table @param {string|null} [base] @param {Set<string>} [written] */
function unmaskDates(text, table, base = null, written = new Set()) {
  const pattern = new RegExp(`(〔)?(${DATE_TOKEN.source})(〕)?`, 'gu');
  return String(text ?? '').replace(pattern, (whole, open, token, close) => {
    if (written.has(token)) return whole;
    const restored = table.get(token)?.value ?? computeDate(token, base);
    if (restored === null) return whole;
    return open && close ? restored : `${open ?? ''}${restored}${close ?? ''}`;
  });
}

// 記号の月・日を基準日から計算して戻す。月・日が暦にない(13月・6月31日・閏年でない2月29日)なら戻さない。
// 年の書かれない記号の2月は29日まであるとみる
function computeDate(token, base) {
  if (!base) return null;
  const parts = token.match(/^(?:X([+-][0-9]+)?年)?(?:Y([+-][0-9]+)?月)?(?:Z([+-][0-9]+)?日)?$/u);
  if (!parts) return null;
  const hasYear = token.startsWith('X');
  const year = Number(base.slice(0, 4)) + Number(parts[1] ?? 0);
  const month = token.includes('Y') ? Number(base.slice(5, 7)) + Number(parts[2] ?? 0) : null;
  const day = token.includes('Z') ? Number(base.slice(8, 10)) + Number(parts[3] ?? 0) : null;
  if (month !== null && (month < 1 || month > 12)) return null;
  const longest = month === null ? 31 : (month === 2 && !hasYear ? 29 : new Date(Date.UTC(year, month, 0)).getUTCDate());
  if (day !== null && (day < 1 || day > longest)) return null;
  return token
    .replace(/Y(?:[+-][0-9]+)?月/u, `${month}月`)
    .replace(/Z(?:[+-][0-9]+)?日/u, `${day}日`);
}

// 書かれた年月日(西暦・和暦・区切り)の YYYY-MM-DD。読めない・暦にない日なら null(表紙の生年月日を読むのに使う)
function isoOfWrittenDate(text) {
  const source = String(text ?? '');
  for (const kind of ['fullKanji', 'fullSeparated']) {
    for (const match of source.matchAll(PATTERNS[kind])) {
      const groups = /** @type {Record<string, string>} */ (match.groups);
      const iso = validIso(/** @type {number} */ (yearOf(groups)), toNumber(groups.m), toNumber(groups.d));
      if (iso) return iso;
    }
  }
  return null;
}

module.exports = { DATE_TOKEN, UNKNOWN_DATE, collectDateOperations, isoOfWrittenDate, restoreTable, unmaskDates };
