'use strict';
// hook.js と cli.js を子プロセスで動かす端から端のテスト。decide の網羅は decide.test.js /
// invariants.test.js が受け持つので、ここは「状態を読む → decide → 結果を書く」の配線と、
// 出力(Claude に渡る文)・状態ファイル・CLI の表示を確かめる。
const fs = require('fs');
const path = require('path');
const { SIGNAL } = require('../decide');
const { makeHarness } = require('./harness');
const { makeSandbox, ev } = require('./sandbox');

const { check, report } = makeHarness();
const sb = makeSandbox('hook');

// --- 予約なし: 何も出力せず、状態だけ記録する ---
{
  const a = sb.hook(ev.prompt('A'));
  check('予約なしの UserPromptSubmit: 出力なし・終了 0', a.status === 0 && a.stdout === '', JSON.stringify(a));
  check('セッションの記録が busy で書かれる', sb.readJson('sessions/A.json').status === 'busy');
  const b = sb.hook(ev.stop('A', '完了しました。'));
  check('予約なしの Stop: Claude を止めない', b.status === 0 && b.stdout === '', JSON.stringify(b));
  check('Stop の後は idle', sb.readJson('sessions/A.json').status === 'idle');
  check('判定がログに残る(not-armed)', sb.log().some((e) => e.event === 'Stop' && e.reasons.includes('not-armed')));
}

// --- 予約して 1 セッションで完了の往復 → 発動(試験モードの記録)---
{
  sb.reset();
  const armed = sb.cli('--hours', '2');
  check('予約できる', armed.status === 0 && armed.stdout.includes('予約した') && armed.stdout.includes('試験モード'), JSON.stringify(armed));
  const a = sb.readJson('armed.json');
  check('armed.json に予約時刻・期限・種類', a && a.expiresAt - a.armedAt === 2 * 3600000 && a.action === 'shutdown', JSON.stringify(a));
  sb.hook(ev.prompt('A'));
  const s1 = sb.hook(ev.stop('A', '終わりました'));
  let out = null;
  try { out = JSON.parse(s1.stdout); } catch { /* 下で FAIL */ }
  check('予約中の最初の Stop: decision=block で確認を求める', out && out.decision === 'block' && out.reason.includes(SIGNAL), s1.stdout);
  check('まだ発動しない', sb.fires() === 0);
  const s2 = sb.hook(ev.stop('A', SIGNAL, { stop_hook_active: true }));
  check('合図の後の Stop: Claude を止めない', s2.status === 0 && s2.stdout === '', JSON.stringify(s2));
  check('試験モードの発動が 1 回だけ記録される', sb.fires() === 1);
  check('発動した予約は消えている', sb.readJson('armed.json') === undefined && !fs.readdirSync(sb.dir).some((f) => f.includes('consumed')));
  const s3 = sb.hook(ev.stop('A', SIGNAL));
  check('同じ合図をもう一度送っても二重に発動しない', sb.fires() === 1 && s3.stdout === '');
  const st = sb.cli('status');
  check('status: 予約なし・直近の Stop の判定(予約消費後なので not-armed)を出す', st.stdout.includes('予約: なし') && /直近の Stop の判定.*発動しない.*not-armed/.test(st.stdout), st.stdout);
}

// --- 2 セッション: もう一方が作業中なら発動せず、終わって合図すれば発動する ---
{
  sb.reset();
  sb.cli();
  sb.hook(ev.prompt('A'));
  sb.hook(ev.prompt('B'));
  sb.hook(ev.stop('A', 'x'));
  sb.hook(ev.stop('A', SIGNAL));
  check('B が busy の間は発動しない', sb.fires() === 0 && sb.log().some((e) => e.reasons.includes('other-busy:B')));
  const st = sb.cli('status');
  check('status: busy のセッションと forget の案内を出す', /B\s+busy/.test(st.stdout) && st.stdout.includes('forget'), st.stdout);
  sb.hook(ev.stop('B', 'x'));
  sb.hook(ev.stop('B', SIGNAL));
  check('B も合図したら発動する', sb.fires() === 1);
}

// --- 背景の作業・上限・セッション終了 ---
{
  sb.reset();
  sb.cli();
  sb.hook(ev.prompt('A'));
  const bg = sb.hook(ev.stop('A', 'x', { background_tasks: [{ id: 't1' }] }));
  check('背景の作業が残る Stop: 確認を求めず発動もしない', bg.stdout === '' && sb.fires() === 0);
  const missing = sb.hook({ hook_event_name: 'Stop', session_id: 'A', last_assistant_message: SIGNAL });
  check('背景の欄が無い Stop: 発動しない(欄の欠落をログに残す)', missing.stdout === '' && sb.log().some((e) => e.reasons.includes('background-tasks-missing') && e.backgroundTasks === 'undefined'));
  sb.hook(ev.failure('B'));
  sb.hook(ev.stop('A', 'x'));
  sb.hook(ev.stop('A', SIGNAL));
  check('StopFailure の B(上限待ち)がいる間は発動しない', sb.fires() === 0 && sb.readJson('sessions/B.json').status === 'paused');
  sb.hook(ev.end('B'));
  check('SessionEnd で記録が消える', sb.readJson('sessions/B.json') === undefined);
}

// --- CLI: forget・cancel・引数の検査・期限 ---
{
  sb.reset();
  sb.hook(ev.prompt('dead'));
  const f = sb.cli('forget', 'dead');
  check('forget で busy のまま残った記録を消せる', f.status === 0 && sb.readJson('sessions/dead.json') === undefined, JSON.stringify(f));
  fs.writeFileSync(path.join(sb.home, 'keep.json'), '{}');
  const bad = sb.cli('forget', '../../keep');
  check('forget はパスを含む ID を断る(sessions/ の外を消さない)', bad.status === 1 && fs.existsSync(path.join(sb.home, 'keep.json')), JSON.stringify(bad));
  for (const args of [['--hours', '0'], ['--hours', '25'], ['--hours', 'abc'], ['--hours'], ['bogus'], ['cancel', 'x']]) {
    const r = sb.cli(...args);
    check(`不正な引数 ${args.join(' ')}: 終了 1・予約しない`, r.status === 1 && sb.readJson('armed.json') === undefined, JSON.stringify(r));
  }
  sb.cli('--hours', '24');
  check('--hours 24 は受け付ける', sb.readJson('armed.json') !== undefined);
  const again = sb.cli();
  check('予約し直すと「更新」と表示し、期限は既定の 12 時間に戻る', again.stdout.includes('予約を更新した') && (() => { const a = sb.readJson('armed.json'); return a.expiresAt - a.armedAt === 12 * 3600000; })());
  const c = sb.cli('cancel');
  check('cancel で予約が消える', c.stdout.includes('取り消した') && sb.readJson('armed.json') === undefined);
  check('予約が無いときの cancel', sb.cli('cancel').stdout.includes('予約はなかった'));
  // 期限切れの予約は発動しない。status は無効として表示する
  sb.writeRaw('armed.json', JSON.stringify({ armedAt: Date.now() - 13 * 3600000, expiresAt: Date.now() - 3600000, action: 'shutdown' }));
  sb.hook(ev.prompt('A'));
  const s = sb.hook(ev.stop('A', SIGNAL));
  check('期限切れの予約: 確認を求めず発動しない', s.stdout === '' && sb.fires() === 0);
  check('status: 期限切れを無効として表示する', sb.cli('status').stdout.includes('arm-expired'));
}

// --- 壊れた入力・壊れた状態ファイル ---
{
  sb.reset();
  for (const input of ['', 'not json', '[]', 'null', '{"hook_event_name":"Stop"}', '{"hook_event_name":"Stop","session_id":"../x"}']) {
    const r = sb.hook(input);
    check(`壊れた入力 ${JSON.stringify(input)}: 出力なし・終了 0`, r.status === 0 && r.stdout === '', JSON.stringify(r));
  }
  check('不正な ID でファイルを作らない', !fs.existsSync(path.join(sb.dir, 'x.json')));
  sb.cli();
  sb.writeRaw('sessions/B.json', '{"status": "id');
  sb.hook(ev.prompt('A'));
  sb.hook(ev.stop('A', 'x'));
  sb.hook(ev.stop('A', SIGNAL));
  check('壊れた他セッションの記録: unreadable として発動を止める', sb.fires() === 0 && sb.log().some((e) => e.reasons.includes('other-unreadable:B')));
  check('status: 壊れた記録も一覧に出る', /B\s+unreadable/.test(sb.cli('status').stdout));
  sb.writeRaw('armed.json', '{"armedAt":');
  sb.writeRaw('sessions/B.json', '{"status":"idle"}');
  sb.hook(ev.prompt('A'));
  sb.hook(ev.stop('A', 'x'));
  const r = sb.hook(ev.stop('A', SIGNAL));
  check('壊れた armed.json: 確認を求めず発動しない', r.stdout === '' && sb.fires() === 0 && sb.log().some((e) => e.reasons.includes('arm-invalid')));
  check('status: 壊れた予約を無効として表示する', sb.cli('status').stdout.includes('arm-invalid'));
  // 状態ファイルの場所が決まらない(HOME も USERPROFILE も空)
  const noHome = sb.hook(ev.stop('A', SIGNAL), { USERPROFILE: '', HOME: '' });
  check('HOME が無い: 何もせず終了 0', noHome.status === 0 && noHome.stdout === '', JSON.stringify(noHome));
}

// --- 予約の消費は同時に走っても 1 つだけが成功する ---
// 各フックは自分の記録を書く前に全体を読むので、decide が 2 つ同時に fire を返す並びは作りにくい。
// 最後の砦である consumeArm(rename)を直接 8 プロセスで同時に叩き、成功が 1 つだけかを見る
{
  const { spawn } = require('child_process');
  const statePath = JSON.stringify(path.join(__dirname, '..', 'state.js'));
  const rounds = 10;
  let winners = [];
  const round = (i) => {
    sb.reset();
    const armedAt = Date.now();
    sb.writeRaw('armed.json', JSON.stringify({ armedAt, expiresAt: armedAt + 3600000, action: 'shutdown' }));
    const code = `const s=require(${statePath});process.stdout.write(String(s.consumeArm(${JSON.stringify(sb.dir)},${armedAt})))`;
    return Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const p = spawn(process.execPath, ['-e', code], { windowsHide: true });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('close', () => resolve(out));
    }))).then((outs) => { winners.push(outs.filter((o) => o === 'true').length); return i + 1 < rounds ? round(i + 1) : null; });
  };
  round(0).then(() => {
    check(`同時に 8 プロセスが予約を消費: 成功は毎回ちょうど 1 つ(${winners.join(',')})`, winners.every((n) => n === 1));
    // 判定と消費の間に予約し直された場合は、消費せずに戻す
    sb.reset();
    sb.writeRaw('armed.json', JSON.stringify({ armedAt: 2000, expiresAt: 3000, action: 'shutdown' }));
    const state = require('../state');
    check('判定に使った予約と違えば消費しない', state.consumeArm(sb.dir, 1000) === false && sb.readJson('armed.json').armedAt === 2000);
    check('予約が無ければ消費しない', (sb.reset(), state.consumeArm(sb.dir, 1000)) === false);
    report();
  });
}
