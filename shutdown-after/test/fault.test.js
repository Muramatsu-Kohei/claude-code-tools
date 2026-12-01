'use strict';
// 障害の注入(docs/shutdown-after.md「テストの 4 段」の 3 段目)。フックの状態ファイルの読み書きの
// 1 回 1 回に失敗(例外・書き込み直後の強制終了・書き込み途中の中断)を差し込み、どこで失敗しても
//   - 発動すべきでない状態では発動しない
//   - 発動すべき状態でも発動は最大 1 回(失敗の後にもう一度同じイベントが来ても)
//   - フックは終了 0 で、Claude に渡る出力は空か正しい確認の JSON だけ
//   - 状態ファイルは半端な中身にならない(読めるか、無いか)
// を確かめる。
const fs = require('fs');
const path = require('path');
const { SIGNAL } = require('../decide');
const { makeHarness } = require('./harness');
const { makeSandbox, ev, ROOT } = require('./sandbox');
const { WRAPPED_CALLS, EXEMPT_CALLS } = require('./fault-fs');

const { check, report } = makeHarness();
const sb = makeSandbox('fault');
// NODE_OPTIONS の二重引用符の中では \ がエスケープとして食われるので / に揃える(空白を含むパスのために引用符は残す)
const NODE_OPTIONS = `--require "${path.join(__dirname, 'fault-fs.js').replace(/\\/g, '/')}"`;
const MAX_NTH = 6;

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
    for (let nth = 1; nth <= MAX_NTH; nth++) {
      const variants = call === 'writeFileSync' ? [...kinds, { kind: 'truncate' }] : kinds;
      for (const k of variants) {
        sb.reset();
        sc.setup();
        // match で状態ファイルの操作だけを数える。絞らないと Node がスクリプト自体を読み込む
        // readFileSync に当たり、判定に入る前に落ちるケースばかりになる
        const fault = { call, nth, match: '.shutdown-after', ...k };
        const label = `${name} ${JSON.stringify(fault)}`;
        const r = hookWithFault(sc.event, fault);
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
check(`${injected} 通りの故障で規則を破らない`, failures.length === 0, failures.slice(0, 10).join('\n'));

// 故障を差し込んだ結果、発動しなくなるケースがあること(注入が実際に効いている確認)。
// 予約の読み取りを壊せば shouldFire でも発動しない
{
  sb.reset();
  SCENARIOS.shouldFire.setup();
  hookWithFault(SCENARIOS.shouldFire.event, { call: 'readFileSync', nth: 1, match: 'armed.json', kind: 'throw', code: 'EBUSY' });
  check('注入が効いている: armed.json の読み取り失敗で発動しない', sb.fires() === 0 && sb.log().some((e) => e.reasons && e.reasons.includes('arm-invalid')));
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
