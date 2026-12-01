'use strict';
// 障害の注入(docs/shutdown-after.md「テストの 4 段」の 3 段目)。フックの状態ファイルの読み書きの
// 1 回 1 回に失敗(例外・書き込み直後の強制終了・書き込み途中の中断)を差し込み、どこで失敗しても
//   - 発動すべきでない状態では発動しない
//   - 発動すべき状態でも発動は最大 1 回(失敗の後にもう一度同じイベントが来ても)
//   - フックは終了 0 で、Claude に渡る出力は空か正しい確認の JSON だけ
//   - 状態ファイルは半端な中身にならない(読めるか、無いか)。故障 1 つの範囲での規則で、再試行を使い切った
//     後の直接書きは途中で切れうる(読めない記録 = 発動を止める側)。それは末尾の二重故障のテストで見る
// を確かめる。
const fs = require('fs');
const path = require('path');
const { SIGNAL } = require('../decide');
const { makeHarness } = require('./harness');
const { makeSandbox, ev, ROOT } = require('./sandbox');
const { WRAPPED_CALLS, EXEMPT_CALLS, HIT_MARK } = require('./fault-fs');

const { check, report } = makeHarness();
const sb = makeSandbox('fault');
// NODE_OPTIONS の二重引用符の中では \ がエスケープとして食われるので / に揃える(空白を含むパスのために引用符は残す)
const NODE_OPTIONS = `--require "${path.join(__dirname, 'fault-fs.js').replace(/\\/g, '/')}"`;
// 注入が当たらなくなった n で打ち切るので、上限は網羅の保証のための天井。ここまで当たり続けたら失敗にする
const MAX_NTH = 20;
const capped = [];

// 各シナリオ: setup で状態を作り、event をフックに流す。fire は故障が無いときに発動するか
function setupArmed() {
  const now = Date.now();
  sb.writeRaw('armed.json', JSON.stringify({ armedAt: now - 60000, expiresAt: now + 3600000, action: 'shutdown' }));
  return now;
}
const SCENARIOS = {
  shouldFire: {
    fire: true,
    setup() {
      const now = setupArmed();
      sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: now - 1000, updatedAt: now - 1000 }));
      sb.writeRaw('sessions/B.json', JSON.stringify({ status: 'idle', confirm: 'answered', signaled: true, lastStopAt: now - 1000, updatedAt: now - 1000 }));
    },
    event: ev.stop('A', SIGNAL),
  },
  otherBusy: {
    fire: false,
    setup() {
      const now = setupArmed();
      sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: now - 1000, updatedAt: now - 1000 }));
      sb.writeRaw('sessions/B.json', JSON.stringify({ status: 'busy', confirm: 'none', signaled: false, updatedAt: now - 1000 }));
    },
    event: ev.stop('A', SIGNAL),
  },
  firstStop: {
    fire: false,
    setup() {
      const now = setupArmed();
      sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'busy', confirm: 'none', signaled: false, updatedAt: now - 1000 }));
    },
    event: ev.stop('A', '終わりました'),
  },
};

function hookWithFault(event, fault) {
  return sb.hook(event, { NODE_OPTIONS, SA_FAULT: fault ? JSON.stringify(fault) : '' });
}

// 状態ファイルが読めるか無いか(半端な中身が無いか)。一時ファイルの残骸は対象外(読み手は .json だけを見る)
function filesIntact() {
  const files = [path.join(sb.dir, 'armed.json')];
  const sdir = path.join(sb.dir, 'sessions');
  if (fs.existsSync(sdir)) for (const f of fs.readdirSync(sdir)) if (f.endsWith('.json')) files.push(path.join(sdir, f));
  return files.every((f) => { if (!fs.existsSync(f)) return true; try { JSON.parse(fs.readFileSync(f, 'utf8')); return true; } catch { return false; } });
}

const okOutput = (stdout) => {
  if (stdout === '') return true;
  try { const o = JSON.parse(stdout); return o.decision === 'block' && o.reason.includes(SIGNAL); } catch { return false; }
};

// 故障なしの基準
for (const [name, sc] of Object.entries(SCENARIOS)) {
  sb.reset();
  sc.setup();
  const r = hookWithFault(sc.event, null);
  check(`${name}: 故障なしで fire=${sc.fire}`, r.status === 0 && sb.fires() === (sc.fire ? 1 : 0), JSON.stringify(r));
}

const kinds = [
  { kind: 'throw', code: 'EBUSY' },
  { kind: 'throw', code: 'ENOENT' },
  { kind: 'kill' },
];
let injected = 0;
const failures = [];
for (const [name, sc] of Object.entries(SCENARIOS)) {
  for (const call of WRAPPED_CALLS) {
    for (let nth = 1, hit = true; nth <= MAX_NTH && hit; nth++) {
      const variants = call === 'writeFileSync' ? [...kinds, { kind: 'truncate' }] : kinds;
      for (const k of variants) {
        sb.reset();
        sc.setup();
        // match で状態ファイルの操作だけを数える。絞らないと Node がスクリプト自体を読み込む
        // readFileSync に当たり、判定に入る前に落ちるケースばかりになる
        const fault = { call, nth, match: '.shutdown-after', ...k };
        const label = `${name} ${JSON.stringify(fault)}`;
        const r = hookWithFault(sc.event, fault);
        // n 回目の呼び出しが無かった(注入が当たらなかった)なら、残りの種類も大きい n も同じなので打ち切る
        if (!r.stderr.includes(HIT_MARK)) { hit = false; break; }
        if (nth === MAX_NTH) capped.push(label);
        injected++;
        const fires = sb.fires();
        if (!(r.status === 0 || (r.status === 137 && k.kind !== 'throw'))) failures.push(`${label}: 終了コード ${r.status} ${r.stderr}`);
        if (!okOutput(r.stdout)) failures.push(`${label}: 出力が不正 ${r.stdout}`);
        if (fires > (sc.fire ? 1 : 0)) failures.push(`${label}: 発動 ${fires} 回`);
        if (!filesIntact()) failures.push(`${label}: 状態ファイルが半端な中身になった`);
        // 故障の後にもう一度同じイベントが来ても、合計の発動は最大 1 回
        if (sc.fire) {
          hookWithFault(sc.event, null);
          if (sb.fires() > 1) failures.push(`${label}: 再送で合計 ${sb.fires()} 回発動`);
        }
      }
    }
  }
}
if (capped.length) failures.push(`MAX_NTH まで注入が当たり続けた(呼び出しを網羅できていない): ${capped.join(', ')}`);
check(`${injected} 通りの故障で規則を破らない`, failures.length === 0, failures.slice(0, 10).join('\n'));

// 作業中の記録を書くイベント(UserPromptSubmit・PreToolUse)の故障。上の SCENARIOS は Stop にしか故障を入れないので、
// 「A が合図済みで止まった後に新しい作業を始めたが、その記録を書き損ねた」まま B が合図する経路を別に見る。
// 書き損ねると A の前回の「合図あり」が残り、A の作業中に B の合図で発動する(レビューで実行して確認された穴)。
// 故障は例外だけを入れる。フックの強制終了(タイムアウト)で書き損ねるのは H2 で、次のツール呼び出しの
// PreToolUse で拾う設計(docs/shutdown-after.md「見落としの分析」)
{
  const busyEvents = {
    UserPromptSubmit: ev.prompt('A'),
    PreToolUse: { hook_event_name: 'PreToolUse', session_id: 'A', tool_name: 'Bash', tool_input: { command: 'x' } },
  };
  const setup = () => {
    const now = setupArmed();
    sb.writeRaw('sessions/A.json', JSON.stringify({ status: 'idle', confirm: 'answered', signaled: true, lastStopAt: now - 1000, updatedAt: now - 1000 }));
    sb.writeRaw('sessions/B.json', JSON.stringify({ status: 'idle', confirm: 'requested', signaled: false, lastStopAt: now - 1000, updatedAt: now - 1000 }));
  };
  // 前提: 故障が無ければ、A の作業開始で B の合図は発動しない(A が作業を始めなければ発動する)
  sb.reset();
  setup();
  hookWithFault(ev.stop('B', SIGNAL), null);
  check('前提: A が合図済みのままなら B の合図で発動する', sb.fires() === 1);
  const busyFailures = [];
  let busyInjected = 0;
  for (const [name, event] of Object.entries(busyEvents)) {
    for (const call of WRAPPED_CALLS) {
      for (let nth = 1, hit = true; nth <= MAX_NTH && hit; nth++) {
        for (const code of ['EBUSY', 'EPERM', 'ENOENT']) {
          sb.reset();
          setup();
          const fault = { call, nth, match: '.shutdown-after', kind: 'throw', code };
          const r = hookWithFault(event, fault);
          if (!r.stderr.includes(HIT_MARK)) { hit = false; break; }
          hookWithFault(ev.stop('B', SIGNAL), null);
          busyInjected++;
          const label = `${name} ${JSON.stringify(fault)}`;
          if (nth === MAX_NTH) busyFailures.push(`${label}: MAX_NTH まで注入が当たり続けた(呼び出しを網羅できていない)`);
          if (r.status !== 0 || r.stdout !== '') busyFailures.push(`${label}: 終了コード ${r.status} 出力 ${r.stdout} ${r.stderr}`);
          if (sb.fires() !== 0) busyFailures.push(`${label}: A の作業中に B の合図で発動した`);
        }
      }
    }
  }
  check(`作業中の記録を書くイベントへの ${busyInjected} 通りの故障の後も、他のセッションの合図で発動しない`, busyFailures.length === 0, busyFailures.slice(0, 10).join('\n'));

  // 再試行を使い切った後の直接書き(state.writeSession の最後の手段)。故障 1 つは再試行が吸収するので、
  // rename を再試行の回数だけ続けて失敗させて直接書きに進ませる。直接書きが成功すれば busy が書かれ、
  // 途中で切れれば読めない記録になる。どちらでも B の合図で発動しないこと
  const renameFails = { call: 'renameSync', nth: 1, times: 3, match: 'A.json', kind: 'throw', code: 'EPERM' };
  sb.reset();
  setup();
  const direct = hookWithFault(busyEvents.UserPromptSubmit, renameFails);
  const afterDirect = sb.readJson('sessions/A.json');
  hookWithFault(ev.stop('B', SIGNAL), null);
  check('rename が続けて失敗したら本体に直接書いて busy にし、B の合図で発動しない', direct.status === 0 && afterDirect && afterDirect.status === 'busy' && sb.fires() === 0, JSON.stringify({ direct, afterDirect, fires: sb.fires() }));
  // writeFileSync は一時ファイルへの 3 回の後、4 回目が直接書き
  sb.reset();
  setup();
  hookWithFault(busyEvents.UserPromptSubmit, [renameFails, { call: 'writeFileSync', nth: 4, match: 'A.json', kind: 'truncate' }]);
  let half;
  try { half = fs.readFileSync(path.join(sb.dir, 'sessions', 'A.json'), 'utf8'); } catch { half = undefined; }
  hookWithFault(ev.stop('B', SIGNAL), null);
  check('直接書きが途中で切れたら読めない記録になり、B の合図で発動しない', half !== undefined && sb.readJson('sessions/A.json') === undefined && sb.fires() === 0 && sb.log().some((e) => e.reasons && e.reasons.includes('other-unreadable:A')), JSON.stringify({ half, fires: sb.fires() }));
}

// 故障を差し込んだ結果、発動しなくなるケースがあること(注入が実際に効いている確認)。
// 予約の読み取りを壊せば shouldFire でも発動しない
{
  sb.reset();
  SCENARIOS.shouldFire.setup();
  const r = hookWithFault(SCENARIOS.shouldFire.event, { call: 'readFileSync', nth: 1, match: 'armed.json', kind: 'throw', code: 'EBUSY' });
  check('注入が効いている: armed.json の読み取り失敗で発動しない', sb.fires() === 0 && sb.log().some((e) => e.reasons && e.reasons.includes('arm-invalid')));
  // 印が出なくなると上のループはすべて最初の n で打ち切られ、検査 0 件のまま PASS する。それを防ぐ
  check('注入が当たったときに印が出る(打ち切りの判定が空回りしていない)', r.stderr.includes(HIT_MARK) && injected > 100, `injected=${injected}`);
}

// 本体の fs 呼び出しが注入の対象か対象外の一覧に入っているか(呼び出しを足したときの注入漏れを防ぐ)
{
  const used = new Set();
  for (const f of ['hook.js', 'state.js']) {
    for (const m of fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(/\bfs\.(\w+)/g)) used.add(m[1]);
  }
  const unknown = [...used].filter((c) => !WRAPPED_CALLS.includes(c) && !EXEMPT_CALLS.includes(c));
  check(`hook.js / state.js の fs 呼び出しはすべて注入の対象か対象外の一覧にある(${[...used].join(', ')})`, unknown.length === 0, unknown.join(', '));
}

report();
