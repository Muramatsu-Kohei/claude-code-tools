'use strict';
// 変異テスト(docs/shutdown-after.md「テストの 4 段」の 4 段目)。判定の条件を 1 つずつ外した版を
// 自動で作ってテストを回し、すべての版でテストが失敗することを確かめる。失敗しない版(生き残った変異)が
// あれば、その条件はテストで守れていない。
//
// 使い方: node test/mutate.js   (数分かかるので test/run.js からは呼ばない。判定を変えたら手で回す)
//
// 作り方: shutdown-after/ を test/.tmp/mutants/<番号>/ に丸ごと写し、写した側の 1 か所だけを書き換えて、
// 写した側のテストを速い順に流す。本体のファイルには触れない。
//   自動: decide.js の `if (条件) return '...'` / `if (条件) reasons.push(` の行の条件を false にする。
//         条件が || / && でつながっていれば、各項を 1 つずつ false / true にした版も作る
//   手書き: 上の形に乗らない判定(合図の比較・確認の往復・予約の消費など)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(__dirname, '.tmp', 'mutants');
// 速い順。どれか 1 つでも失敗すれば変異は検出された
const SUITES = ['decide.test.js', 'invariants.test.js', 'hook.test.js', 'fault.test.js'];

// 括弧の外にある区切り(' || ' / ' && ')で分ける
function splitTop(expr, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && expr.startsWith(sep, i)) {
      parts.push(expr.slice(start, i));
      start = i + sep.length;
      i += sep.length - 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function autoMutants(source) {
  const out = [];
  const lines = source.split('\n');
  const re = /^(\s*(?:else )?if \()(.+?)(\) (?:return ['`]|reasons\.push\())/;
  lines.forEach((line, i) => {
    const m = line.match(re);
    if (!m) return;
    const [, head, cond, tail] = m;
    const rest = line.slice(m[0].length);
    const make = (newCond, label) => {
      const copy = lines.slice();
      copy[i] = `${head}${newCond}${tail}${rest}`;
      out.push({ file: 'decide.js', label: `decide.js:${i + 1} ${label}`, apply: () => copy.join('\n') });
    };
    make('false', `条件を外す: ${cond}`);
    for (const [sep, neutral] of [[' || ', 'false'], [' && ', 'true']]) {
      const parts = splitTop(cond, sep);
      if (parts.length < 2) continue;
      parts.forEach((p, k) => {
        const replaced = parts.map((q, j) => (j === k ? neutral : q)).join(sep);
        make(replaced, `項を外す: ${p.trim()}`);
      });
    }
  });
  return out;
}

// 手書きの変異。from は書き換え前に必ず 1 回だけ現れること(現れなければ変異の定義が古い = 失敗にする)
const MANUAL = [
  ['decide.js', "event.lastAssistantMessage.trim() === SIGNAL", 'event.lastAssistantMessage.includes(SIGNAL)', '合図を部分一致にする'],
  ['decide.js', "event.lastAssistantMessage.trim() === SIGNAL", 'true', '合図を見ない'],
  ['decide.js', "if (prev.confirm === 'requested') {", 'if (true) {', '確認を求めていなくても応答を合図として数える'],
  ['decide.js', "if (s.confirm === 'none') {", 'if (false) {', '確認を求めない'],
  ['decide.js', 'if (armErr) return', 'if (false) return', '予約の有効性を見ない'],
  ['decide.js', 'if (bgProblem) {', 'if (false) {', '背景の作業を見ない'],
  ['decide.js', 'if (list.length > 0) return name;', '', '背景の作業が残っていても空とみなす'],
  ['decide.js', "session: { ...s, status: 'waiting', confirm: 'none' }", "session: { ...s, status: 'waiting' }", '背景の作業が残る Stop で確認の往復を初期化しない'],
  ['decide.js', "session: { ...s, status: 'waiting', confirm: 'none' }", "session: { ...s, confirm: 'none' }", '背景の作業が残るセッションを waiting にしない(予約前に残した背景の作業を見落とす)'],
  ['hook.js', "const lock = input.hook_event_name === 'Stop' ? state.acquireLock(dir) : null;", "const lock = { file: '', token: '' };", 'ロックを取らずに判定する(同時の合図を取りこぼす)'],
  ['hook.js', "if (r.fire && !locked)", 'if (false)', 'ロックが取れなくても発動する'],
  ['decide.js', "case 'PreToolUse': {", "case 'PreToolUse-disabled': {", 'ツール呼び出しで作業中を記録し直さない'],
  ['decide.js', "raw.status === 'busy' && raw.confirm === confirm && raw.signaled === false && ", '', 'ツール呼び出しで、最近の記録なら idle でも書き直さない'],
  ['decide.js', "const confirm = prev.confirm === 'requested' ? 'requested' : 'none';", "const confirm = 'none';", '確認を求めた直後のツール呼び出しで往復を初期化する(block が連鎖する)'],
  ['decide.js', "const confirm = prev.confirm === 'requested' ? 'requested' : 'none';", 'const confirm = prev.confirm;', '合図の後のツール呼び出しで往復を初期化しない'],
  ['decide.js', "if (id === event.sessionId) continue;", "if (true) continue;", '他のセッションを見ない'],
  ['decide.js', "(isTime(s.lastStopAt) && s.lastStopAt >= armedAt)", 'false', '予約後に作業した idle のセッションを数えない'],
  ['decide.js', "confirm: CONFIRMS.includes(r.confirm) ? r.confirm : 'none',", 'confirm: r.confirm,', '壊れた確認の状態を初期化しない'],
  ['decide.js', "/^[A-Za-z0-9_-]{1,128}$/", '/^.{1,200}$/', 'セッション ID の形を確かめない'],
  ['decide.js', "case 'UserPromptSubmit':\n      return result(['busy'], { ...prev, status: 'busy', updatedAt: now, confirm: 'none', signaled: false });", "case 'UserPromptSubmit':\n      return result(['busy'], { ...prev, status: 'busy', updatedAt: now, signaled: false });", '新しい入力で確認の往復を初期化しない'],
  ['decide.js', "return result(['paused'], { ...prev, status: 'paused',", "return result(['paused'], { ...prev, status: 'idle',", '上限待ちを止める側に数えない'],
  ['state.js', 'v.armedAt !== expectedArmedAt', 'false', '消費する予約が判定に使ったものか確かめない'],
  ['state.js', "v === undefined || v === UNREADABLE ? { status: 'unreadable' } : v;", "v === UNREADABLE ? { status: 'unreadable' } : v;\n    if (v === undefined) delete sessions[name.slice(0, -5)];", '列挙後に読めない記録を飛ばす'],
  ['state.js', "return raw === UNREADABLE ? {} :", "return raw === UNREADABLE ? null :", '壊れた予約を「予約なし」とみなす'],
  ['hook.js', 'const fired = r.fire && state.consumeArm(dir, st.armed.armedAt);', 'const fired = r.fire;', '予約を消費せずに発動する'],
  ['hook.js', 'state.loadOwn(dir, input.session_id)', 'state.load(dir)', '作業中の記録を書くイベントでも全体を読む(他の記録が読めないと書き損ねる)'],
  ['state.js', '  for (let i = 0; i < WRITE_TRIES; i++) {', '  return writeJson(file, record);\n  for (let i = 0; i < WRITE_TRIES; i++) {', '自分の記録の書き込みを 1 回で諦める(前回の合図が残る)'],
  ['state.js', 'fs.linkSync(taken, armedFile)', 'fs.renameSync(taken, armedFile)', '消費しかけた予約を戻すとき新しい予約を上書きする'],
  ['cli.js', 'if (!force && hold) {', "if (!force && hold === 'busy') {", 'forget の歯止めを busy だけにする(waiting / paused / 確認中 / unreadable を消させる)'],
  ['cli.js', 'if (!force && hold) {', "if (!force && hold && !(hold === 'busy' && Date.now() - s.updatedAt >= 30 * 60000)) {", '古い busy を経過時間だけで forget させる(承認待ち・長いツール呼び出しを消す)'],
  ['cli.js', "s.signaled === true ? '合図あり'", "s.signaled ? '合図あり'", 'status の合図の表示を判定と違う基準にする'],
  ['cli.js', 'const since = prev !== null && !armProblem(prev, now) ? armSince(prev) : now;', 'const since = now;', '予約の更新で起点を今に動かす(前の予約の下で待っているセッションを素通しする)'],
  ['decide.js', "if (armErr === 'arm-in-future') s.lastStopAt = state.armed.armedAt;", '', '時計の巻き戻り中の Stop を今の時刻で記録する(追いついた後に予約前に見える)'],
  ['decide.js', 'return isTime(armed.since) && armed.since <= armed.armedAt ? armed.since : armed.armedAt;', 'return armed.armedAt;', '起点 since を使わない'],
  ['state.js', 'const LOCK_STALE_MS = 10000;', 'const LOCK_STALE_MS = 2000;', 'ロックの残骸判定をフックの timeout より短くする(動いているフックのロックを奪う)'],
  ['cli.js', '    status(dir, now);\n  } catch (e) {', '    status(dir, now);\n  } catch (e) {\n    throw e;', '予約の直後の一覧の失敗で確認の文を出さずに終わる'],
  ['cli.js', '    const prev = state.loadArm(dir);', '    const prev = state.load(dir).armed;', '予約が sessions/ の読み取りの失敗で止まる'],
  ['cli.js', 'ids.some((id) => holdReason(sessions[id], since))', "ids.some((id) => sessions[id].status !== 'idle')", 'status の案内を status だけで決める(確認中のまま止まったセッションに案内しない)'],
  ['cli.js', 'ids.some((id) => holdReason(sessions[id], since))', 'ids.some((id) => holdReason(sessions[id], null))', 'status の案内に予約後に合図していない記録を数えない'],
  ['cli.js', "  const hold = holdReason(s, armProblem(armed, now) ? null : armSince(armed));", '  const hold = holdReason(s, null);', 'forget の歯止めに予約後に合図していない記録を数えない(返事待ちを --force なしで消す)'],
  ['cli.js', "  const hold = holdReason(s, armProblem(armed, now) ? null : armSince(armed));", '  const hold = holdReason(s, armed ? armSince(armed) : null);', '期限切れの予約でも予約後に合図していない記録を数える(発動しない記録を消させない)'],
  // holdReason の unsignaled は return の三項演算子なので自動の変異の対象外。以前の onStop の reasons.push の行に
  // 自動で掛かっていた 3 通りをここで掛ける
  ['decide.js', "return workedSince(o, since) && !(o.confirm === 'answered' && o.signaled === true) ? 'unsignaled'", "return false ? 'unsignaled'", '予約後に合図していない記録で止めない'],
  ['decide.js', "return workedSince(o, since) && !(o.confirm === 'answered' && o.signaled === true) ? 'unsignaled'", "return true && !(o.confirm === 'answered' && o.signaled === true) ? 'unsignaled'", '予約前に止まった記録も合図なしとして止める'],
  ['decide.js', "return workedSince(o, since) && !(o.confirm === 'answered' && o.signaled === true) ? 'unsignaled'", "return workedSince(o, since) && true ? 'unsignaled'", '合図した記録も止める'],
  ['cli.js', "holdReason(s, since) === 'unsignaled' ? '合図なし' : ''", "''", 'status で確認を経ずに予約後の作業を終えた記録を「合図なし」と出さない'],
  ['cli.js', 'const since = prev !== null && !armProblem(prev, now) ? armSince(prev) : now;', 'const since = prev !== null && !armProblem(prev, now) ? prev.since : now;', '予約の更新で since をそのまま引き継ぐ(旧形式・壊れた since の予約で起点が今に倒れる)'],
  ['decide.js', '  if (since === null) return null;\n', '','holdReason が予約の無いときも since を比べる'],
  ['cli.js', 'const v = fs.existsSync(armedFile);', 'const v = state.load(dir).armed !== null;', 'cancel が sessions/ の読み取りの失敗で予約を消さずに終わる'],
  ['decide.js', 'if (event.headless === true) return', 'if (false) return', 'headless の Stop にも確認を求める'],
  ['hook.js', "headless: /^(sdk|print)/.test(process.env.CLAUDE_CODE_ENTRYPOINT || ''),", 'headless: false,', 'headless を見分けない'],
  ['state.js', "  const sessions = Object.create(null);\n  let names", "  const sessions = {};\n  let names", '__proto__ という ID の記録が走査から消える'],
  ['cli.js', '  const lock = state.acquireLock(dir);\n  try {\n    return fn(lock !== null);', '  const lock = null;\n  try {\n    return fn(lock !== null);', '予約の書き換えでロックを取らない'],
  ['state.js', '  fs.writeFileSync(file, JSON.stringify(record, null, 2));\n}', '}', '再試行を使い切ったら直接書かずに諦める(前回の合図が残る)'],
];

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === '.tmp') continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

function main() {
  fs.rmSync(WORK, { recursive: true, force: true });
  const mutants = autoMutants(fs.readFileSync(path.join(ROOT, 'decide.js'), 'utf8'));
  const autoCount = mutants.length;
  let broken = 0;
  for (const [file, from, to, label] of MANUAL) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    if (src.split(from).length !== 2) {
      console.log(`  FAIL 変異の定義が古い(${file} に 1 回だけ現れない): ${from}`);
      broken++;
      continue;
    }
    mutants.push({ file, label: `${file} ${label}`, apply: () => src.replace(from, to) });
  }
  // 自動の変異が極端に減ったら、正規表現が decide.js の書き方とずれた(=変異テストが空回りしている)。
  // 2026-12 時点で 13 件。禁止条件を減らしたときはここも下げる
  if (autoCount < 12) {
    console.log(`  FAIL 自動の変異が ${autoCount} 件しか作れない。decide.js の禁止条件の書き方と test/mutate.js の正規表現がずれている`);
    broken++;
  }

  const survivors = [];
  mutants.forEach((m, i) => {
    const dir = path.join(WORK, String(i));
    copyTree(ROOT, dir);
    fs.writeFileSync(path.join(dir, m.file), m.apply());
    let killedBy = null;
    for (const suite of SUITES) {
      const r = spawnSync(process.execPath, [path.join(dir, 'test', suite)], { encoding: 'utf8', windowsHide: true, timeout: 300000 });
      if (r.status !== 0) { killedBy = suite; break; }
    }
    console.log(`  ${killedBy ? 'PASS' : 'FAIL'} ${m.label}${killedBy ? `(${killedBy} が検出)` : ' — どのテストも失敗しない'}`);
    if (!killedBy) survivors.push(m.label);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log(`\n  変異 ${mutants.length} 件(自動 ${autoCount} / 手書き ${mutants.length - autoCount}): 検出 ${mutants.length - survivors.length} / 生存 ${survivors.length}`);
  if (survivors.length || broken) process.exitCode = 1;
}

main();
