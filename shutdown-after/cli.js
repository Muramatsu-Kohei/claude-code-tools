'use strict';
// 予約・取り消し・状態表示のコマンド。予約はユーザーしか通れない経路(端末と `!` コマンド)に限る
// (プロンプトの文字列で予約を検知すると、別セッションのメッセージや定時タスクでも予約されうるため)。
//
// 使い方:
//   shutdown-after [--hours N]   全セッションの作業が終わったらシャットダウンする予約(既定 12 時間で失効)
//   shutdown-after cancel        予約を取り消す
//   shutdown-after status        予約・セッション・直近の判定を表示する
//   shutdown-after forget <id>   異常終了して busy のまま残ったセッションの記録を消す
const state = require('./state');
const { armProblem, MAX_ARM_MS, validSessionId } = require('./decide');

const DEFAULT_HOURS = 12;
const MAX_HOURS = MAX_ARM_MS / 3600000;

const fmt = (t) => new Date(t).toLocaleString('ja-JP');
const ago = (t, now) => (Number.isFinite(t) ? `${Math.round((now - t) / 60000)} 分前` : '不明');

function arm(dir, args, now) {
  let hours = DEFAULT_HOURS;
  if (args.length) {
    hours = args[0] === '--hours' && args.length === 2 ? Number(args[1]) : NaN;
    if (!(hours > 0 && hours <= MAX_HOURS)) return fail(`--hours は 0 より大きく ${MAX_HOURS} 以下で指定する`);
  }
  const existed = state.load(dir).armed !== null;
  state.writeArm(dir, { armedAt: now, expiresAt: now + hours * 3600000, action: 'shutdown' });
  console.log(existed ? '予約を更新した。' : '予約した。');
  console.log('(試験モード: 条件がそろっても log.jsonl に記録するだけで、電源は操作しない)');
  status(dir, now);
}

function cancel(dir) {
  const had = state.load(dir).armed !== null;
  state.removeFile(state.paths(dir).armed);
  console.log(had ? '予約を取り消した。' : '予約はなかった。');
}

function status(dir, now) {
  const { armed, sessions } = state.load(dir);
  const problem = armProblem(armed, now);
  if (!problem) console.log(`予約: あり(${fmt(armed.armedAt)} に予約、${fmt(armed.expiresAt)} に失効)`);
  else if (problem === 'not-armed') console.log('予約: なし');
  else console.log(`予約: 無効(${problem})。shutdown-after cancel で消せる`);

  const ids = Object.keys(sessions);
  console.log(`セッション: ${ids.length} 件`);
  for (const id of ids) {
    const s = sessions[id];
    const signal = s.confirm === 'answered' ? (s.signaled ? '合図あり' : '合図なし') : s.confirm === 'requested' ? '確認中' : '';
    console.log(`  ${id}  ${s.status}  ${ago(s.updatedAt, now)}  ${signal}`);
  }
  if (ids.some((id) => sessions[id].status !== 'idle')) {
    console.log('  busy / paused / unreadable が残っている間は発動しない。異常終了したセッションなら shutdown-after forget <id> で消す');
  }
  const last = state.readLogTail(dir, 50).filter((e) => e.event === 'Stop').pop();
  if (last) console.log(`直近の Stop の判定(${fmt(Date.parse(last.at))}): ${last.fired ? '発動(試験モードなので記録のみ)' : '発動しない'} — ${last.reasons.join(', ')}`);
  console.log(`状態ファイル: ${dir}`);
}

function forget(dir, id) {
  // id はファイル名になるので、パスを含む値で sessions/ の外を消さないよう形を確かめる
  if (!validSessionId(id)) return fail('forget にはセッション ID を 1 つ指定する(status で表示される)');
  state.writeSession(dir, id, null);
  console.log(`セッション ${id} の記録を消した。`);
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function main(argv) {
  const dir = state.baseDir();
  const now = Date.now();
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--hours') return arm(dir, argv, now);
  if (cmd === 'cancel' && !rest.length) return cancel(dir);
  if (cmd === 'status' && !rest.length) return status(dir, now);
  if (cmd === 'forget' && rest.length === 1) return forget(dir, rest[0]);
  fail('使い方: shutdown-after [--hours N] | cancel | status | forget <session_id>');
}

try {
  main(process.argv.slice(2));
} catch (e) {
  fail(`shutdown-after: ${e.message}`);
}
