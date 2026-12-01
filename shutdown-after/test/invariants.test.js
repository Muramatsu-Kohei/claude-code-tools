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
let firstFailure = null;
const fail = (msg) => { if (!firstFailure) firstFailure = msg; };

for (let c = 0; c < CASES && !firstFailure; c++) {
  const seed = SEED + c;
  const rng = makeRng(seed);
  let now = 1_800_000_000_000;
  // 実装側の状態(hook.js と cli.js が書くものの再現)
  const state = { armed: null, sessions: {} };
  // 正解側: 予約の履歴と、セッションごとの生のイベント列
  let arm = null; // { at, until }
  const history = {}; // id -> [{ kind, at, bgEmpty, msg, blocked }]
  let nextId = 0;
  const live = () => Object.keys(history);
  const trace = [];

  for (let step = 0; step < STEPS && !firstFailure; step++) {
    now += 1 + rng.int(40 * MIN);
    const roll = rng.next();
    const ids = live();
    if (roll < 0.08) {
      const hours = 1 + rng.int(12);
      state.armed = { armedAt: now, expiresAt: now + hours * H, action: 'shutdown' };
      arm = { at: now, until: now + hours * H };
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
    const last = h[h.length - 1];
    let event;
    if (roll < 0.17) event = { type: 'SessionEnd', sessionId: id };
    else if (roll < 0.2) event = { type: 'StopFailure', sessionId: id };
    else if (roll < 0.45) event = { type: 'UserPromptSubmit', sessionId: id };
    else {
      // 直前に確認を求められていれば合図を返すことが多い。求められていなくても合図の文字列を
      // 言うことがある(勝手に言った合図を数えないことを確かめる)
      const asked = last && last.kind === 'Stop' && last.blocked;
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
    // あるセッションの「最後の入力以降」の Stop が [確認を求められた Stop, 背景なしで合図だけの Stop] で終わっているか
    const signaledAtEnd = (list) => {
      const n = list.length;
      return n >= 2 && list[n - 1].kind === 'Stop' && list[n - 2].kind === 'Stop' && list[n - 2].blocked && list[n - 1].bgEmpty && isSignal(list[n - 1].msg);
    };
    let oracleFire = false;
    if (event.type === 'Stop' && armActive && bgEmptyNow) {
      const selfAfter = [...h, { kind: 'Stop', at: now, bgEmpty: true, msg: event.lastAssistantMessage, blocked: false }];
      oracleFire = signaledAtEnd(selfAfter) && live().filter((o) => o !== id).every((o) => {
        const oh = history[o];
        const ol = oh[oh.length - 1];
        if (ol && ol.kind !== 'Stop') return false; // 作業中・上限待ち
        const worked = oh.some((e) => e.at >= arm.at);
        return !worked || signaledAtEnd(oh);
      });
    }

    // --- 実装: hook.js と同じ手順で decide を通す ---
    const armedBefore = state.armed;
    const r = decide(state, event, now);
    if (r.session === null) delete state.sessions[id];
    else if (r.session !== undefined) state.sessions[id] = r.session;
    const fired = r.fire && state.armed !== null; // consumeArm 相当(予約が残っているときだけ消費できる)
    if (fired) state.armed = null;
    trace.push(`${event.type} ${id}${event.type === 'Stop' ? ` bg=${bgEmptyNow ? 0 : 1} msg=${JSON.stringify(event.lastAssistantMessage)}` : ''} -> fire=${r.fire} block=${r.block !== null} [${r.reasons.join(',')}]`);

    // --- 正解側の履歴を進める ---
    if (event.type === 'SessionEnd') delete history[id];
    else if (event.type === 'Stop') h.push({ kind: 'Stop', at: now, bgEmpty: bgEmptyNow, msg: event.lastAssistantMessage, blocked: r.block !== null });
    else h.push({ kind: event.type, at: now });
    if (fired) arm = null;
    if (r.block) totalBlocks++;
    if (fired) totalFires++;

    // --- 規則 ---
    const where = `seed=${seed} step=${step}\n${trace.join('\n')}`;
    if (r.fire !== oracleFire) fail(`発動の判定が正解と食い違う(実装 ${r.fire} / 正解 ${oracleFire})\n${where}`);
    if (r.fire && event.type !== 'Stop') fail(`Stop 以外で発動した\n${where}`);
    if (r.fire && !armActive) fail(`予約が無いか期限切れなのに発動した\n${where}`);
    if (r.fire && !bgEmptyNow) fail(`背景の作業が残っているのに発動した\n${where}`);
    if (r.fire && Object.entries(state.sessions).some(([o, s]) => o !== id && s.status !== 'idle')) fail(`busy / paused のセッションがあるのに発動した\n${where}`);
    if (r.fire && armedBefore === null) fail(`予約の消費済みなのに発動した\n${where}`);
    if (fired && state.armed !== null) fail(`発動したのに予約が残っている\n${where}`);
    if (r.block && (!armActive || !bgEmptyNow)) fail(`予約が無効・背景の作業ありなのに確認を求めた\n${where}`);
    if (r.block && last && last.kind === 'Stop' && last.blocked) fail(`確認を 2 回続けて求めた(Stop の block の連鎖)\n${where}`);
  }
}

check(`乱数のイベント列 ${CASES} 本 × ${STEPS} 手で規則を破らない(SEED=${SEED})`, firstFailure === null, firstFailure);
// 発動も確認も一度も起きない生成器では、上の検査が素通りしているだけになる
check(`発動(${totalFires} 回)と確認(${totalBlocks} 回)が十分な回数起きている`, totalFires >= 50 && totalBlocks >= 200);
report();
