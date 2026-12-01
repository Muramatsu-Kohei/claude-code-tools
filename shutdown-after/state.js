'use strict';
// ~/.shutdown-after/ の状態ファイルの読み書き。判定はしない(decide.js の担当)。
//
// ~/.claude の下に置かないのは、CLAUDE_CONFIG_DIR で設定ディレクトリを分けた複数のインスタンス
// (別アカウントの並列実行など)をまたいで全セッションを見るため。
//
// 壊れ方の扱い: 読めないファイルは「発動を止める値」に置き換えて返す(他セッションの記録なら
// status: 'unreadable'、予約なら中身の無いオブジェクト = decide で arm-invalid)。ディレクトリ自体が
// 読めないなど全体が分からないときは投げ、フックは何もせずに終わる。どちらも発動しない側に倒れる。
const fs = require('fs');
const path = require('path');
const { validSessionId } = require('./decide');

const LOG_MAX_BYTES = 1024 * 1024;

function baseDir() {
  // 空文字の HOME を path.join に渡すとカレントディレクトリ相対になり、作業中のリポジトリに
  // 状態ファイルを撒くので弾く
  const home = process.env.USERPROFILE || process.env.HOME;
  if (!home) throw new Error('USERPROFILE / HOME が無いので状態ファイルの場所が決まらない');
  return path.join(home, '.shutdown-after');
}

const paths = (dir) => ({
  armed: path.join(dir, 'armed.json'),
  sessions: path.join(dir, 'sessions'),
  log: path.join(dir, 'log.jsonl'),
});

// 無ければ undefined、読めない・壊れていれば UNREADABLE を返す
const UNREADABLE = Symbol('unreadable');
function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? undefined : UNREADABLE;
  }
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

// 書き込み途中で落ちても元のファイルが半端な中身にならないよう、一時ファイルに書いてから rename する。
// 一時ファイル名に PID を入れるのは、CLI と複数のフックが同時に書いても互いの一時ファイルを潰さないため
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) try { fs.unlinkSync(tmp); } catch { /* 残骸は readdir で .json 以外として無視される */ }
  }
}

// 予約だけを読む。壊れていれば中身の無いオブジェクト(decide で arm-invalid)、無ければ null。
// sessions/ に依存しないので、CLI の予約は周りの状態が読めなくても止まらない
function loadArm(dir) {
  const raw = readJson(paths(dir).armed);
  return raw === UNREADABLE ? {} : raw === undefined ? null : raw;
}

function load(dir) {
  const p = paths(dir);
  const armed = loadArm(dir);
  // プロトタイプの無いオブジェクトに詰める。`__proto__.json` のような記録が自分のプロパティにならず
  // Object.entries から消える(= 作業中の記録が見えなくなる)のを防ぐ
  const sessions = Object.create(null);
  let names = [];
  try {
    names = fs.readdirSync(p.sessions);
  } catch (e) {
    // sessions/ が無ければ自分の記録も無く、decide は確認を求める段階で止まるので発動には届かない
    if (e.code !== 'ENOENT') throw e;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const v = readJson(path.join(p.sessions, name));
    // 列挙したのに読めない(ENOENT を含む)ものは unreadable にして発動を止める。ENOENT は列挙と読み取りの
    // 間の SessionEnd でも起きるが、読み取りの失敗と区別できないので飛ばさない(飛ばすと busy の
    // セッションが見えなくなって発動しうる。test/fault.test.js が検出した)。その回は発動しないだけで済む
    sessions[name.slice(0, -5)] = v === undefined || v === UNREADABLE ? { status: 'unreadable' } : v;
  }
  return { armed, sessions };
}

// Stop 以外のイベント用に、自分の記録だけを読む。作業中の記録を書くのに他のセッションの記録も予約も要らない。
// load を使うと sessions/ の列挙や他人の記録の読み取りの失敗で投げ、自分の記録を書き損ねる(前回の
// 「合図あり」が残り、作業中なのに他のセッションの完了で発動しうる)。id はファイル名になるので、
// 形の確かでないものは読まない(decide が bad-event で弾き、何も書かない)
function loadOwn(dir, id) {
  // プロトタイプの無いオブジェクトに詰める。`__proto__.json` のような記録が自分のプロパティにならず
  // Object.entries から消える(= 作業中の記録が見えなくなる)のを防ぐ
  const sessions = Object.create(null);
  if (validSessionId(id)) {
    const v = readJson(path.join(paths(dir).sessions, `${id}.json`));
    if (v !== undefined) sessions[id] = v === UNREADABLE ? { status: 'unreadable' } : v;
  }
  return { armed: null, sessions };
}

// 自分の記録の書き込み。書き損ねると前回の記録が残り、作業中の記録なら前回の「合図あり」が生きたままになって
// 作業中なのに他のセッションの完了で発動しうる。Windows ではウイルス対策ソフトや同時オープンで rename が
// 一時的に EPERM / EBUSY になりやすいので、原子的な書き込みを何度か試し、それでも駄目なら本体に直接書く。
// 直接書きが途中で切れても中身は読めない JSON になり、load で unreadable = 発動を止める側に倒れる
const WRITE_TRIES = 3;
const WRITE_RETRY_MS = 30;

function writeSession(dir, id, record) {
  const file = path.join(paths(dir).sessions, `${id}.json`);
  if (record === null) return removeFile(file);
  for (let i = 0; i < WRITE_TRIES; i++) {
    try {
      writeJson(file, record);
      return;
    } catch {
      sleep(WRITE_RETRY_MS);
    }
  }
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function writeArm(dir, armed) {
  writeJson(paths(dir).armed, armed);
}

// 予約を消費する。rename は原子的なので、同時に発動を判定した複数のフックのうち 1 つだけが成功する
// (予約 1 回につき発動は最大 1 回)。判定に使った予約と中身が違えば(判定と消費の間に予約し直された)
// 戻して発動しない。どこで失敗しても false か例外で、発動には進まない
function consumeArm(dir, expectedArmedAt) {
  const p = paths(dir);
  const taken = `${p.armed}.${process.pid}.consumed`;
  try {
    fs.renameSync(p.armed, taken);
  } catch {
    return false;
  }
  const v = readJson(taken);
  if (v === undefined || v === UNREADABLE || v.armedAt !== expectedArmedAt) {
    const lost = restoreArm(taken, p.armed);
    // 戻せなかった予約は黙って消える(status は「予約: なし」と出すだけ)ので、理由を残す
    if (lost) appendLog(dir, { type: 'arm-restore-failed', code: lost });
    return false;
  }
  removeFile(taken);
  return true;
}

// 消費しかけた予約を、置き換えない形で戻す。rename で戻すと、取ってから戻すまでの間に書かれた新しい予約を
// 古い予約で上書きする。link は戻し先があれば EEXIST で失敗するので、そのときは新しい予約を残して取ったものを
// 捨てる。リンクを作れない(FAT・一時的な EPERM など)ときも予約は消えたままで、発動しない側に倒れる。
// 戻り値: 予約が失われたときはその理由(e.code)、戻せた・新しい予約が残っているときは null
function restoreArm(taken, armedFile) {
  let lost = null;
  try {
    fs.linkSync(taken, armedFile);
  } catch (e) {
    if (e.code !== 'EEXIST') lost = e.code || 'unknown';
  }
  try { fs.unlinkSync(taken); } catch { /* 残骸は .json でないので読み手に無視される */ }
  return lost;
}

// 「状態を読む → 判定 → 書く」を全セッションで 1 本ずつにするロック。無いと、2 つのセッションがほぼ同時に
// 合図したとき、どちらも相手の合図が書かれる前の状態を読んで発動せず、そのまま発動の機会が来なくなる。
// 取れなければ null を返し、呼び出し側は発動だけを諦める(作業中の記録は書く。記録を落とす方が危ない)。
// 保持はミリ秒単位なので、LOCK_STALE_MS を過ぎたロックは異常終了の残骸とみなして奪う。奪い合いが重なると
// 2 つが同時に持ちうるが、そのときはロックが無いのと同じで、予約の消費(consumeArm)が二重の発動を防ぐ
// フックの timeout(hooks-snippet.json の 5 秒)より長くする。短いと、遅いディスクやウイルス対策で 5 秒近く
// 動いている Stop フックのロックを残骸として奪え、奪った cancel は「間に合わなかった可能性」を出せない
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 1000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function acquireLock(dir) {
  const file = path.join(dir, 'lock');
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(file, token, { flag: 'wx' });
      return { file, token };
    } catch (e) {
      // EPERM / EACCES も競合として待ち直す。Windows では、持ち主が消したロックを他のプロセスの statSync が
      // 開いている間は削除が保留され、その間の作成がこれらで失敗する。諦めると同時の合図を取りこぼす
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) return null;
    }
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(file); continue; }
    } catch { /* 持ち主が手放した直後。もう一度取りにいく */ }
    sleep(20);
  }
  return null;
}

// 自分のロックのときだけ消す(奪われた後に他人のロックを消さない)
function releaseLock(lock) {
  if (!lock) return;
  try {
    if (fs.readFileSync(lock.file, 'utf8') === lock.token) fs.unlinkSync(lock.file);
  } catch { /* 残れば LOCK_STALE_MS 後に奪われる */ }
}

// 判定の記録。失敗しても判定には影響させない(記録のために発動を止めることも、進めることもしない)。
// 1 MB を超えたら 1 世代だけ残して切り替える
function appendLog(dir, entry) {
  try {
    const file = paths(dir).log;
    fs.mkdirSync(dir, { recursive: true });
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch { /* 無ければそのまま作る */ }
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* 記録の失敗は握りつぶす */ }
}

function readLogTail(dir, n) {
  try {
    const lines = fs.readFileSync(paths(dir).log, 'utf8').trim().split('\n');
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

module.exports = { baseDir, paths, load, loadArm, loadOwn, writeSession, writeArm, removeFile, consumeArm, restoreArm, acquireLock, releaseLock, appendLog, readLogTail };
