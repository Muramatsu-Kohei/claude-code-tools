'use strict';
// 安全の不変条件(docs/shutdown-after.md「テストの 4 段」の 2 段目)。複数セッションのイベント列を
// 種を固定した乱数で大量に作り、フックと CLI の動きをメモリ上で再現しながら、毎ステップ規則を検査する。
//
// 正解は decide.js の状態(sessions の confirm など)を使わず、イベントの履歴だけから組み立てる。
// 同じ状態を見て判定すると、状態の更新を誤ったときに正解も一緒に誤るため。
// 再現: SEED=<種> CASES=<列の本数> node test/invariants.test.js
const { decide, SIGNAL } = require('../decide');
const { makeHarness, makeRng } = require('./harness');

const { check, report } = makeHarness();
const SEED = Number(process.env.SEED) || 20261201;
const CASES = Number(process.env.CASES) || 3000;
const STEPS = 60;
const MIN = 60000;
const H = 3600000;

let totalFires = 0;
let totalBlocks = 0;
let totalRollbacks = 0;
let firstFailure = null;
const fail = (msg) => { if (!firstFailure) firstFailure = msg; };

for (let c = 0; c < CASES && !firstFailure; c++) {
  const seed = SEED + c;
  const rng = makeRng(seed);
  let now = 1_800_000_000_000;
  // 実装側の状態(hook.js と cli.js が書くものの再現)
  const state = { armed: null, sessions: {} };
  // 正解側: 予約の履歴と、セッションごとの生のイベント列
  // seq は「予約後の作業」を数え始めた手の番号。正解は時刻ではなく手の順序で「予約後か」を決める
  // (時計が巻き戻ると時刻の大小と前後関係が食い違うので、実装の since / lastStopAt の式を写さずに済む)
  let arm = null; // { at, until, since, seq }
  const history = {}; // id -> [{ kind, step, bgEmpty, msg, blocked }]
  // 時計が巻き戻った列では、実装が時刻で判断する分だけ正解より慎重になりうる(巻き戻り前の Stop が新しい予約より
  // 後の時刻に見えるなど)。その列では「実装が発動したなら正解も発動」の片側だけを確かめる
  let rolledBack = false;
  let nextId = 0;
  const live = () => Object.keys(history);
  const trace = [];

  for (let step = 0; step < STEPS && !firstFailure; step++) {
    // まれに時計を巻き戻す(H20。NTP の補正・手動の時刻変更)
    if (rng.next() < 0.01) {
      now -= 1 + rng.int(3 * H);
      rolledBack = true;
      totalRollbacks++;
      trace.push('clock-rollback');
    } else now += 1 + rng.int(40 * MIN);
    const roll = rng.next();
    const ids = live();
    if (roll < 0.08) {
      const hours = 1 + rng.int(12);
      // 有効な予約の更新は「予約後の作業」の起点を引き継ぐ。実装側の since は cli.js の arm の再現で、
      // 正解側は起点の手の番号(seq)を引き継ぐ
      const keep = arm !== null && arm.at <= now && now < arm.until;
      const since = keep ? arm.since : now;
      state.armed = { armedAt: now, expiresAt: now + hours * H, action: 'shutdown', since };
      arm = { at: now, until: now + hours * H, since, seq: keep ? arm.seq : step };
      trace.push(`arm ${hours}h`);
      continue;
    }
    if (roll < 0.1) {
      state.armed = null;
      arm = null;
      trace.push('cancel');
      continue;
    }
    if (roll < 0.15 || ids.length === 0) {
      const id = `s${nextId++}`;
      history[id] = [];
      trace.push(`new ${id}`);
      continue;
    }
    const id = rng.pick(ids);
    const h = history[id];
    // ツール呼び出しを除いた直前のイベント(確認の往復はツール呼び出しをまたいで続く)
    const prevReal = [...h].reverse().find((e) => e.kind !== 'PreToolUse');
    let event;
    if (roll < 0.17) event = { type: 'SessionEnd', sessionId: id };
    else if (roll < 0.2) event = { type: 'StopFailure', sessionId: id };
    else if (roll < 0.4) event = { type: 'UserPromptSubmit', sessionId: id };
    // ツール呼び出し。ターンの途中(確認を求めた直後の応答中も含む)のほか、idle に見えるセッションでも起こす
    // (入力の取りこぼし・他の Stop フックによる継続を表す)
    else if (roll < 0.52) event = { type: 'PreToolUse', sessionId: id };
    else {
      // 直前に確認を求められていれば合図を返すことが多い。求められていなくても合図の文字列を
      // 言うことがある(勝手に言った合図を数えないことを確かめる)
      const asked = prevReal && prevReal.kind === 'Stop' && prevReal.blocked;
      const r = rng.next();
      const msg = asked ? (r < 0.6 ? SIGNAL : r < 0.7 ? ` ${SIGNAL}\n` : 'どちらで進めますか?') : r < 0.2 ? SIGNAL : '完了しました。';
      const bgEmpty = rng.next() < 0.85;
      event = { type: 'Stop', sessionId: id, backgroundTasks: bgEmpty ? [] : [{ id: 'b' }], sessionCrons: bgEmpty || rng.next() < 0.5 ? [] : [{ id: 'c' }], lastAssistantMessage: msg };
      if (!bgEmpty && event.sessionCrons.length === 0 && event.backgroundTasks.length === 0) event.backgroundTasks.push({ id: 'b' });
    }

    // --- 正解: 履歴だけから「このイベントで発動すべきか」を組み立てる ---
    const armActive = arm !== null && arm.at <= now && now < arm.until;
    const isSignal = (m) => typeof m === 'string' && m.trim() === SIGNAL;
    const bgEmptyNow = event.type === 'Stop' && event.backgroundTasks.length === 0 && event.sessionCrons.length === 0;
    // あるセッションの履歴が [確認を求められた Stop, (ツール呼び出しだけ), 背景なしで合図だけの Stop] で終わっているか。
    // 確認を求められてから応答するまでのツール呼び出しは数えてよい。合図の後のイベントは何であれ合図を無効にする
    const signaledAtEnd = (list) => {
      const n = list.length;
      if (n < 2 || list[n - 1].kind !== 'Stop' || !list[n - 1].bgEmpty || !isSignal(list[n - 1].msg)) return false;
      let j = n - 2;
      while (j >= 0 && list[j].kind === 'PreToolUse') j--;
      return j >= 0 && list[j].kind === 'Stop' && list[j].blocked;
    };
    let oracleFire = false;
    if (event.type === 'Stop' && armActive && bgEmptyNow) {
      const selfAfter = [...h, { kind: 'Stop', step, bgEmpty: true, msg: event.lastAssistantMessage, blocked: false }];
      oracleFire = signaledAtEnd(selfAfter) && live().filter((o) => o !== id).every((o) => {
        const oh = history[o];
        const ol = oh[oh.length - 1];
        if (ol && ol.kind !== 'Stop') return false; // 作業中・上限待ち
        if (ol && !ol.bgEmpty) return false; // 背景の作業を残して止まった(予約の前でも、再開して作業が続く)
        if (ol && ol.blocked) return false; // 確認を求められて返事を書いている最中(ターンの途中。予約し直しの前でも)
        const worked = oh.some((e) => e.step > arm.seq);
        return !worked || signaledAtEnd(oh);
      });
    }

    // --- 実装: hook.js と同じ手順で decide を通す ---
    const armedBefore = state.armed;
    const r = decide(state, event, now);
    if (r.session === null) delete state.sessions[id];
    else if (r.session !== undefined) state.sessions[id] = r.session;
    // consumeArm 相当。このモデルでは判定と消費の間に割り込みが無く、decide は有効な予約が無ければ fire を
    // 返さないので常に r.fire と同じになる。下の「消費済みなのに発動」「発動したのに予約が残る」はその前提の
    // 確認にとどまり、同時の消費での「予約 1 回につき発動は最大 1 回」は hook.test.js の 8 プロセス同時消費が守る
    const fired = r.fire && state.armed !== null;
    if (fired) state.armed = null;
    trace.push(`${event.type} ${id}${event.type === 'Stop' ? ` bg=${bgEmptyNow ? 0 : 1} msg=${JSON.stringify(event.lastAssistantMessage)}` : ''} -> fire=${r.fire} block=${r.block !== null} [${r.reasons.join(',')}]`);

    // --- 正解側の履歴を進める ---
    if (event.type === 'SessionEnd') delete history[id];
    else if (event.type === 'Stop') h.push({ kind: 'Stop', step, bgEmpty: bgEmptyNow, msg: event.lastAssistantMessage, blocked: r.block !== null });
    else h.push({ kind: event.type, step });
    if (fired) arm = null;
    if (r.block) totalBlocks++;
    if (fired) totalFires++;

    // --- 規則 ---
    const where = `seed=${seed} step=${step}\n${trace.join('\n')}`;
    if (rolledBack ? r.fire && !oracleFire : r.fire !== oracleFire) fail(`発動の判定が正解と食い違う(実装 ${r.fire} / 正解 ${oracleFire})\n${where}`);
    if (r.fire && event.type !== 'Stop') fail(`Stop 以外で発動した\n${where}`);
    if (r.fire && !armActive) fail(`予約が無いか期限切れなのに発動した\n${where}`);
    if (r.fire && !bgEmptyNow) fail(`背景の作業が残っているのに発動した\n${where}`);
    if (r.fire && Object.entries(state.sessions).some(([o, s]) => o !== id && s.status !== 'idle')) fail(`busy / paused / waiting のセッションがあるのに発動した\n${where}`);
    if (r.fire && live().some((o) => o !== id && history[o].some((e, k, a) => k === a.length - 1 && e.kind === 'Stop' && !e.bgEmpty))) fail(`背景の作業を残したセッションがあるのに発動した\n${where}`);
    if (r.fire && armedBefore === null) fail(`予約の消費済みなのに発動した\n${where}`);
    if (fired && state.armed !== null) fail(`発動したのに予約が残っている\n${where}`);
    if (r.block && (!armActive || !bgEmptyNow)) fail(`予約が無効・背景の作業ありなのに確認を求めた\n${where}`);
    if (r.block && prevReal && prevReal.kind === 'Stop' && prevReal.blocked) fail(`確認を 2 回続けて求めた(Stop の block の連鎖)\n${where}`);
  }
}

check(`乱数のイベント列 ${CASES} 本 × ${STEPS} 手で規則を破らない(SEED=${SEED})`, firstFailure === null, firstFailure);
// 発動も確認も一度も起きない生成器では、上の検査が素通りしているだけになる
check(`発動(${totalFires} 回)と確認(${totalBlocks} 回)と時計の巻き戻り(${totalRollbacks} 回)が十分な回数起きている`, totalFires >= 50 && totalBlocks >= 200 && totalRollbacks >= 100);
report();
