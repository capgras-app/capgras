'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { constants: fsConstants, existsSync } = require('node:fs');
const path = require('node:path');
const {
  PREVIOUS_USER_LOCAL_RULES_NAMES, USER_LOCAL_RULES_NAME, assertNoLinks, localRulesFileName, readLocalRulesFile, readLocalRulesText, storageError,
} = require('./storagepaths');
const {
  LEGACY_LOCAL_RUBRIC_NAMES, LOCAL_RUBRIC_NAME, mergeLegacyLocalRules, parseLocalRules, serializeLocalRules, unreadRuleLines,
} = require('./localrules');

const MAX_RUBRIC_BYTES = 512 * 1024;
// ファイル名は「2桁の番号_日本語名.md」。区切り文字やドットを含む名前(パス操作)は通さない。
const SAFE_RUBRIC_NAME = /^\d{2}_[\p{L}\p{N}_]+\.md$/u;
const AI_RUBRICS = new Set([
  '00_層と優先順位.md',
  '01_審査部会の評価基準.md',
  '02_記述上の配慮.md',
  '03_提出前チェックリスト.md',
  '04_施設ルール.md',
  LOCAL_RUBRIC_NAME,
]);
const DISPLAY_NAMES = Object.freeze({
  '00_層と優先順位.md': '評価基準の層と優先順位',
  '01_審査部会の評価基準.md': '審査部会の評価基準',
  '02_記述上の配慮.md': '記述上の配慮',
  '03_提出前チェックリスト.md': '提出前チェックリスト',
  '04_施設ルール.md': '推奨基準',
  [LOCAL_RUBRIC_NAME]: '追加ルール',
});
const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

function revisionOf(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function publicError(code, message, status = 400) {
  return Object.assign(new Error(code), { code, status, publicMessage: message });
}

function validateName(name) {
  const value = String(name || '');
  if (!SAFE_RUBRIC_NAME.test(value)) throw publicError('RUBRIC_NAME_INVALID', '編集する評価基準のファイル名が正しくありません。');
  return value;
}

function validateContent(content) {
  if (typeof content !== 'string') throw publicError('RUBRIC_CONTENT_INVALID', '評価基準の本文が正しくありません。');
  if (content.includes('\0')) throw publicError('RUBRIC_CONTENT_INVALID', '評価基準に使用できない文字が含まれています。');
  if (Buffer.byteLength(content, 'utf8') > MAX_RUBRIC_BYTES) throw publicError('RUBRIC_TOO_LARGE', '評価基準ファイルは512KB以下にしてください。', 413);
  return content;
}

function toEntry(name, content, stat) {
  const firstHeading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return {
    name,
    label: DISPLAY_NAMES[name] || firstHeading || name.replace(/\.md$/i, ''),
    content,
    revision: revisionOf(content),
    bytes: Buffer.byteLength(content, 'utf8'),
    modifiedAt: stat.mtime.toISOString(),
    usedByAi: AI_RUBRICS.has(name),
  };
}

async function listRubrics(dir, options = {}) {
  const root = path.resolve(dir);
  let names;
  try { names = await fs.readdir(root); }
  catch (error) {
    if (error.code === 'ENOENT') throw publicError('RUBRICS_DIR_MISSING', '評価基準フォルダーが見つかりません。', 404);
    throw error;
  }
  const safeNames = [...new Set([
    ...names.filter((name) => SAFE_RUBRIC_NAME.test(name)),
    ...(options.localRulesDir && path.resolve(options.localRulesDir) !== root ? [LOCAL_RUBRIC_NAME] : []),
  ])]
    // 拡張子を除いて比べる(04_施設ルール.md を 04_施設ルール_追記.md より前に並べるため)
    .sort((left, right) => left.replace(/\.md$/i, '').localeCompare(right.replace(/\.md$/i, ''), 'ja'));
  return Promise.all(safeNames.map(async (name) => {
    if (name === LOCAL_RUBRIC_NAME) return readRubric(options.localRulesDir || root, name);
    const filePath = path.join(root, name);
    const [content, stat] = await Promise.all([fs.readFile(filePath, 'utf8'), fs.stat(filePath)]);
    return toEntry(name, content, stat);
  }));
}

// 単一ファイルの読み出し。施設追記(04_施設ルール_追記)のフォームが、一覧を全部読まずに
// 現在値と版情報だけを取るために使う。
async function readRubric(dir, rawName) {
  const name = validateName(rawName);
  const filePath = path.join(path.resolve(dir), name === LOCAL_RUBRIC_NAME ? localRulesFileName(dir) : name);
  try {
    const [content, stat] = await Promise.all([
      name === LOCAL_RUBRIC_NAME ? readLocalRulesText(dir) : fs.readFile(filePath, 'utf8'), fs.stat(filePath),
    ]);
    return toEntry(name, content, stat);
  } catch (error) {
    if (error.code === 'ENOENT') throw publicError('RUBRIC_NOT_FOUND', '評価基準ファイルが見つかりません。', 404);
    throw error;
  }
}

async function updateRubric(dir, rawName, rawContent, expectedRevision) {
  const name = validateName(rawName);
  const content = validateContent(rawContent);
  if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
    throw publicError('RUBRIC_REVISION_REQUIRED', '保存状態を確認できませんでした。画面を再読み込みして、もう一度試してください。');
  }

  const root = path.resolve(dir);
  const isLocal = name === LOCAL_RUBRIC_NAME;
  // 追加ルールは、ファイル名が変わりうる(起動時の改名)ので、名前によらず同じロックを取り、ロックの中で今の名前を決める
  // (改名と保存が並ぶと、保存した内容が使われない古い名前に残るため)
  const lockTarget = isLocal ? localRulesLockTarget(root) : path.join(root, name);
  // 追加ルールは、以前の版が取るロック(施設ルール.md・04_施設ルール_追記.md)も同じ順で取る。更新の前から開いている
  // 以前の版のサーバーが同じ場所へ同時に保存して、後の保存が先の変更を消さないようにする
  const lockTargets = isLocal
    ? [lockTarget, path.join(root, PREVIOUS_USER_LOCAL_RULES_NAMES[0]), path.join(root, LOCAL_RUBRIC_NAME)]
    : [lockTarget];
  if (isLocal) for (const target of lockTargets) assertNoLinks(target);
  return withFileLocks(lockTargets, async () => {
    const fileName = isLocal ? localRulesFileName(root) : name;
    const filePath = path.join(root, fileName);
    if (isLocal) assertNoLinks(filePath);
    let current;
    let stat;
    try { [current, stat] = await Promise.all([
      name === LOCAL_RUBRIC_NAME ? readLocalRulesText(root) : fs.readFile(filePath, 'utf8'), fs.stat(filePath),
    ]); }
    catch (error) {
      if (error.code === 'ENOENT') throw publicError('RUBRIC_NOT_FOUND', '評価基準ファイルが見つかりません。', 404);
      throw error;
    }
    if (revisionOf(current) !== expectedRevision) {
      throw publicError('RUBRIC_CONFLICT', `ほかの画面で${isLocal ? '追加ルール' : '評価基準'}が変更されたため、保存できませんでした。画面を再読み込みして、内容を確認してください。`, 409);
    }

    try {
      await writeAtomically(root, fileName, content, stat.mode);
    } catch (error) {
      // 書き込めなかった理由(PC 内のパスを含む)は画面へ返さず、何が保存できなかったかを返す
      // (返さないと、画面には Word のファイルを読み込めなかったときの文が出て、ルールの保存の失敗と分からないため)
      throw Object.assign(publicError('RUBRIC_SAVE_FAILED', isLocal
        ? '追加ルールを保存できませんでした。保存場所とアクセス権を確認して、もう一度試してください。'
        : '評価基準を保存できませんでした。保存場所とアクセス権を確認して、もう一度試してください。', 503), { cause: error });
    }
    return toEntry(name, content, await fs.stat(filePath));
  });
}

// 追加ルールの読み書き・改名で共有するロックの対象。今のファイル名(追加ルール.md・施設ルール.md・04_施設ルール_追記.md)によらず1つにする
function localRulesLockTarget(root) {
  return path.join(root, USER_LOCAL_RULES_NAME);
}

// 一時ファイルへ書き切ってから置き換える。途中で失敗しても元のファイルは壊れない。
// 置き換え(rename)が一時的に断られたときに、やり直す間隔と回数(合わせて約1.5秒)。
// Windows ではウイルス対策ソフトや検索の索引付けが置き換える先を一瞬開いていると、EPERM・EACCES・EBUSY で断られるため
const RENAME_RETRY_MS = 100;
const RENAME_RETRIES = 15;
const RENAME_BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await fs.rename(from, to); } catch (error) {
      if (!RENAME_BUSY_CODES.has(error.code) || attempt >= RENAME_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
    }
  }
}

async function writeAtomically(root, name, content, mode) {
  const temporaryPath = path.join(root, `.${name}.${crypto.randomUUID()}.tmp`);
  try {
    // flush で書いた中身を確定させてから置き換える(置き換えの直後に電源が落ちても、空のファイルを残さないため)
    await fs.writeFile(temporaryPath, content, { encoding: 'utf8', flag: 'wx', flush: true, ...(mode ? { mode } : {}) });
    await renameWithRetry(temporaryPath, path.join(root, name));
  } finally {
    await fs.unlink(temporaryPath).catch(() => {});
  }
}

// 一部の行を読めなかった旧名のファイルの控えの名前(「施設ルール.md.読めない行あり.txt」など)。使われていれば空いている番号を足す
// (番号に上限を設けない。上限で止めると、控えが多い保存先で起動できなくなるため)
async function freeUnreadName(root, legacyName) {
  for (let index = 1; ; index += 1) {
    const name = `${legacyName}.読めない行あり${index === 1 ? '' : `-${index}`}.txt`;
    assertNoLinks(path.join(root, name));
    const exists = await fs.lstat(path.join(root, name)).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; });
    if (!exists) return name;
  }
}

// 追加ルールのファイルに基準として読めない行があれば、中身をそのまま控えの名前で root に写し、写した名前を返す。
// ファイルがない・読めないときは何もしない(読めないファイルの扱いは、呼ぶ側のふだんの確かめ方に任せる)
async function backupUnreadLines(root, sourcePath, sourceName) {
  let text;
  try { text = readLocalRulesFile(sourcePath); } catch { return null; }
  return backupUnreadText(root, text, sourceName);
}

// 読み終えた中身に基準として読めない行があれば、控えの名前で root に書き、書いた名前を返す
// 同じ中身の控えがすでにあれば書かずにその名前を返す(控えを書いたあと 追加ルール.md の書き込みで止まり、次の起動でやり直すとき、
// 同じ控えを増やさない。容量不足で止まったときに空きを控えで使い切らないため)
async function backupUnreadText(root, text, sourceName) {
  if (!unreadRuleLines(text)) return null;
  for (let index = 1; ; index += 1) {
    const name = `${sourceName}.読めない行あり${index === 1 ? '' : `-${index}`}.txt`;
    const target = path.join(root, name);
    assertNoLinks(target);
    const stat = await fs.lstat(target).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) {
      await writeAtomically(root, name, text);
      return name;
    }
    if (stat.isFile() && stat.size === Buffer.byteLength(text) && await fs.readFile(target, 'utf8').then((existing) => existing === text, () => false)) return name;
  }
}

// 旧名のファイルを、取り込みの対象でない控えの名前へ変える
async function keepUnreadLegacy(root, legacyName) {
  const name = await freeUnreadName(root, legacyName);
  await fs.rename(path.join(root, legacyName), path.join(root, name));
  return name;
}

// 旧名の追加ルールのファイル(旧版から持ち込まれたもの)を現行の追記ファイルへ統合し、旧ファイルを消す。
// 改名前の「施設ルール.md」も、すでに「追加ルール.md」がある保存先へ戻されたとき(以前のバックアップを写したときなど)は
// ここで取り込む(prepareLocalRulesDir は追加ルール.md があれば何もしないので、黙って使われないままになる)。
// 番号付きの「04_施設ルール_追記.md」は、配布版の保存先(本体の rubrics でない場所)に残っていたときだけ取り込む
// (施設ルール.md と両方あると、起動時の改名は片方しか変えない。開発用の rubrics では今の名前なので対象にしない)。
// 今使っているファイルそのもの(追加ルール.md がない場所の施設ルール.md)は対象にしない。
// 画面からの保存(updateRubric)と同じロックの中で読み・書き・削除まで行い、別プロセスの保存を上書きしない。
// 改名前の版(施設ルール.md のロックだけを取る)が同じ場所を使っていても重ならないよう、prepareLocalRulesDir と同じ順で両方のロックを取る。
// 現行側の書き込みに成功してから旧ファイルを消すため、途中で失敗しても基準は失われない
// (旧ファイルが残れば次回起動時に再統合され、重複は除かれる)。上限件数を超える場合はどちらも変えない。
// どちらかが通常の読み込みと同じ確かめ方で読めない(UTF-8 でない・大きすぎるなど)ときもどちらも変えず、reason: 'unreadable' を返す。
// 旧ファイルから基準を1件も読み取れないときは、取り込む中身がないので何も変えない(読み違えた旧ファイルを消さない)。
// 一部の行だけ基準として読めないときは、読めた基準を取り込み、旧ファイルは取り込みの対象でない名前に変えて残し、
// reason: 'partial' と keptAs(変えた名前)を返す。
async function migrateLegacyLocalRules(dir) {
  const root = path.resolve(dir);
  const lockTarget = localRulesLockTarget(root);
  const previousLock = path.join(root, PREVIOUS_USER_LOCAL_RULES_NAMES[0]);
  const programRubrics = existsSync(path.join(root, '00_層と優先順位.md'));
  const names = [...LEGACY_LOCAL_RUBRIC_NAMES, ...PREVIOUS_USER_LOCAL_RULES_NAMES, ...(programRubrics ? [] : [LOCAL_RUBRIC_NAME])];
  const results = [];
  for (const legacyName of names) {
    const legacyPath = path.join(root, legacyName);
    assertNoLinks(lockTarget);
    assertNoLinks(previousLock);
    assertNoLinks(legacyPath);
    // 以前の版が番号付きの名前のロックだけで同じ正本(開発用の rubrics)を保存していても重ならないよう、updateRubric と同じ3つを同じ順で取る
    const result = await withFileLocks([lockTarget, previousLock, path.join(root, LOCAL_RUBRIC_NAME)], async () => {
      const currentName = localRulesFileName(root);
      if (currentName === legacyName) return null;
      const currentPath = path.join(root, currentName);
      assertNoLinks(currentPath);
      try { await fs.lstat(legacyPath); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      const currentExists = await fs.lstat(currentPath).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; });
      let legacyText;
      let currentText = '';
      let mode;
      try {
        legacyText = readLocalRulesFile(legacyPath);
        if (currentExists) {
          currentText = readLocalRulesFile(currentPath);
          ({ mode } = await fs.stat(currentPath));
        }
      } catch { return { from: legacyName, kept: true, reason: 'unreadable' }; }
      if (!parseLocalRules(legacyText).length) return null;
      const merged = mergeLegacyLocalRules(currentText, legacyText);
      if (!merged) return { from: legacyName, kept: true };
      await writeAtomically(root, currentName, serializeLocalRules(merged), mode);
      // 読めた基準は取り込んだうえで、基準として読めなかった行が残る旧ファイルは消さずに、取り込みの対象でない名前へ変えて残す
      // (旧名のままだと、次の起動で同じ基準をまた取り込み、画面で消した・直した基準が戻ってしまう)
      if (unreadRuleLines(legacyText)) {
        const keptName = await keepUnreadLegacy(root, legacyName);
        return { from: legacyName, kept: true, reason: 'partial', keptAs: keptName };
      }
      await fs.unlink(legacyPath);
      return { from: legacyName, kept: false };
    });
    if (result) results.push(result);
  }
  return results;
}

// 本体の外にある追加ルールの保存先(配布版の %LOCALAPPDATA%\<アプリの名前>。Mac は ~/Library/Application Support/<アプリの名前>)を用意する。ファイル名は「追加ルール.md」。
// 以前の名前(施設ルール.md、その前の 04_施設ルール_追記.md)で置いてあれば名前を変える。どれもなければ、以前の版の保存先の候補
// (previousDirs。ドキュメントの下)で最初に見つかった追加ルールを写し、それもなければ本体の rubrics の
// 追記を引き継ぎ、それもなければ空で作る。既存の追記ファイルの中身は変えない。以前の保存先のファイルは消さない
// (OneDrive を共有する別のPCが、まだそこから写せるように)。以前の保存先にあるか確かめられない・読めないときは、
// 空で作らず止める(一度作ると次からは写さないので、保存済みの基準が黙って外れてしまう)。
// 引き継いだ中身に基準として読めない行があれば、どの道筋でも追加ルール.md を作る前に元の中身の控え(「〜.読めない行あり.txt」)を
// 保存先に書き、onUnreadBackup({ from, keptAs }) で知らせる。画面から保存すると読めない行は書き戻されないため。控えを書けずに
// 止まっても、追加ルール.md がまだないので次の起動でやり直せる。
/**
 * @param {string} dir
 * @param {string} seedDir
 * @param {string[]} [previousDirs]
 * @param {{onUnreadBackup?: (backup: {from: string, keptAs: string}) => void}} [options]
 */
async function prepareLocalRulesDir(dir, seedDir, previousDirs = [], { onUnreadBackup } = {}) {
  const root = path.resolve(dir);
  assertNoLinks(root);
  await fs.mkdir(root, { recursive: true });
  const filePath = path.join(root, USER_LOCAL_RULES_NAME);
  const previousNames = [...PREVIOUS_USER_LOCAL_RULES_NAMES, LOCAL_RUBRIC_NAME];
  assertNoLinks(filePath);
  for (const name of previousNames) assertNoLinks(path.join(root, name));
  // 保存(updateRubric)と同じロック(localRulesLockTarget = filePath)の中で改名する。改名前の版が同じ場所を
  // 同時に使っている場合に備え、以前の名前のロックも取る(以前の版は以前の名前のロックしか取らない)。
  // 番号付きの名前のロックも、updateRubric・migrateLegacyLocalRules と同じ順で取る
  const backups = [];
  const created = await withFileLocks([filePath, path.join(root, PREVIOUS_USER_LOCAL_RULES_NAMES[0]), path.join(root, LOCAL_RUBRIC_NAME)], async () => {
    try { await fs.lstat(filePath); return false; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of previousNames) {
      // 基準として読めない行があれば、名前を変える前に元の中身の控えを残す(改名したあと画面から保存すると、読めない行は
      // 書き戻されずに消えるため。旧名からの取り込みと同じ「〜.読めない行あり.txt」)
      const keptAs = await backupUnreadLines(root, path.join(root, name), name);
      try { await fs.rename(path.join(root, name), filePath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; continue; }
      if (keptAs) backups.push({ from: name, keptAs });
      return true;
    }
    for (const previousRoot of previousDirs.map((item) => path.resolve(item))) {
      if (previousRoot.toLowerCase() === root.toLowerCase()) continue;
      let sourceName;
      let text;
      try {
        const exists = await Promise.all([USER_LOCAL_RULES_NAME, ...previousNames].map((name) =>
          fs.lstat(path.join(previousRoot, name)).then(() => true, (error) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
            throw error;
          })));
        if (!exists.some(Boolean)) continue;
        // 写す元が読めないとき(OneDrive のオンライン専用でオフラインなど)は空で作らず止める。
        sourceName = localRulesFileName(previousRoot);
        text = readLocalRulesText(previousRoot);
      } catch (error) {
        throw Object.assign(storageError(), { previousDir: previousRoot, cause: error });
      }
      // 読めない行があれば、写した先にも元の中身の控えを先に残す(以前の保存先のファイルは消さないが、別の PC と共有のことがあるため)
      const keptAs = await backupUnreadText(root, text, sourceName);
      await writeAtomically(root, USER_LOCAL_RULES_NAME, text);
      if (keptAs) backups.push({ from: sourceName, keptAs });
      return true;
    }
    const seedPath = seedDir && path.join(path.resolve(seedDir), LOCAL_RUBRIC_NAME);
    const seeded = seedPath && await fs.lstat(seedPath).then(() => true, () => false);
    // 引き継ぎ元が読めないときは空で作らず止める(写した基準を黙って捨てない)。
    // 本体の rubrics は更新で差し替わるので、旧版の手順で戻した追記に読めない行があれば保存先に控えを残す
    const text = seeded ? readLocalRulesText(seedDir) : serializeLocalRules([]);
    const keptAs = seeded ? await backupUnreadText(root, text, LOCAL_RUBRIC_NAME) : null;
    await writeAtomically(root, USER_LOCAL_RULES_NAME, text);
    if (keptAs) backups.push({ from: LOCAL_RUBRIC_NAME, keptAs });
    return true;
  });
  for (const backup of backups) onUnreadBackup?.(backup);
  return created;
}

// 利用者の設定(推奨基準をAI添削に使うか・生育・生活歴をAI添削に送るか)。追加ルールと同じ保存先に置き、どのブラウザーで開いても同じにする。
// 配布版は %LOCALAPPDATA%\<アプリの名前>(Mac は ~/Library/Application Support/<アプリの名前>)、開発用は本体の rubrics(git には入れない)。
// 表示のために読むときは、ファイルがない・読めない・形が違うと既定(推奨基準を使う・生育・生活歴を送る)として扱う。生育・生活歴を送らない設定は、
// 利用者が送信内容の確認の画面で切り替えて目で見たうえで送るので、読めないときに送る側へ戻っても確認で気づける。
// 保存の前に読むときは、一時的に読めないなら保存しない(updateUserSettings)
const SETTINGS_NAME = '設定.json';
const MAX_SETTINGS_BYTES = 4 * 1024;
const DEFAULT_SETTINGS = Object.freeze({ useRecommended: true, sendLifeHistory: true });
// ファイルの中の名前は、利用者が開いても分かるよう日本語にする
const SETTINGS_KEYS = Object.freeze({ useRecommended: '推奨基準をAI添削に使う', sendLifeHistory: '生育・生活歴をAI添削に送る' });

function parseSettings(text) {
  let value;
  try { value = JSON.parse(text); } catch { return { ...DEFAULT_SETTINGS }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_SETTINGS };
  // 項目ごとに、真偽の値でなければ既定にする(1つの項目の形が違っても、ほかの項目は保つ)
  return Object.fromEntries(Object.entries(SETTINGS_KEYS).map(([key, name]) => [key, typeof value[name] === 'boolean' ? value[name] : DEFAULT_SETTINGS[key]]));
}

// 開いたハンドルで通常のファイルかを確かめ、上限+1バイトまでで読み取りを打ち切る(確かめたあとに差し替え・追記されても上限を超えて読まない)
// strict のときは、ファイルがない(ENOENT)ほかの開けない・読めない失敗を投げる(保存の前に読むとき。下の updateUserSettings)
async function readSettingsFile(filePath, { strict = false } = {}) {
  let handle;
  try {
    assertNoLinks(filePath);
    // FIFO などで開くのを待たないよう、POSIX では待たずに開く(Windows には O_NONBLOCK がないので 0)。通常のファイルの読み取りは変わらない
    handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return { ...DEFAULT_SETTINGS };
    const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, null);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    if (bytes > MAX_SETTINGS_BYTES) return { ...DEFAULT_SETTINGS };
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)); } catch { return { ...DEFAULT_SETTINGS }; }
    return parseSettings(text);
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error;
    return { ...DEFAULT_SETTINGS };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readUserSettings(dir) {
  return readSettingsFile(path.join(path.resolve(dir), SETTINGS_NAME));
}

// 変えるのは渡した項目だけ。知らない項目・真偽でない値があるとき、項目がないときは保存しない
async function updateUserSettings(dir, patch) {
  const keys = patch && typeof patch === 'object' && !Array.isArray(patch) ? Object.keys(patch) : [];
  if (!keys.length || keys.some((key) => !Object.hasOwn(SETTINGS_KEYS, key) || typeof patch[key] !== 'boolean')) {
    throw publicError('SETTINGS_INVALID', '設定の内容を読み取れませんでした。', 400);
  }
  const root = path.resolve(dir);
  const filePath = path.join(root, SETTINGS_NAME);
  try {
    assertNoLinks(root);
    assertNoLinks(filePath);
    await fs.mkdir(root, { recursive: true });
    return await withFileLock(filePath, async () => {
      // 一時的に読めなかっただけ(ウイルス対策ソフトが開いている・アクセス権など)のときは、保存をやめる。
      // 既定として続けると、変えていない項目まで既定で上書きし、送らない設定にした生育・生活歴が送る側へ戻るため。
      // 中身が壊れているときは画面にも既定が出ているので、既定に今回の項目を重ねて保存する
      const next = { ...(await readSettingsFile(filePath, { strict: true })), ...Object.fromEntries(keys.map((key) => [key, patch[key]])) };
      const body = Object.fromEntries(Object.entries(SETTINGS_KEYS).map(([key, name]) => [name, next[key]]));
      await writeAtomically(root, SETTINGS_NAME, `${JSON.stringify(body, null, 2)}\n`);
      return next;
    });
  } catch (error) {
    // 別の保存が進行中(RUBRIC_LOCKED)はそのまま返す。保存先の作成・リンクの拒否(assertNoLinks の LOCAL_RULES_UNAVAILABLE)・ロック・
    // 書き込みの失敗は、設定の保存の失敗として返し、理由(PC 内のパスを含む)は画面へ返さない
    if (error.code === 'RUBRIC_LOCKED' || error.code === 'SETTINGS_INVALID') throw error;
    throw Object.assign(publicError('SETTINGS_UNAVAILABLE', '設定を保存できませんでした。保存場所とアクセス権を確認して、スイッチをもう一度切り替えてください。', 503), { cause: error });
  }
}

// 複数のロックを、並べた順に取る(外したのと逆の順に外れる)
function withFileLocks(filePaths, action) {
  return filePaths.reduceRight((inner, filePath) => () => withFileLock(filePath, inner), action)();
}

// options の fs・lstat・platform はテストで一時的な失敗を起こすためのもの。ふだんは渡さない
async function withFileLock(filePath, action, options = {}) {
  const ops = options.fs || fs;
  const platform = options.platform || process.platform;
  const lockPath = `${filePath}.lock`;
  const linkOptions = options.lstat ? { lstat: options.lstat } : {};
  // ロックの中身に持ち主の印を書き、外すときに自分のロックかを確かめる(古いと見なされて別の処理に取り直されたロックを消さない)
  const owner = crypto.randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let handle;
  while (!handle) {
    try {
      // リンクの検査も、消している途中のロックに触ると EPERM になるので、取り直しの中で毎回行う
      assertNoLinks(lockPath, linkOptions);
      handle = await ops.open(lockPath, 'wx');
    } catch (error) {
      // Windows では、ほかの処理が消している途中のロックを開くと EPERM になる。使用中と同じく待って取り直す。
      // 本当に権限がないときは時間切れで止まる
      const deleting = isLockBeingDeleted(error, platform);
      if (error.code !== 'EEXIST' && !deleting) throw error;
      if (!deleting) {
        try {
          const stat = await ops.stat(lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            await ops.unlink(lockPath);
            continue;
          }
        } catch (staleError) {
          if (staleError.code === 'ENOENT') continue;
          // 調べている・消している間にほかの処理がロックを消し始めた。使用中と同じく下で待って取り直す
          if (!isLockBeingDeleted(staleError, platform)) throw staleError;
        }
      }
      if (Date.now() >= deadline) throw publicError('RUBRIC_LOCKED', 'ほかの内容を保存しています。少し待ってから、もう一度試してください。', 423);
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    await handle.writeFile(owner);
  } catch (error) {
    // 印を書けないと自分のロックか確かめられない(古いと見なされて別の処理が取り直していることもある)ので消さず、
    // 古いロックの回収に任せる
    await handle.close().catch(() => {});
    throw error;
  }
  try {
    return await action();
  } finally {
    await handle.close().catch(() => {});
    // 外せなくても、済んだ保存を失敗とは返さない(返すと保存できた直しを利用者がもう一度保存し、版の食い違いになる)。
    // 残ったロックは LOCK_STALE_MS を過ぎると次の保存が回収する
    await removeLock(lockPath, { fs: ops, platform, owner });
  }
}

// Windows では、消している途中のファイルや、ウイルス対策・検索の索引が一瞬開いているファイルに触ると EPERM・EBUSY になる
function isLockBeingDeleted(error, platform = process.platform) {
  return platform === 'win32' && (error.code === 'EPERM' || error.code === 'EBUSY');
}

// 外し損ねたロックが残ると次の保存が待たされるので、一瞬消せないときは少し待って消し直す。
// 消す前に中身が自分の印かを確かめ、古いと見なされて別の処理が取り直したロックは消さない。外せたか(もう無いか)を返す
/**
 * @param {string} lockPath
 * @param {{fs?: typeof import('node:fs/promises'), platform?: NodeJS.Platform, owner?: string}} [options]
 */
async function removeLock(lockPath, { fs: ops = fs, platform = process.platform, owner } = {}) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      if (owner && await ops.readFile(lockPath, 'utf8') !== owner) return false;
      await ops.unlink(lockPath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      if (!isLockBeingDeleted(error, platform) || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

module.exports = {
  AI_RUBRICS, DISPLAY_NAMES, MAX_RUBRIC_BYTES, SAFE_RUBRIC_NAME,
  SETTINGS_NAME, listRubrics, migrateLegacyLocalRules, prepareLocalRulesDir, readRubric, readUserSettings, revisionOf, updateRubric,
  updateUserSettings, withFileLock,
  // テスト用
  removeLock,
};
