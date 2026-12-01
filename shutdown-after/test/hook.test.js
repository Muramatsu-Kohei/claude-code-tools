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

// --- ツール呼び出しで作業中を記録し直す(入力の記録を取りこぼしたセッションを見落とさない)---
{
  sb.reset();
  // B は予約前に終わって idle。その後の入力の記録を取りこぼしたまま作業している(フックの失敗など)
  sb.hook(ev.prompt('B'));
  sb.hook(ev.stop('B', 'x'));
  sb.cli();
  sb.hook(ev.prompt('A'));
  const before = sb.log().length;
  const t = sb.hook({ hook_event_name: 'PreToolUse', session_id: 'B', tool_name: 'Bash', tool_input: { command: 'ls' } });
  check('PreToolUse: 何も出力しない(ツール呼び出しを止めない)', t.status === 0 && t.stdout === '', JSON.stringify(t));
  check('PreToolUse: idle だった B を busy に戻す', sb.readJson('sessions/B.json').status === 'busy');
  sb.hook({ hook_event_name: 'PreToolUse', session_id: 'B', tool_name: 'Read' });
  check('2 回目の PreToolUse は記録もログも書かない', sb.log().length === before + 1, String(sb.log().length - before));
  sb.hook(ev.stop('A', 'x'));
  sb.hook(ev.stop('A', SIGNAL));
  check('ツールを使っている B がいる間は、A が合図しても発動しない', sb.fires() === 0 && sb.log().some((e) => e.reasons.includes('other-busy:B')));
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
  const recent = sb.cli('forget', 'dead');
  check('forget: 30 分以内に busy になった記録は --force なしでは断る', recent.status === 1 && recent.stderr.includes('--force') && sb.readJson('sessions/dead.json') !== undefined, JSON.stringify(recent));
  const f = sb.cli('forget', 'dead', '--force');
  check('forget --force で消せる', f.status === 0 && sb.readJson('sessions/dead.json') === undefined, JSON.stringify(f));
  sb.writeRaw('sessions/old.json', JSON.stringify({ status: 'busy', updatedAt: Date.now() - 2 * 3600000 }));
  sb.cli();
  // 2 時間前の busy も、権限の承認待ちや長いツール呼び出しかもしれないので --force なしでは消さない
  const oNoForce = sb.cli('forget', 'old');
  check('forget: 古い busy も --force なしでは断る(承認待ち・長いツール呼び出しと区別できない)', oNoForce.status === 1 && oNoForce.stderr.includes('承認待ち') && sb.readJson('sessions/old.json') !== undefined, JSON.stringify(oNoForce));
  const o = sb.cli('forget', 'old', '--force');
  check('forget --force: 予約が残っていることを知らせる', o.status === 0 && sb.readJson('sessions/old.json') === undefined && o.stdout.includes('予約が残っている'), JSON.stringify(o));
  // 作業中を示さない記録(合図済みの idle)は --force なしで消せる
  sb.writeRaw('sessions/done.json', JSON.stringify({ status: 'idle', confirm: 'answered', signaled: true, lastStopAt: Date.now(), updatedAt: Date.now() }));
  check('forget: 作業中を示さない記録は --force なしで消せる', sb.cli('forget', 'done').status === 0 && sb.readJson('sessions/done.json') === undefined);
  // フックが書く形でない名前の記録も、status の案内どおりに消せる(パスとして働く文字を含まない限り)
  sb.writeRaw('sessions/old copy.json', JSON.stringify({ status: 'busy', updatedAt: Date.now() }));
  check('forget: 空白を含む名前の記録も --force で消せる', sb.cli('forget', 'old copy', '--force').status === 0 && !fs.existsSync(path.join(sb.dir, 'sessions', 'old copy.json')));
  check('forget: .. は断る', sb.cli('forget', '..', '--force').status === 1);
  // 合図の表示は判定と同じく signaled === true だけ
  sb.writeRaw('sessions/textsig.json', JSON.stringify({ status: 'idle', confirm: 'answered', signaled: 'true', lastStopAt: Date.now(), updatedAt: Date.now() }));
  check('status: signaled が文字列の "true" なら「合図なし」と出す', /textsig\s+idle\s+\S+ 分前\s+合図なし/.test(sb.cli('status').stdout));
  sb.cli('forget', 'textsig', '--force');
  // waiting / paused は Stop の後に updatedAt が更新されないので、古く見えても --force なしでは消さない
  for (const status of ['waiting', 'paused']) {
    sb.writeRaw(`sessions/${status}.json`, JSON.stringify({ status, updatedAt: Date.now() - 2 * 3600000, lastStopAt: Date.now() - 2 * 3600000 }));
    const w = sb.cli('forget', status);
    check(`forget: 2 時間前の ${status} も --force なしでは断る`, w.status === 1 && w.stderr.includes('--force') && sb.readJson(`sessions/${status}.json`) !== undefined, JSON.stringify(w));
    check(`forget --force で ${status} を消せる`, sb.cli('forget', status, '--force').status === 0 && sb.readJson(`sessions/${status}.json`) === undefined);
  }
  // updatedAt が欠けた・数値でない記録と読めない記録は、経過時間が分からないので --force を求める
  for (const [name, text] of [['noupdated', JSON.stringify({ status: 'busy' })], ['textupdated', JSON.stringify({ status: 'busy', updatedAt: 'x' })], ['broken', '{']]) {
    sb.writeRaw(`sessions/${name}.json`, text);
    const r = sb.cli('forget', name);
    check(`forget: ${name} の記録は経過時間が分からないので --force なしでは断る`, r.status === 1 && r.stderr.includes('--force') && fs.existsSync(path.join(sb.dir, 'sessions', `${name}.json`)), JSON.stringify(r));
    sb.cli('forget', name, '--force');
  }
  // 予約の更新(期限の延長)は「予約後の作業」の起点(since)を引き継ぐ。期限切れの後の予約は起点を今にする
  {
    const before = sb.readJson('armed.json');
    const re = sb.cli('--hours', '3');
    const after = sb.readJson('armed.json');
    check('予約の更新: armedAt は今に変わるが since は前の起点を引き継ぐ', re.status === 0 && after.armedAt >= before.armedAt && after.since === (before.since || before.armedAt), JSON.stringify({ before, after }));
    sb.writeRaw('armed.json', JSON.stringify({ armedAt: 1000, expiresAt: 2000, action: 'shutdown', since: 500 }));
    sb.cli();
    const fresh = sb.readJson('armed.json');
    check('期限切れの予約の後の予約: since は今', fresh.since === fresh.armedAt, JSON.stringify(fresh));
    // since の無い(旧形式の)予約・since が armedAt より後の壊れた予約からの更新は、旧 armedAt を起点にする。
    // prev.since をそのまま引き継ぐと undefined や壊れた値が書かれ、decide 側で起点が今に倒れて素通しする
    const t = Date.now() - 3600000;
    for (const [label, prevArm] of [['since の無い予約', { armedAt: t, expiresAt: t + 6 * 3600000, action: 'shutdown' }], ['since が armedAt より後の予約', { armedAt: t, expiresAt: t + 6 * 3600000, action: 'shutdown', since: t + 60000 }]]) {
      sb.writeRaw('armed.json', JSON.stringify(prevArm));
      sb.cli('--hours', '3');
      const upd = sb.readJson('armed.json');
      check(`予約の更新: ${label}からは旧 armedAt を起点にする`, upd.since === t && upd.armedAt > t, JSON.stringify(upd));
    }
  }
  // 予約後に作業して合図していない idle の記録(質問して返事を待っているなど)は発動を止めるので、forget の歯止めと
  // status の案内の対象にする。予約が無ければ(期限切れ・取り消し後)止めないので --force なしで消せる
  {
    const now = Date.now();
    sb.writeRaw('armed.json', JSON.stringify({ armedAt: now - 3600000, expiresAt: now + 3600000, action: 'shutdown', since: now - 3600000 }));
    const asking = { status: 'idle', confirm: 'answered', signaled: false, lastStopAt: now - 60000, updatedAt: now - 60000 };
    const plain = { status: 'idle', confirm: 'none', signaled: false, lastStopAt: now - 60000, updatedAt: now - 60000 };
    sb.writeRaw('sessions/asking.json', JSON.stringify(asking));
    sb.writeRaw('sessions/plain.json', JSON.stringify(plain));
    const st = sb.cli('status').stdout;
    check('status: 予約後に合図していない idle の記録に「合図なし」と案内を出す', /asking\s+idle\s+\S+ 分前\s+合図なし/.test(st) && /plain\s+idle\s+\S+ 分前\s+合図なし/.test(st) && st.includes('予約後に合図なし'), st);
    const fa = sb.cli('forget', 'asking');
    check('forget: 予約後に合図していない記録は --force なしでは断る', fa.status === 1 && fa.stderr.includes('まだ合図していない') && sb.readJson('sessions/asking.json') !== undefined, JSON.stringify(fa));
    const fp = sb.cli('forget', 'plain');
    check('forget: 確認を経ずに予約後の作業を終えた記録も --force なしでは断る', fp.status === 1 && sb.readJson('sessions/plain.json') !== undefined, JSON.stringify(fp));
    // 期限切れの予約が残っている場合(取り消しと違い armed.json はある)も、発動しないので数えない
    sb.writeRaw('armed.json', JSON.stringify({ armedAt: now - 3 * 3600000, expiresAt: now - 3600000, action: 'shutdown', since: now - 3 * 3600000 }));
    const st2 = sb.cli('status').stdout;
    check('status: 予約が期限切れなら、返事待ちの記録だけでは案内を出さない', !st2.includes('発動しない') && !/plain\s+idle\s+\S+ 分前\s+合図なし/.test(st2), st2);
    check('forget: 予約が期限切れなら返事待ちの記録は --force なしで消せる', sb.cli('forget', 'asking').status === 0 && sb.readJson('sessions/asking.json') === undefined);
    sb.cli('cancel');
    check('forget: 予約を取り消した後も --force なしで消せる', sb.cli('forget', 'plain').status === 0 && sb.readJson('sessions/plain.json') === undefined);
    sb.cli();
  }
  // 取り消しは、ロックが持たれていても(待ち切れなくても)行う。発動しない側の操作なので諦めない
  sb.writeRaw('lock', 'held-by-other');
  const t0 = Date.now();
  const lockedCancel = sb.cli('cancel');
  const waited = Date.now() - t0;
  check('cancel: ロックが取れなくても予約を消す', lockedCancel.status === 0 && sb.readJson('armed.json') === undefined && lockedCancel.stdout.includes('取り消した'), JSON.stringify(lockedCancel));
  check('cancel: ロックが取れなかったときは、間に合わなかった可能性を知らせる', lockedCancel.stdout.includes('間に合わなかった可能性'), lockedCancel.stdout);
  // ロックを取りにいっている(Stop フックの判定と並ばない)ことの確認。取りにいかなければ待たずに終わる
  check(`cancel: ロックが空くのを待ってから消す(${waited} ms)`, waited >= 900);
  check('cancel: 他人のロックは消さない', fs.existsSync(path.join(sb.dir, 'lock')));
  fs.unlinkSync(path.join(sb.dir, 'lock'));
  sb.cli();
  sb.cli('cancel');
  check('forget: 記録の無い ID は終了 1', sb.cli('forget', 'nobody').status === 1);
  check('予約の出力に、作業中のセッションが載っているかの確認を促す文がある', (() => { const r = sb.cli(); sb.cli('cancel'); return r.stdout.includes('busy / waiting で載っているか'); })());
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
  // 実行の失敗(未知の action)は判定の記録に残り、status に「発動したが実行に失敗」と出る
  sb.reset();
  sb.writeRaw('armed.json', JSON.stringify({ armedAt: Date.now() - 60000, expiresAt: Date.now() + 3600000, action: 'hibernate' }));
  sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: Date.now() - 1000, updatedAt: Date.now() - 1000 }));
  sb.hook(ev.stop('A', SIGNAL));
  const failedStop = sb.log().filter((e) => e.event === 'Stop').pop();
  check('未知の action: 実行せず、判定の記録に executeError を残す', sb.fires() === 0 && failedStop && failedStop.fired === true && /hibernate/.test(failedStop.executeError), JSON.stringify(failedStop));
  check('status: 実行に失敗した発動をそう表示する', sb.cli('status').stdout.includes('実行に失敗'));
  // 一部が壊れた Stop の記録(reasons が配列でない)があっても、予約の表示を最後まで出す
  sb.reset();
  sb.writeRaw('log.jsonl', JSON.stringify({ at: 'x', event: 'Stop', reasons: 'broken' }) + '\n');
  const armedOut = sb.cli();
  check('壊れた Stop の記録があっても予約は終了 0 で、確認を促す文まで出す', armedOut.status === 0 && armedOut.stdout.includes('busy / waiting で載っているか'), JSON.stringify(armedOut));
  sb.cli('cancel');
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

// --- 確認中のまま止まったセッション・headless・プロトタイプを書き換える名前・読めない sessions/ ---
{
  const now = Date.now();
  const confirming = { status: 'idle', confirm: 'requested', signaled: false, lastStopAt: now - 3 * 3600000, updatedAt: now - 3 * 3600000 };
  sb.reset();
  sb.cli();
  sb.writeRaw('sessions/C.json', JSON.stringify(confirming));
  const st = sb.cli('status').stdout;
  check('status: 確認中のまま止まったセッション(idle と表示)にも forget の案内を出す', /C\s+idle/.test(st) && st.includes('確認中 / unreadable / 予約後に合図なし のセッションが残っている間は発動しない'), st);
  const fc = sb.cli('forget', 'C');
  check('forget: 確認への返事の途中のセッションは、古くても --force なしでは断る', fc.status === 1 && fc.stderr.includes('--force') && sb.readJson('sessions/C.json') !== undefined, JSON.stringify(fc));

  // headless(claude -p)の Stop には確認の block を返さず、記録は残して他のセッションの発動を止める
  sb.reset();
  sb.cli();
  const headless = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  sb.hook(ev.prompt('H'), headless);
  const hs = sb.hook(ev.stop('H', '要約です'), headless);
  check('headless の Stop: 確認を求めない(出力なし)', hs.status === 0 && hs.stdout === '' && sb.readJson('sessions/H.json').status === 'idle', JSON.stringify(hs));
  sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: Date.now(), updatedAt: Date.now() }));
  sb.hook(ev.stop('A', SIGNAL));
  check('headless のセッションが残っている間は、他のセッションの合図で発動しない', sb.fires() === 0 && sb.log().some((e) => e.reasons && e.reasons.includes('other-unsignaled:H')));
  sb.hook(ev.end('H'), headless);
  sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: Date.now(), updatedAt: Date.now() }));
  sb.hook(ev.stop('A', SIGNAL));
  check('headless のセッションが終わった(SessionEnd)後は発動する', sb.fires() === 1);
  check('対話の entrypoint(cli)は headless 扱いしない', (() => { sb.reset(); sb.cli(); sb.hook(ev.prompt('I'), { CLAUDE_CODE_ENTRYPOINT: 'cli' }); return sb.hook(ev.stop('I', 'x'), { CLAUDE_CODE_ENTRYPOINT: 'cli' }).stdout.includes('decision'); })());

  // __proto__.json はプレーンなオブジェクトに詰めると自分のプロパティにならず、走査から消える
  sb.reset();
  sb.cli();
  sb.writeRaw('sessions/__proto__.json', JSON.stringify({ status: 'busy', updatedAt: Date.now() }));
  sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: Date.now(), updatedAt: Date.now() }));
  sb.hook(ev.stop('A', SIGNAL));
  check('__proto__ という ID の busy の記録も発動を止める', sb.fires() === 0 && sb.log().some((e) => e.reasons && e.reasons.includes('other-busy:__proto__')));

  // sessions/ が読めなくても(ここではディレクトリでなくファイル)、取り消しは必ず行う
  sb.reset();
  sb.cli();
  fs.rmSync(path.join(sb.dir, 'sessions'), { recursive: true, force: true });
  sb.writeRaw('sessions', 'not a directory');
  const bc = sb.cli('cancel');
  check('sessions/ が読めなくても cancel は予約を消す', bc.status === 0 && sb.readJson('armed.json') === undefined && bc.stdout.includes('取り消した'), JSON.stringify(bc));
  // 予約の直後の一覧が表示できなくても(sessions/ が読めない)、予約が有効なことと最後の確認の文は出す
  const armBroken = sb.cli();
  check('予約の直後に一覧を表示できなくても、予約が有効なことと確認の文を出す(終了 1)', armBroken.status === 1 && armBroken.stdout.includes('予約は有効だが') && armBroken.stdout.includes('busy / waiting で載っているか'), JSON.stringify(armBroken));
}

// --- ロック: 握られていれば発動だけを諦め、異常終了の残骸なら奪う ---
{
  const prepare = () => {
    sb.reset();
    sb.cli();
    const now = Date.now();
    sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: now, updatedAt: now }));
  };
  prepare();
  sb.writeRaw('lock', 'someone-else');
  const held = sb.hook(ev.stop('A', SIGNAL));
  check('ロックが握られている: 発動せず lock-unavailable を記録、セッションの記録は書く', held.status === 0 && sb.fires() === 0 && sb.log().some((e) => e.reasons && e.reasons.includes('lock-unavailable')) && sb.readJson('sessions/A.json').confirm === 'answered', JSON.stringify(held));
  check('他人のロックは消さない', fs.readFileSync(path.join(sb.dir, 'lock'), 'utf8') === 'someone-else');
  // フックの timeout(5 秒)を超えていても 10 秒未満のロックは、まだ動いている遅いフックかもしれないので奪わない
  prepare();
  sb.writeRaw('lock', 'slow-hook');
  const sevenSecAgo = new Date(Date.now() - 7000);
  fs.utimesSync(path.join(sb.dir, 'lock'), sevenSecAgo, sevenSecAgo);
  sb.hook(ev.stop('A', SIGNAL));
  check('7 秒前のロック(遅いフック)は奪わず、発動を諦める', sb.fires() === 0 && fs.readFileSync(path.join(sb.dir, 'lock'), 'utf8') === 'slow-hook' && sb.log().some((e) => e.reasons && e.reasons.includes('lock-unavailable')));
  prepare();
  sb.writeRaw('lock', 'crashed');
  const old = new Date(Date.now() - 30000);
  fs.utimesSync(path.join(sb.dir, 'lock'), old, old);
  sb.hook(ev.stop('A', SIGNAL));
  check('古いロック(異常終了の残骸)は奪って発動し、自分のロックは手放す', sb.fires() === 1 && !fs.existsSync(path.join(sb.dir, 'lock')));
}

// --- 同時に合図しても取りこぼさない(ロックで 1 本ずつ判定するので、最後の 1 つが他の合図を読める)---
{
  const { spawn } = require('child_process');
  const ids = ['A', 'B'];
  // 各フックが他のセッションを列挙した直後に 400 ms 止まるようにして、読みと書きを確実に重ねる。重ねないと
  // node の起動のばらつきで実質 1 本ずつ動き、ロックを外しても通ってしまう。ロックがあれば 1 本ずつ並び
  // (後の 1 つの待ちは約 400 ms で LOCK_WAIT_MS に収まる)、後の 1 つが先の合図を読んで発動する。
  // ロックが無ければ両方が合図の書かれる前を読み、どちらも発動しない。
  // 2 セッションにしているのは、4 セッション・150 ms では Windows の起動のずれが待ちを超え、ロックを外しても
  // 5 ラウンド中 3 ラウンドが通ったため(待ちを延ばすとロックの待ちの上限を超えるので、本数の方を減らした)
  const delayEnv = {
    NODE_OPTIONS: `--require "${path.join(__dirname, 'fault-fs.js').replace(/\\/g, '/')}"`,
    SA_FAULT: JSON.stringify({ call: 'readdirSync', nth: 1, match: '.shutdown-after', kind: 'delay', ms: 400 }),
  };
  const runRound = () => {
    sb.reset();
    sb.cli();
    const now = Date.now();
    for (const id of ids) sb.writeRaw(`sessions/${id}.json`, JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: now, updatedAt: now }));
    return Promise.all(ids.map((id) => new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(__dirname, '..', 'hook.js')], { env: { ...process.env, USERPROFILE: sb.home, HOME: sb.home, CLAUDE_CODE_ENTRYPOINT: 'cli', ...delayEnv }, windowsHide: true });
      p.on('close', resolve);
      p.stdin.end(JSON.stringify(ev.stop(id, SIGNAL)));
    }))).then(() => sb.fires());
  };
  module.exports.concurrentSignals = (async () => {
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await runRound());
    check(`2 セッションが同時に合図: 毎回ちょうど 1 回発動する(${results.join(',')})`, results.every((n) => n === 1));
  })();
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
  module.exports.concurrentSignals.then(() => round(0)).then(() => {
    check(`同時に 8 プロセスが予約を消費: 成功は毎回ちょうど 1 つ(${winners.join(',')})`, winners.every((n) => n === 1));
    // 判定と消費の間に予約し直された場合は、消費せずに戻す
    sb.reset();
    sb.writeRaw('armed.json', JSON.stringify({ armedAt: 2000, expiresAt: 3000, action: 'shutdown' }));
    const state = require('../state');
    check('判定に使った予約と違えば消費しない', state.consumeArm(sb.dir, 1000) === false && sb.readJson('armed.json').armedAt === 2000);
    check('予約が無ければ消費しない', (sb.reset(), state.consumeArm(sb.dir, 1000)) === false);
    // 消費しかけた予約を戻すとき、その間に書かれた新しい予約(予約し直し)を古い予約で上書きしない
    sb.reset();
    sb.writeRaw('armed.json', JSON.stringify({ armedAt: 3000, expiresAt: 4000, action: 'shutdown' }));
    sb.writeRaw('taken', JSON.stringify({ armedAt: 2000, expiresAt: 3000, action: 'shutdown' }));
    state.restoreArm(path.join(sb.dir, 'taken'), path.join(sb.dir, 'armed.json'));
    check('予約を戻すとき、新しい予約があれば上書きせずに捨てる', sb.readJson('armed.json').armedAt === 3000 && !fs.existsSync(path.join(sb.dir, 'taken')));
    fs.unlinkSync(path.join(sb.dir, 'armed.json'));
    sb.writeRaw('taken', JSON.stringify({ armedAt: 2000, expiresAt: 3000, action: 'shutdown' }));
    state.restoreArm(path.join(sb.dir, 'taken'), path.join(sb.dir, 'armed.json'));
    check('予約を戻すとき、戻し先が空なら戻す', sb.readJson('armed.json').armedAt === 2000 && !fs.existsSync(path.join(sb.dir, 'taken')));
    report();
  });
}
