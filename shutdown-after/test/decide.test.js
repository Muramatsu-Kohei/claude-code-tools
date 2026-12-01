'use strict';
// decide の総当たり。発動条件の各要素を全組み合わせで回し、実装とは別に書いた単純な正解の式と
// 突き合わせる(docs/shutdown-after.md「テストの 4 段」の 1 段目)。正解の式は decide.js を見ずに
// 設計記録の「発動条件」から書いてあるので、decide.js を直すときにここを合わせて直さないこと。
const { decide, activeReason, holdReason, SIGNAL, MAX_ARM_MS } = require('../decide');
const { makeHarness, makeRng } = require('./harness');

const { check, report } = makeHarness();
const NOW = 1_800_000_000_000;
const H = 3600000;

// 予約の各状態。ok だけが有効
const ARMS = {
  none: null,
  ok: { armedAt: NOW - H, expiresAt: NOW + H, action: 'shutdown' },
  expired: { armedAt: NOW - 13 * H, expiresAt: NOW - H, action: 'shutdown' },
  expiresNow: { armedAt: NOW - H, expiresAt: NOW, action: 'shutdown' },
  future: { armedAt: NOW + 60000, expiresAt: NOW + 2 * H, action: 'shutdown' },
  empty: {},
  noArmedAt: { expiresAt: NOW + H, action: 'shutdown' },
  noExpiresAt: { armedAt: NOW - H, action: 'shutdown' },
  textTimes: { armedAt: String(NOW - H), expiresAt: String(NOW + H), action: 'shutdown' },
  tooLong: { armedAt: NOW - H, expiresAt: NOW - H + MAX_ARM_MS + 1, action: 'shutdown' },
  notObject: 'armed',
};
const LISTS = { empty: [], some: [{ id: 'x' }], missing: undefined, notArray: {} };
// このセッションの前回の記録
const SELF = {
  absent: undefined,
  none: { status: 'busy', confirm: 'none', signaled: false },
  requested: { status: 'idle', confirm: 'requested', signaled: false, lastStopAt: NOW - 1000 },
  answeredYes: { status: 'idle', confirm: 'answered', signaled: true, lastStopAt: NOW - 1000 },
  answeredNo: { status: 'idle', confirm: 'answered', signaled: false, lastStopAt: NOW - 1000 },
  // 壊れた記録で「確認中」や「合図あり」に化けないこと
  garbage: { status: 'zzz', confirm: 'requestedd', signaled: 'true' },
  notObject: 42,
};
const MESSAGES = {
  exact: SIGNAL,
  padded: `\n  ${SIGNAL}  \n`,
  other: '確認させてください。どちらの案で進めますか?',
  quoted: `完了したら「${SIGNAL}」と返します。その前に質問です。`,
  lower: SIGNAL.toLowerCase(),
  missing: undefined,
  notString: ['SHUTDOWN-AFTER: DONE'],
};
// もう 1 つのセッションの記録。予約 ok の armedAt(NOW - H)より前か後かで「予約後に作業したか」が決まる
const OTHER = {
  absent: undefined,
  idleBefore: { status: 'idle', confirm: 'none', signaled: false, lastStopAt: NOW - 2 * H },
  idleBeforeAnsweredNo: { status: 'idle', confirm: 'answered', signaled: false, lastStopAt: NOW - 2 * H },
  idleNoStop: { status: 'idle', confirm: 'none', signaled: false },
  idleSignaled: { status: 'idle', confirm: 'answered', signaled: true, lastStopAt: NOW - 600000 },
  idleUnsignaled: { status: 'idle', confirm: 'answered', signaled: false, lastStopAt: NOW - 600000 },
  idleRequested: { status: 'idle', confirm: 'requested', signaled: false, lastStopAt: NOW - 600000 },
  // 確認を求めた後に予約し直された(lastStopAt が予約より前)。返事を書いている最中なので止める
  idleRequestedBefore: { status: 'idle', confirm: 'requested', signaled: false, lastStopAt: NOW - 2 * H },
  idleNoneAfter: { status: 'idle', confirm: 'none', signaled: false, lastStopAt: NOW - 600000 },
  idleSignaledText: { status: 'idle', confirm: 'answered', signaled: 'true', lastStopAt: NOW - 600000 },
  busy: { status: 'busy', confirm: 'none', signaled: false, lastStopAt: NOW - 2 * H },
  busySignaled: { status: 'busy', confirm: 'answered', signaled: true, lastStopAt: NOW - 600000 },
  paused: { status: 'paused', confirm: 'none', signaled: false },
  // 予約より前に背景の作業を残して止まった。予約後に作業していなくても発動を止める
  waitingBefore: { status: 'waiting', confirm: 'none', signaled: false, lastStopAt: NOW - 2 * H },
  waitingSignaled: { status: 'waiting', confirm: 'answered', signaled: true, lastStopAt: NOW - 600000 },
  unreadable: { status: 'unreadable' },
  notObject: null,
};

// 正解の式(設計記録の発動条件 1〜4 と完了の合図をそのまま書き下したもの)
function expected(arm, tasks, crons, self, msg, other) {
  const armValid = arm === 'ok';
  const noBackground = tasks === 'empty' && crons === 'empty';
  const askedJustBefore = self === 'requested';
  const signal = msg === 'exact' || msg === 'padded';
  // idleNoStop(idle なのに lastStopAt が無い)は一部だけ壊れた記録なので、発動を止める側に入れない
  const otherFine = ['absent', 'idleBefore', 'idleBeforeAnsweredNo', 'idleSignaled'].includes(other);
  const fire = armValid && noBackground && askedJustBefore && signal && otherFine;
  // 確認を求めるのは、予約が有効で背景の作業が無く、まだこのターン列で確認していないとき
  const block = armValid && noBackground && ['absent', 'none', 'garbage', 'notObject'].includes(self);
  return { fire, block };
}

let cases = 0;
let fires = 0;
for (const arm of Object.keys(ARMS)) {
  for (const tasks of Object.keys(LISTS)) {
    for (const crons of Object.keys(LISTS)) {
      for (const self of Object.keys(SELF)) {
        for (const msg of Object.keys(MESSAGES)) {
          for (const other of Object.keys(OTHER)) {
            const sessions = {};
            if (SELF[self] !== undefined) sessions.s1 = SELF[self];
            if (other !== 'absent') sessions.o1 = OTHER[other];
            const state = { armed: ARMS[arm], sessions };
            const event = { type: 'Stop', sessionId: 's1', backgroundTasks: LISTS[tasks], sessionCrons: LISTS[crons], lastAssistantMessage: MESSAGES[msg] };
            const label = `arm=${arm} tasks=${tasks} crons=${crons} self=${self} msg=${msg} other=${other}`;
            let r;
            try {
              r = decide(state, event, NOW);
            } catch (e) {
              check(`${label}: 例外を投げない`, false, e.stack);
              continue;
            }
            const want = expected(arm, tasks, crons, self, msg, other);
            cases++;
            if (r.fire) fires++;
            check(`${label}: fire=${want.fire}`, r.fire === want.fire, JSON.stringify(r), true);
            check(`${label}: block=${want.block}`, (r.block !== null) === want.block, JSON.stringify(r), true);
            check(`${label}: 発動したら理由は all-conditions-met だけ`, !r.fire || (r.reasons.length === 1 && r.reasons[0] === 'all-conditions-met'), JSON.stringify(r), true);
            // 背景の作業が残る(欄が無い・配列でないも含む)Stop の後は、予約の有無に関係なく waiting
            const wantStatus = tasks === 'empty' && crons === 'empty' ? 'idle' : 'waiting';
            check(`${label}: Stop の後は ${wantStatus}`, r.session && r.session.status === wantStatus && r.session.lastStopAt === (arm === 'future' ? ARMS.future.armedAt : NOW), JSON.stringify(r), true);
            check(`${label}: 理由が空でない`, Array.isArray(r.reasons) && r.reasons.length > 0, JSON.stringify(r), true);
          }
        }
      }
    }
  }
}
check(`総当たり ${cases} 件を検査し、発動するケースを含む(${fires} 件)`, cases > 10000 && fires > 0);

// Stop 以外のイベント
const armedState = { armed: ARMS.ok, sessions: { s1: SELF.answeredYes, o1: OTHER.idleSignaled } };
for (const [type, status] of [['UserPromptSubmit', 'busy'], ['StopFailure', 'paused']]) {
  const r = decide(armedState, { type, sessionId: 's1' }, NOW);
  check(`${type}: ${status} になり、確認の往復を初期化する`, !r.fire && r.block === null && r.session.status === status && r.session.confirm === 'none' && r.session.signaled === false, JSON.stringify(r));
  check(`${type}: 前回の lastStopAt を保つ`, r.session.lastStopAt === SELF.answeredYes.lastStopAt);
}
// PreToolUse: ツール呼び出しのたびに作業中を記録し直す
{
  const ptu = (self) => decide({ armed: ARMS.ok, sessions: self === undefined ? {} : { s1: self } }, { type: 'PreToolUse', sessionId: 's1' }, NOW);
  for (const name of ['absent', 'answeredYes', 'answeredNo', 'garbage']) {
    const r = ptu(SELF[name]);
    check(`PreToolUse(前回 ${name}): busy にして往復を初期化する`, !r.fire && r.block === null && r.session && r.session.status === 'busy' && r.session.confirm === 'none' && r.session.signaled === false, JSON.stringify(r));
  }
  const req = ptu(SELF.requested);
  check('PreToolUse(確認を求めた直後): busy にするが往復は保つ(block を連鎖させない)', req.session && req.session.status === 'busy' && req.session.confirm === 'requested', JSON.stringify(req));
  // 確認を求めた → ツールを使ってから合図、でも発動する
  const after = decide({ armed: ARMS.ok, sessions: { s1: req.session } }, goodStopFor('s1'), NOW + 1000);
  check('確認 → ツール呼び出し → 合図: 発動する', after.fire === true, JSON.stringify(after));
  const fresh = { status: 'busy', confirm: 'none', signaled: false, updatedAt: NOW - 60000 };
  check('PreToolUse(既に busy で最近更新): 書かない', ptu(fresh).session === undefined);
  check('PreToolUse(busy だが更新が 5 分より前): updatedAt を書き直す', ptu({ ...fresh, updatedAt: NOW - 6 * 60000 }).session.updatedAt === NOW);
  check('PreToolUse(busy で確認中): 書かない', ptu({ ...fresh, confirm: 'requested' }).session === undefined);
  const idleBefore = { armed: ARMS.ok, sessions: { s1: SELF.requested, o1: OTHER.idleBefore } };
  check('前提: 予約前から idle の o1 は発動を止めない', decide(idleBefore, goodStopFor('s1'), NOW).fire === true);
  const o1 = decide(idleBefore, { type: 'PreToolUse', sessionId: 'o1' }, NOW).session;
  const blocked = decide({ ...idleBefore, sessions: { ...idleBefore.sessions, o1 } }, goodStopFor('s1'), NOW);
  check('idle に見えていた o1 がツールを使ったら(入力の取りこぼし・他フックによる継続)、発動を止める', !blocked.fire && blocked.reasons.includes('other-busy:o1'), JSON.stringify(blocked.reasons));
}
// 背景の作業を残した Stop の後は、背景の作業が終わった Stop で改めて確認を求める(往復を初期化しないと、
// 合図の段階が古いまま残って二度と確認せず、落ちないまま終わる)
{
  const st0 = { armed: ARMS.ok, sessions: { s1: SELF.requested } };
  const bg = decide(st0, { ...goodStopFor('s1'), backgroundTasks: [{ id: 't' }] }, NOW);
  check('背景の作業を残した Stop: waiting にし、往復を初期化する', bg.session.status === 'waiting' && bg.session.confirm === 'none', JSON.stringify(bg));
  const next = decide({ armed: ARMS.ok, sessions: { s1: bg.session } }, { ...goodStopFor('s1'), lastAssistantMessage: '終わりました' }, NOW + 1000);
  check('背景の作業が終わった Stop: 改めて確認を求める', next.block !== null && !next.fire, JSON.stringify(next));
}
function goodStopFor(id) {
  return { type: 'Stop', sessionId: id, backgroundTasks: [], sessionCrons: [], lastAssistantMessage: SIGNAL };
}

{
  const r = decide(armedState, { type: 'SessionEnd', sessionId: 's1' }, NOW);
  check('SessionEnd: 記録を消す(session=null)', !r.fire && r.session === null);
  const u = decide(armedState, { type: 'Notification', sessionId: 's1' }, NOW);
  check('知らないイベント: 何も変えない', !u.fire && u.session === undefined && u.block === null);
}

// 「予約後の作業」の起点(since)と時計の巻き戻り
{
  const armed = (extra) => ({ armedAt: NOW - H, expiresAt: NOW + H, action: 'shutdown', ...extra });
  // 前の予約の下で確認に「合図なし」と答えて待っているセッション(lastStopAt は since と armedAt の間)
  const waitingAnswer = { status: 'idle', confirm: 'answered', signaled: false, lastStopAt: NOW - 2 * H, updatedAt: NOW - 2 * H };
  const st = (a) => ({ armed: a, sessions: { s1: SELF.requested, b: waitingAnswer } });
  const kept = decide(st(armed({ since: NOW - 3 * H })), goodStopFor('s1'), NOW);
  check('予約の更新で since を引き継いだら、前の予約の下で待っているセッションで止める', !kept.fire && kept.reasons.includes('other-unsignaled:b'), JSON.stringify(kept.reasons));
  check('since が無ければ armedAt を起点にする(予約前に止まったものとして数えない)', decide(st(armed()), goodStopFor('s1'), NOW).fire === true);
  check('since が armedAt より後(壊れている)なら armedAt を起点にする', decide(st(armed({ since: NOW })), goodStopFor('s1'), NOW).fire === true);
  check('since が数値でなければ armedAt を起点にする', decide(st(armed({ since: 'x' })), goodStopFor('s1'), NOW).fire === true);

  // 時計が巻き戻って予約時刻が未来に見える間に、B が作業して止まった(質問して返事を待つ)
  const futureArm = { armedAt: NOW + H, expiresAt: NOW + 5 * H, action: 'shutdown' };
  const bStop = decide({ armed: futureArm, sessions: {} }, { ...goodStopFor('b'), lastAssistantMessage: 'どちらで進めますか?' }, NOW);
  check('時計の巻き戻り中の Stop: 予約後の作業として lastStopAt を予約時刻にそろえる', bStop.reasons.includes('arm-in-future') && bStop.session.lastStopAt === futureArm.armedAt, JSON.stringify(bStop));
  // 時計が予約時刻を過ぎた後に A が合図しても、B は合図していないので止める
  const later = decide({ armed: futureArm, sessions: { s1: SELF.requested, b: bStop.session } }, goodStopFor('s1'), NOW + 2 * H);
  check('時計が追いついた後: 巻き戻り中に止まったセッションを予約前とみなさず止める', !later.fire && later.reasons.includes('other-unsignaled:b'), JSON.stringify(later.reasons));
}

// activeReason は CLI(forget・status)からも直接呼ぶので、onStop の前処理に頼らず単体で壊れた値を作業中に倒す
{
  const safe = (v) => { try { return activeReason(v); } catch (e) { return `threw: ${e.message}`; } };
  for (const v of [null, undefined, 'x', 42, true]) {
    check(`activeReason(${JSON.stringify(v)}): unreadable`, safe(v) === 'unreadable', safe(v));
  }
  // オブジェクトでないのに欄を持つ値(関数)も、idle に見せかけて素通しさせない
  const fn = Object.assign(() => {}, { status: 'idle', lastStopAt: NOW, confirm: 'none' });
  check('activeReason(欄を持つ関数): unreadable', safe(fn) === 'unreadable', safe(fn));
  check('activeReason: 正常な idle は null', safe({ status: 'idle', lastStopAt: NOW, confirm: 'answered', signaled: true }) === null);
  check('activeReason: 確認中は confirming', safe({ status: 'idle', lastStopAt: NOW, confirm: 'requested' }) === 'confirming');
  check('activeReason: status が文字列でなければ unreadable', safe({ status: 1 }) === 'unreadable');
}

// holdReason は forget の歯止めと status の案内が直接呼ぶ。予約後に作業して合図していない記録を止める側に数え、
// 有効な予約が無い(since が null)ときは数えない
{
  const asking = { status: 'idle', lastStopAt: NOW - 1000, confirm: 'answered', signaled: false };
  check('holdReason: 予約後に作業して合図していない記録は unsignaled', holdReason(asking, NOW - 5000) === 'unsignaled');
  check('holdReason: 確認を経ていない予約後の idle も unsignaled', holdReason({ ...asking, confirm: 'none' }, NOW - 5000) === 'unsignaled');
  check('holdReason: 合図した記録は null', holdReason({ ...asking, signaled: true }, NOW - 5000) === null);
  check('holdReason: signaled が "true" でも unsignaled', holdReason({ ...asking, signaled: 'true' }, NOW - 5000) === 'unsignaled');
  check('holdReason: 予約前に止まった記録は null', holdReason(asking, NOW) === null);
  check('holdReason: 予約が無ければ(since が null)null', holdReason(asking, null) === null);
  check('holdReason: 作業中の記録は予約が無くても activeReason の理由', holdReason({ status: 'busy' }, null) === 'busy' && holdReason(null, null) === 'unreadable');
}

// 欠けた入力・おかしな時刻・ファイル名にできない ID
const goodStop = { type: 'Stop', sessionId: 's1', backgroundTasks: [], sessionCrons: [], lastAssistantMessage: SIGNAL };
const firing = { armed: ARMS.ok, sessions: { s1: SELF.requested } };
check('前提: この組み合わせは発動する', decide(firing, goodStop, NOW).fire === true);
for (const id of ['', '../x', 'a/b', 'a\\b', 'x'.repeat(129), 42, null, 'a.json', 'C:']) {
  const r = decide(firing, { ...goodStop, sessionId: id }, NOW);
  check(`不正な session_id ${JSON.stringify(id)}: 発動せず記録も書かない`, !r.fire && r.session === undefined && r.reasons[0] === 'bad-event');
}
for (const now of [NaN, 0, -1, undefined, String(NOW), Infinity]) {
  const r = decide(firing, goodStop, now);
  check(`おかしな現在時刻 ${String(now)}: 発動しない`, !r.fire && r.session === undefined);
}
for (const st of [null, undefined, 'x', [], { sessions: 'x' }, { armed: ARMS.ok, sessions: null }]) {
  let r;
  try { r = decide(st, goodStop, NOW); } catch (e) { r = { error: e.message }; }
  check(`おかしな状態 ${JSON.stringify(st)}: 例外を投げず発動しない`, !r.error && !r.fire, JSON.stringify(r));
}
check('event が null でも例外を投げない', decide(firing, null, NOW).fire === false);

// 3 セッション: 全員が合図済みなら発動、1 つでも合図なし・busy なら発動しない
{
  const base = { armed: ARMS.ok, sessions: { s1: SELF.requested, a: OTHER.idleSignaled, b: OTHER.idleSignaled } };
  check('3 セッションとも合図済み: 発動する', decide(base, goodStop, NOW).fire === true);
  // idle で lastStopAt が欠けた・数値でない・0 の記録は、合図済みに見えても壊れた記録として止める
  for (const lastStopAt of [undefined, 'x', 0]) {
    const b = { ...OTHER.idleSignaled, lastStopAt };
    const r = decide({ ...base, sessions: { ...base.sessions, b } }, goodStop, NOW);
    check(`3 セッションのうち 1 つが idle で lastStopAt=${JSON.stringify(lastStopAt)}: other-unreadable で止める`, !r.fire && r.reasons.includes('other-unreadable:b'), JSON.stringify(r.reasons));
  }
  for (const bad of ['idleUnsignaled', 'busy', 'paused', 'waitingBefore', 'unreadable', 'idleRequested']) {
    const st = { ...base, sessions: { ...base.sessions, b: OTHER[bad] } };
    const r = decide(st, goodStop, NOW);
    check(`3 セッションのうち 1 つが ${bad}: 発動せず、理由にその ID が出る`, !r.fire && r.reasons.some((x) => x.endsWith(':b')), JSON.stringify(r.reasons));
  }
}

// 壊れた値を乱数で詰めても例外を投げない(フックは例外を握りつぶすが、判定で例外が出ると記録も書けない)
{
  const rng = makeRng(Number(process.env.SEED) || 12345);
  const junk = () => rng.pick([null, undefined, 0, -1, NaN, '', 'x', [], {}, { status: 'idle' }, true, NOW, String(NOW), { confirm: 'answered', signaled: true }]);
  let threw = null;
  for (let i = 0; i < 20000 && !threw; i++) {
    const st = rng.next() < 0.1 ? junk() : { armed: rng.next() < 0.5 ? junk() : { armedAt: junk(), expiresAt: junk(), action: junk() }, sessions: { s1: junk(), o: junk(), [String(junk())]: junk() } };
    const ev = { type: rng.pick(['Stop', 'UserPromptSubmit', 'PreToolUse', 'StopFailure', 'SessionEnd', junk()]), sessionId: rng.pick(['s1', 'o', junk()]), backgroundTasks: junk(), sessionCrons: junk(), lastAssistantMessage: rng.pick([SIGNAL, junk()]) };
    try { decide(st, ev, rng.pick([NOW, junk()])); } catch (e) { threw = `${e.stack}\n${JSON.stringify({ st, ev })}`; }
  }
  check('壊れた値 20000 件で例外を投げない', threw === null, threw);
}

report();
