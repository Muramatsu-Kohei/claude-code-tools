'use strict';
// cct: 自作コマンドの入口。`cct <コマンド> [引数...]` を、各ツールの cct.json が名乗るスクリプトへ振り分ける。
// 設計は docs/cct.md。依存の向きは cct -> ツールの一方向で、ツールはこのファイルを require しない。
//
// 使い方:
//   cct <コマンド> [引数...]    振り分け(例: cct worklog list)
//   cct install [フォルダ名...] 入口を ~/.local/bin に置き、ツールを ~/.cct/installed.json に登録する
//   cct uninstall [フォルダ名...] 登録を外す(引数なしは全部と入口)
//   cct list / cct help
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// 自分(cct/cct.js)の 1 つ上がリポジトリ。振り分け先は登録簿の実パスでなく、ここから引く
// (登録簿が古くても、allow ルールのもとで古いスクリプトが走らないようにするため)
const REPO = path.resolve(__dirname, '..');
const CCT_JS = path.join(REPO, 'cct', 'cct.js');
const HOME = os.homedir();
const REGISTRY = path.join(HOME, '.cct', 'installed.json');
const BIN_DIR = path.join(HOME, '.local', 'bin');

const RESERVED = ['install', 'uninstall', 'list', 'help'];
const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/; // サブコマンド名(大文字を許すと予約語の検査をすり抜ける綴りが増える)
const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // ツールのフォルダ名(登録簿の鍵。区切り文字を含めない)
const MARK = 'cct-generated-shim'; // 入口に入れる印。上書きと削除の判定に使う
const SHIM_NAMES = ['cct', 'cct.cmd'];

const out = (s = '') => console.log(s);
const err = (s = '') => console.error(s);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// 登録簿のパスはスラッシュ区切りで持つ(JSON の中でバックスラッシュを二重にしないため)
const fwd = (p) => path.resolve(p).replace(/\\/g, '/');
// Windows は大文字小文字・区切りを区別しないので、比較は正規化してから行う
const samePath = (a, b) => {
  const n = (p) => fwd(p).replace(/\/+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

const reinstallHint = () => `  対処: node "${fwd(CCT_JS)}" install を叩き直す`;
const directHint = '  退避路: node <リポジトリ>/<ツール>/<スクリプト> で直接起動できる(例: node <リポジトリ>/claude-worklog/worklog.js list)';
// 故障時の共通の出口。cct が止まっても手が尽きないよう、打ち直しと直接起動を必ず添える
function die(msg, hints = [reinstallHint(), directHint]) {
  err(`cct: ${msg}`);
  hints.forEach((h) => err(h));
  return 1;
}

// ---- マニフェスト ----

// エントリがツールのフォルダの外に出ないこと。cct.json の書き換えで任意のスクリプトを起動させないため
function entryInside(dir, entry) {
  if (typeof entry !== 'string' || !entry || entry.includes('\0')) return false;
  if (path.isAbsolute(entry) || /^([a-zA-Z]:|[\\/])/.test(entry)) return false;
  const rel = path.relative(dir, path.resolve(dir, entry));
  return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

// cct.json を読んで { commands } か { error } を返す。hooks は cct では読まない(将来のフック登録用)
function readManifest(folder) {
  const dir = path.join(REPO, folder);
  let m;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'cct.json'), 'utf8'));
  } catch (e) {
    // ENOENT に加え ENOTDIR(フォルダが同名のファイルに置き換わった)も「無い」扱い。EACCES/EPERM は
    // 読めないだけで中身(名乗り)が分からず重複を否定できないので、欠落にせず問題として全体を止める
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? { error: 'cct.json が見つからない', missing: true } : { error: `cct.json を読めない(${e.message})` };
  }
  if (!isObj(m) || !isObj(m.commands)) return { error: 'commands がオブジェクトでない' };
  const commands = {};
  for (const [name, entry] of Object.entries(m.commands)) {
    if (!NAME_RE.test(name)) return { error: `コマンド名 "${name}" が不正(英小文字・数字・-・_ のみ)` };
    if (!entryInside(dir, entry)) return { error: `"${name}" のエントリがツールのフォルダの外を指している` };
    commands[name] = entry;
  }
  return { commands };
}

// リポジトリ直下で cct.json を持つフォルダ名
function scanFolders() {
  let ents;
  try { ents = fs.readdirSync(REPO, { withFileTypes: true }); } catch { return []; }
  return ents
    .filter((e) => e.isDirectory() && FOLDER_RE.test(e.name) && fs.existsSync(path.join(REPO, e.name, 'cct.json')))
    .map((e) => e.name).sort();
}

// 予約語・ツール間の名前の重なり。振り分けのたびにも呼ぶ(install の後に足された cct.json を見逃さないため)
function conflicts(tools) {
  const owners = new Map();
  const bad = [];
  for (const [folder, t] of Object.entries(tools)) {
    for (const name of Object.keys(t.commands)) {
      if (RESERVED.includes(name)) bad.push(`${folder}: "${name}" は予約語`);
      owners.set(name, [...(owners.get(name) || []), folder]);
    }
  }
  for (const [name, fs_] of owners) if (fs_.length > 1) bad.push(`"${name}" を ${fs_.join(' と ')} が名乗っている`);
  return bad;
}

// コマンド名を名乗るフォルダを探す(案内の文言を作るためだけ。振り分けには使わない)
function findClaimers(name, folders) {
  return folders.filter((f) => { const m = readManifest(f); return m.commands && hasOwn(m.commands, name); });
}

// ---- 登録簿 ----

function loadRegistry() {
  let reg;
  try {
    reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
  } catch (e) {
    return e.code === 'ENOENT' ? { state: 'missing' } : { state: 'broken', why: e instanceof SyntaxError ? 'JSON として読めない' : e.message };
  }
  const bad = (why) => ({ state: 'broken', why });
  if (!isObj(reg) || reg.version !== 1) return bad('version が 1 でない');
  if (!isObj(reg.tools)) return bad('tools がオブジェクトでない');
  if (reg.shims !== undefined && !(Array.isArray(reg.shims) && reg.shims.every((s) => typeof s === 'string'))) return bad('shims が文字列の配列でない');
  for (const [f, t] of Object.entries(reg.tools)) {
    if (!FOLDER_RE.test(f)) return bad(`ツール名 "${f}" が不正`);
    if (!isObj(t) || typeof t.path !== 'string' || !isObj(t.commands)) return bad(`${f} の形が不正`);
  }
  return { state: 'ok', reg };
}

function registryProblem(r) {
  return die(r.state === 'missing' ? '登録簿(~/.cct/installed.json)が無い。まだ install していない。' : `登録簿が壊れている(${r.why})。`);
}

function writeRegistry(reg) {
  fs.mkdirSync(path.dirname(REGISTRY), { recursive: true });
  // 書きかけを読まれないよう、一時ファイルに書いてから置き換える
  const tmp = `${REGISTRY}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`);
  fs.renameSync(tmp, REGISTRY);
}

// ---- 振り分け ----

function dispatch(name, args) {
  const r = loadRegistry();
  if (r.state !== 'ok') return registryProblem(r);
  // 登録簿に名前のあるフォルダの cct.json だけを読む。登録簿に無いフォルダ(古いコピーなど)は読まない
  const tools = {};
  const problems = [];
  const missing = [];
  for (const folder of Object.keys(r.reg.tools)) {
    const m = readManifest(folder);
    // フォルダか cct.json が無いツールは何も名乗れないので、重複の可能性が無く、警告して飛ばす。
    // cct.json があるのに壊れている・不正なときは、何を名乗っているか分からず重複を否定できないので全体を止める
    if (m.missing) { err(`cct: 警告: ${folder} の cct.json が見つからない。cct install を打ち直す(このツールは飛ばして続ける)`); missing.push(folder); }
    else if (m.error) problems.push(`${folder}: ${m.error}`); else tools[folder] = m;
  }
  if (problems.length) return die(`登録済みツールの cct.json に問題がある。\n  ${problems.join('\n  ')}`);
  const dup = conflicts(tools);
  if (dup.length) return die(`コマンド名が衝突している。振り分けずに止める。\n  ${dup.join('\n  ')}`, ['  対処: 重なっている cct.json を直すか、片方を cct uninstall <フォルダ名> で外す']);

  const owner = Object.keys(tools).find((f) => hasOwn(tools[f].commands, name));
  if (!owner) {
    const claimers = findClaimers(name, scanFolders().filter((f) => !hasOwn(r.reg.tools, f)));
    if (claimers.length) return die(`"${name}" は未登録のツール ${claimers.join(', ')} が名乗っている。`, claimers.map((f) => `  登録する: cct install ${f}`));
    const lost = missing.filter((f) => hasOwn(r.reg.tools[f].commands, name));
    if (lost.length) return die(`"${name}" を名乗る ${lost.join(', ')} の cct.json が見つからない。`);
    const known = Object.values(tools).flatMap((t) => Object.keys(t.commands)).sort();
    return die(`"${name}" というコマンドは無い。`, [`  登録済みのコマンド: ${known.join(', ') || '(なし)'}`, '  一覧: cct list / 使い方: cct help']);
  }
  // 登録簿の実パスは振り分けには使わず、食い違いの検出にだけ使う(リポジトリを動かした印)
  const actual = path.join(REPO, owner);
  if (!samePath(r.reg.tools[owner].path, actual)) {
    return die(`登録簿の ${owner} のパス(${r.reg.tools[owner].path})が今のリポジトリの場所(${fwd(actual)})と食い違う。振り分けずに止める。`);
  }
  const entry = path.resolve(actual, tools[owner].commands[name]);
  if (!fs.existsSync(entry)) return die(`${name} のエントリが無い: ${fwd(entry)}`);
  return run(entry, args);
}

// 子プロセスで起動する(同じプロセスで require すると、各ツールの「自分がメイン」前提が崩れる)。
// shell を通さず引数を配列で渡すので、cmd の CP932 で日本語が化ける経路は無い。
// node は PATH から探し直さず process.execPath にして、cct.js と子を同じ node で動かす
function run(entry, args) {
  // Ctrl+C は子にも届く。親が先に死ぬと子の終了を待てず、終了コードも失われるので無視して待つ
  process.on('SIGINT', () => {});
  const child = spawn(process.execPath, [entry, ...args], { stdio: 'inherit' });
  let failed = false;
  child.on('error', (e) => { failed = true; process.exitCode = die(`起動に失敗した: ${e.message}`); });
  child.on('close', (code, signal) => {
    if (failed) return; // 起動失敗では error の後にも close が来うる。案内つきの終了コードを上書きしない
    if (signal) err(`cct: 子プロセスが signal ${signal} で終了した`);
    process.exitCode = Number.isInteger(code) && code >= 0 ? code : 1; // Windows のクラッシュコード(3221225477 等)や 300 はそのまま返す。null・負(spawn 失敗の errno)だけ 1
  });
}

// ---- 入口(shim) ----

const shLiteral = (p) => p.replace(/[\\"$`]/g, '\\$&'); // sh の二重引用符の中で効く文字をエスケープ

function shimContents(repo) {
  const js = `${repo}/cct/cct.js`;
  const jsWin = js.replace(/\//g, '\\').replace(/%/g, '%%'); // バッチでは % を二重にする
  // 1 行目は #!/bin/sh でなければならない(拡張子の無いファイルは先頭が #! でないと Git Bash が実行しない)。
  // 存在確認は node を起動する前に置く。リポジトリを動かすと cct.js 自体が起動できず、
  // cct.js が出す案内に届かないため。文言は ASCII(.cmd は CP932 で読まれ、日本語が構文エラーになる)
  const sh = [
    '#!/bin/sh',
    `# ${MARK}: written by "cct install". Do not edit; re-run "cct install" instead.`,
    `if [ ! -f "${shLiteral(js)}" ]; then`,
    '  echo "cct: cct.js was not found. The repository was moved or deleted." >&2',
    '  echo "  Run: node <repository>/cct/cct.js install (from the new location)" >&2',
    '  exit 1',
    'fi',
    `exec node "${shLiteral(js)}" "$@"`,
    '',
  ].join('\n');
  // 括弧のブロックは使わない(パスに ) があると壊れる)。@echo off が無いと印の行が実行のたびに出力に混ざる。
  // node の行を `(goto) 2>nul & node ...` にするのは、cct install / uninstall が実行中のこの cct.cmd 自身を
  // 書き換え・削除したとき、node から戻った cmd がバイトオフセットで続きを読み直し「バッチ ファイルが見つかりません」や
  // 残骸の実行になるのを防ぐため。(goto) 2>nul は先にバッチの文脈を捨て、行の残りだけが実行されるので、
  // 戻った後に読み直すものが無く、終了コードも node のものがそのまま残る。
  // 素の `& exit /b` は読み直しを防げず、終了コードも 0 にする(実測)ので使わない。
  // sh 側は exec node で自身が置き換わり、戻って続きを読むことが無いので同じ対策は要らない
  const cmd = [
    '@echo off',
    `rem ${MARK}: written by "cct install". Do not edit; re-run "cct install" instead.`,
    `if exist "${jsWin}" goto run`,
    'echo cct: cct.js was not found. The repository was moved or deleted. 1>&2',
    'echo   Run: "node <repository>\\cct\\cct.js install" from the new location. 1>&2',
    'exit /b 1',
    ':run',
    `(goto) 2>nul & node "${jsWin}" %*`,
    '',
  ].join('\r\n');
  return { cct: sh, 'cct.cmd': cmd };
}

const hasMark = (text) => new RegExp(`^(#|rem) ${MARK}:`, 'm').test(text);

// 既存の入口との関係を決める。keep: 同じ / create: 無い / update: 印あり・中身が違う / blocked: 印が無い
function planShim(file, content) {
  let old;
  try { old = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? { file, content, action: 'create' } : { file, content, action: 'blocked' }; }
  if (old === content) return { file, content, action: 'keep' };
  return { file, content, action: hasMark(old) ? 'update' : 'blocked', old };
}

function showDiff(oldText, newText) {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) { if (a[i] !== undefined) out(`    - ${a[i]}`); if (b[i] !== undefined) out(`    + ${b[i]}`); }
  }
}

function pathAdvice() {
  const key = (p) => (process.platform === 'win32' ? fwd(p).toLowerCase() : fwd(p));
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  if (dirs.some((d) => key(d) === key(BIN_DIR))) return;
  out('');
  out(`${fwd(BIN_DIR)} が PATH に無い。cct を直接打てるよう、自分で足す(cct は PATH を書き換えない)。`);
  out('  Git Bash:   ~/.bashrc に  export PATH="$HOME/.local/bin:$PATH"  を追記');
  out('  PowerShell: [Environment]::SetEnvironmentVariable("Path", "$env:USERPROFILE\\.local\\bin;" + [Environment]::GetEnvironmentVariable("Path", "User"), "User")');
}

// ---- 引数(フォルダ名)の検査 ----

// install / uninstall はフォルダ名だけを受ける。サブコマンド名は、1 ツールが複数を名乗るので受けない
function badFolderArg(a, verb, known) {
  if (a.startsWith('-')) return { msg: `不明なオプション ${a}` };
  if (known.includes(a)) return null;
  const claimers = findClaimers(a, scanFolders());
  if (claimers.length) {
    return { msg: `"${a}" はサブコマンド名。${verb} にはツールのフォルダ名を渡す。`, hints: claimers.map((f) => `  cct ${verb} ${f}`) };
  }
  return { msg: `"${a}" は${verb === 'install' ? 'cct.json のあるフォルダ' : '登録済みのツール'}ではない。` };
}

// ---- install ----

function install(args) {
  const r = loadRegistry();
  const prev = r.state === 'ok' ? r.reg : null;
  if (r.state === 'broken') out(`注意: 既存の登録簿が壊れていた(${r.why})ので作り直す。`);
  const scanned = scanFolders();
  for (const a of args) {
    const bad = badFolderArg(a, 'install', scanned);
    if (bad) return die(bad.msg, bad.hints || []);
  }
  // 指定ツールは追加するだけ。登録済みの全ツールを現在のリポジトリで書き直す
  // (リポジトリを動かした後に一部だけ入れ直しても、残りが食い違いで止まらないように)
  const names = [...new Set([...(prev ? Object.keys(prev.tools) : []), ...(args.length ? args : scanned)])].sort();
  const tools = {};
  for (const f of names) {
    const m = readManifest(f);
    if (m.error) {
      if (args.includes(f)) return die(`${f}: ${m.error}`, []);
      out(`警告: ${f} は登録しない(${m.error})`);
    } else tools[f] = m;
  }
  const dup = conflicts(tools);
  if (dup.length) return die(`コマンド名が衝突している。何も書かずに止める。\n  ${dup.join('\n  ')}`, []);

  const repo = fwd(REPO);
  // .cmd は CP932 で読まれ、UTF-8 で書いた非 ASCII のパスは化ける。壊れた入口を置くより止める
  if (/[^\x20-\x7e]/.test(repo)) return die(`リポジトリのパスに ASCII 以外の文字がある(${repo})。cct.cmd に正しく埋められないので何も書かずに止める。`, []);
  const contents = shimContents(repo);
  const plans = SHIM_NAMES.map((n) => planShim(path.join(BIN_DIR, n), contents[n]));
  const blocked = plans.filter((p) => p.action === 'blocked');
  if (blocked.length) {
    return die(`既存のファイルに cct の印が無い。別のファイルとみなして、何も書かずに止める(登録簿も書かない)。\n  ${blocked.map((p) => fwd(p.file)).join('\n  ')}`,
      ['  対処: 中身を確かめ、不要なら退避か削除してから打ち直す']);
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  for (const p of plans) {
    if (p.action === 'keep') { out(`変更なし: ${fwd(p.file)}`); continue; }
    fs.writeFileSync(p.file, p.content, { mode: 0o755 });
    if (p.action === 'update') { out(`更新: ${fwd(p.file)}`); showDiff(p.old, p.content); } else out(`作成: ${fwd(p.file)}`);
  }
  const reg = { version: 1, repo, shims: plans.map((p) => fwd(p.file)), tools: {} };
  for (const [f, t] of Object.entries(tools)) {
    reg.tools[f] = { path: fwd(path.join(REPO, f)), commands: t.commands };
    const before = prev && prev.tools[f];
    if (!before) out(`登録: ${f}(${Object.keys(t.commands).join(', ')})`);
    else if (!samePath(before.path, reg.tools[f].path)) out(`パスを更新: ${f} ${before.path} -> ${reg.tools[f].path}`);
  }
  writeRegistry(reg);
  out(`登録簿: ${fwd(REGISTRY)}(${Object.keys(tools).length} ツール)`);
  pathAdvice();
  return 0;
}

// ---- uninstall ----

function uninstall(args) {
  const r = loadRegistry();
  if (args.length) {
    if (r.state !== 'ok') return registryProblem(r);
    const registered = Object.keys(r.reg.tools);
    for (const a of args) {
      const bad = badFolderArg(a, 'uninstall', registered);
      if (bad) return die(bad.msg, bad.hints || []);
    }
    for (const a of args) { delete r.reg.tools[a]; out(`登録を外した: ${a}`); }
    writeRegistry(r.reg);
    return 0;
  }
  // 引数なし: 入口と登録簿を全部外す。規則は 1 つ: 登録簿(と ~/.cct)を消してよいのは、候補の入口すべてが
  // 「存在しない」「cct の印が無い(cct の物でない)」「消せた」のどれかに確定したときだけ。
  // 読めない・消せないものが 1 つでもあれば登録簿を残し、やり直しで拾えるようにして非 0 で終わる。
  // 候補は、既定の入口 ∪ 登録簿の shims。登録簿が無い・壊れている・shims が無い・空、の場合分けはこの和集合で吸収する
  const cands = new Map();
  // 大文字小文字を区別しない環境(Windows・macOS)では小文字化して、同じ入口を二重に数えない
  const key = (f) => (['win32', 'darwin'].includes(process.platform) ? path.resolve(f).toLowerCase() : path.resolve(f));
  for (const n of SHIM_NAMES) { const f = path.join(BIN_DIR, n); cands.set(key(f), f); }
  if (r.state === 'broken') out(`注意: 登録簿が壊れている(${r.why})。既定の場所の入口を片付け、入口が全部片付いたときだけ壊れた登録簿も消す。`);
  for (const f of (r.state === 'ok' && r.reg.shims) || []) {
    // 登録簿は壊れたり手で書き換えられたりしうるので、載っていても名前と印を確かめてから消す
    if (!path.isAbsolute(f) || !SHIM_NAMES.includes(path.basename(f))) { out(`消さない(入口の名前でない): ${f}`); continue; }
    cands.set(key(f), f);
  }
  let left = 0;
  for (const f of cands.values()) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') continue;
      // 読み取り失敗の分類。EACCES/EPERM/EBUSY は「cct の物かもしれないが今は読めない」ので確定しない(登録簿を残す)。
      // EISDIR/ENOTDIR/ELOOP はファイルとして読めない形(ディレクトリなど)で、cct が生成した入口ではあり得ないので
      // 「cct の物でない」として飛ばす。未知のコードは登録簿を消さない安全側に倒して確定しない扱いにする
      if (['EISDIR', 'ENOTDIR', 'ELOOP'].includes(e.code)) { out(`消さない(ファイルでない: ${e.code}): ${f}`); continue; }
      out(`消さない(読めない: ${e.code || e.message}): ${f}`); left++; continue;
    }
    if (!hasMark(text)) { out(`消さない(cct の印が無い): ${f}`); continue; }
    try { fs.unlinkSync(f); } catch (e) { out(`消せなかった(${e.code || e.message}): ${f}`); left++; continue; }
    out(`削除: ${fwd(f)}`);
  }
  if (left) {
    const kept = r.state === 'ok' ? '登録簿は残した。' : r.state === 'broken' ? '壊れた登録簿もそのまま残した(入口の問題を解消して uninstall をやり直せば消える)。' : '';
    return die(`入口を ${left} 個消せなかった(読めない・消せない)。${kept}原因を直してから cct uninstall を打ち直す。`, []);
  }
  if (r.state !== 'missing') { fs.rmSync(REGISTRY, { force: true }); out(`削除: ${fwd(REGISTRY)}`); }
  try { fs.rmdirSync(path.dirname(REGISTRY)); } catch { /* 空でなければ残す */ }
  return 0;
}

// ---- list / help ----

function list() {
  const r = loadRegistry();
  if (r.state !== 'ok') return registryProblem(r);
  out(`リポジトリ: ${fwd(REPO)}`);
  const folders = Object.keys(r.reg.tools);
  if (!folders.length) out('登録済みのツールは無い。');
  for (const f of folders) {
    const t = r.reg.tools[f];
    out(`${f}\n  パス: ${t.path}\n  コマンド: ${Object.keys(t.commands).join(', ') || '(なし)'}`);
    if (!samePath(t.path, path.join(REPO, f))) out(`  注意: 今のリポジトリの場所(${fwd(path.join(REPO, f))})と食い違う。cct install を打ち直す`);
  }
  return 0;
}

const HELP = `cct: 自作コマンドの入口

  cct <コマンド> [引数...]      ツールへ振り分ける(例: cct worklog list)
  cct install [フォルダ名...]   入口を ~/.local/bin に置き、ツールを登録する(引数なしは cct.json のある全フォルダ)
  cct uninstall [フォルダ名...] 登録を外す(引数なしは全ツール・入口・登録簿)
  cct list                      登録済みのツールとコマンドを表示する
  cct help                      この表示

install / uninstall の引数はツールのフォルダ名(例: claude-worklog)で、コマンド名ではない。
最初の 1 回は node <リポジトリ>/cct/cct.js install で入れる。リポジトリを動かしたら新しい場所で同じものを叩き直す。
cct が動かないときは node <リポジトリ>/<ツール>/<スクリプト> で直接起動できる。`;

function main(argv) {
  const [sub, ...rest] = argv;
  if (sub === undefined) { err(HELP); return 1; }
  if (['help', '-h', '--help'].includes(sub)) { out(HELP); return 0; }
  if (sub === 'install') return install(rest);
  if (sub === 'uninstall') return uninstall(rest);
  if (sub === 'list') return rest.length ? die('list は引数を取らない。', []) : list();
  return dispatch(sub, rest);
}

const rc = main(process.argv.slice(2));
if (typeof rc === 'number') process.exitCode = rc;
