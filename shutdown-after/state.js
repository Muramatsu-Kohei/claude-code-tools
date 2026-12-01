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

function load(dir) {
  const p = paths(dir);
  const armedRaw = readJson(p.armed);
  const armed = armedRaw === UNREADABLE ? {} : armedRaw === undefined ? null : armedRaw;
  const sessions = {};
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

function writeSession(dir, id, record) {
  const file = path.join(paths(dir).sessions, `${id}.json`);
  if (record === null) return removeFile(file);
  writeJson(file, record);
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
    try { fs.renameSync(taken, p.armed); } catch { /* 戻せなければ予約は消えたまま = 発動しない側 */ }
    return false;
  }
  removeFile(taken);
  return true;
}

// 「状態を読む → 判定 → 書く」を全セッションで 1 本ずつにするロック。無いと、2 つのセッションがほぼ同時に
// 合図したとき、どちらも相手の合図が書かれる前の状態を読んで発動せず、そのまま発動の機会が来なくなる。
// 取れなければ null を返し、呼び出し側は発動だけを諦める(作業中の記録は書く。記録を落とす方が危ない)。
// 保持はミリ秒単位なので、LOCK_STALE_MS を過ぎたロックは異常終了の残骸とみなして奪う。奪い合いが重なると
// 2 つが同時に持ちうるが、そのときはロックが無いのと同じで、予約の消費(consumeArm)が二重の発動を防ぐ
const LOCK_STALE_MS = 3000;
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
      if (e.code !== 'EEXIST') return null;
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

module.exports = { baseDir, paths, load, writeSession, writeArm, removeFile, consumeArm, acquireLock, releaseLock, appendLog, readLogTail };
