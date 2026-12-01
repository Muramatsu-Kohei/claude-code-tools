'use strict';
// 予約・取り消し・状態表示のコマンド。予約はユーザーしか通れない経路(端末と `!` コマンド)に限る
// (プロンプトの文字列で予約を検知すると、別セッションのメッセージや定時タスクでも予約されうるため)。
//
// 使い方:
//   shutdown-after [--hours N]   全セッションの作業が終わったらシャットダウンする予約(既定 12 時間で失効)
//   shutdown-after cancel        予約を取り消す
//   shutdown-after status        予約・セッション・直近の判定を表示する
//   shutdown-after forget <id>   異常終了して busy のまま残ったセッションの記録を消す
const fs = require('fs');
const state = require('./state');
const { armProblem, armSince, holdReason, MAX_ARM_MS } = require('./decide');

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
  const existed = withArmLock(dir, () => {
    const prev = state.loadArm(dir);
    // 有効な予約の更新(期限の延長)では「予約後の作業」を数える起点を引き継ぐ(decide.js の armSince)。
    // 期限切れ・無効な予約の後は新しい予約として起点を今にする
    const since = prev !== null && !armProblem(prev, now) ? armSince(prev) : now;
    state.writeArm(dir, { armedAt: now, expiresAt: now + hours * 3600000, action: 'shutdown', since });
    return prev !== null;
  });
  console.log(existed ? '予約を更新した。' : '予約した。');
  console.log('(試験モード: 条件がそろっても log.jsonl に記録するだけで、電源は操作しない)');
  // 一覧の表示に失敗しても(sessions/ が読めないなど)予約は有効なので、そのことと最後の確認の文は必ず出す。
  // 投げたまま終わると、利用者は予約に失敗したと思って消し忘れる
  try {
    status(dir, now);
  } catch (e) {
    console.log(`予約は有効だが、セッションの一覧を表示できなかった(${e.message})。shutdown-after status で確かめるか、不要なら shutdown-after cancel で取り消すこと。`);
    process.exitCode = 1;
  }
  // フックが効いていないセッション(未登録の設定ディレクトリ・登録前に起動したもの)は外から検出できないので、
  // 予約した本人の目視を最後の確認にする
  console.log('作業中のセッションがすべて busy / waiting で載っているか確かめること。載っていないセッションは見えず、作業中でも落ちうる。');
}

function cancel(dir) {
  // 予約ファイルだけを見る。load は sessions/ の列挙の失敗で投げ、予約を消す前に終わってしまう
  // (取り消しは発動しない側の操作なので、周りの状態が読めなくても必ず実行する)
  const { had, locked } = withArmLock(dir, (locked) => {
    const armedFile = state.paths(dir).armed;
    const v = fs.existsSync(armedFile);
    state.removeFile(armedFile);
    return { had: v, locked };
  });
  console.log(had ? '予約を取り消した。' : '予約はなかった。');
  // ロックが取れなかったときは、判定中の Stop フックが予約を消費しかけているかもしれない(その場合 load は
  // 予約なしと読み、フックはこの後に発動するか予約を戻しうる)。黙って「取り消した / なかった」で終えない
  if (!locked) console.log('注意: 判定中のフックがあり、取り消しが間に合わなかった可能性がある。数秒後に shutdown-after status で予約と直近の判定を確かめること。');
}

// 予約の書き換えを、Stop フックの「判定 → 予約の消費」と 1 本ずつにする。並ぶと、フックが判定に使った予約と
// 消費しようとした予約が食い違い、消費しかけた予約を戻す間に取り消しが挟まって、取り消したはずの予約が
// 戻ってくる。ロックが取れなくても(残骸・待ち切れない)書き換えは行う。取り消しは発動しない側の操作なので
// 諦めるより実行する方が安全で、予約し直しの食い違いは state.restoreArm が新しい予約を上書きしないことで守る
function withArmLock(dir, fn) {
  const lock = state.acquireLock(dir);
  try {
    return fn(lock !== null);
  } finally {
    state.releaseLock(lock);
  }
}

function status(dir, now) {
  const { armed, sessions } = state.load(dir);
  const problem = armProblem(armed, now);
  // 発動の判定と同じ起点。有効な予約が無ければ「予約後に合図していない」は数えない(holdReason)
  const since = problem ? null : armSince(armed);
  // 消し忘れた予約は、PC の前にいても次に全セッションが終わった時点で発動するので、そのことを毎回出す
  if (!problem) console.log(`予約: あり(${fmt(armed.armedAt)} に予約、${fmt(armed.expiresAt)} に失効)。失効までに全セッションが終わると、PC の前にいても発動する`);
  else if (problem === 'not-armed') console.log('予約: なし');
  else console.log(`予約: 無効(${problem})。shutdown-after cancel で消せる`);

  const ids = Object.keys(sessions);
  console.log(`セッション: ${ids.length} 件`);
  for (const id of ids) {
    const s = sessions[id];
    // 合図の有無は発動の判定と同じく signaled === true だけを数える("true" などの壊れた値を「合図あり」と見せない)
    // 確認を経ずに予約後の作業を終えた記録(背景の作業を残した後の idle など)も、発動を止めるので「合図なし」と出す
    const signal = s.confirm === 'answered' ? (s.signaled === true ? '合図あり' : '合図なし') : s.confirm === 'requested' ? '確認中' : holdReason(s, since) === 'unsignaled' ? '合図なし' : '';
    console.log(`  ${id}  ${s.status}  ${ago(s.updatedAt, now)}  ${signal}`);
  }
  // 案内の条件も発動の判定と同じ基準にする(確認中のまま止まった・返事を待っているセッションは idle と表示されるが発動を止める)
  if (ids.some((id) => holdReason(sessions[id], since))) {
    console.log('  busy / paused / waiting / 確認中 / unreadable / 予約後に合図なし のセッションが残っている間は発動しない。返事を待っているセッションには答えて作業を終えさせる。異常終了した・中断したまま離れたセッションなら shutdown-after forget <id> --force で消す');
  }
  const last = state.readLogTail(dir, 50).filter((e) => e.event === 'Stop').pop();
  // log.jsonl は手で直されたり一部が壊れたりしうるので、欄の形を確かめてから使う(ここで投げると、予約の直後の
  // 表示が途中で止まり、作業中のセッションが載っているかを確かめる文が出ない)
  if (last) {
    const verdict = last.executeError ? `発動したが実行に失敗(${last.executeError})` : last.fired === true ? '発動(試験モードなので記録のみ)' : '発動しない';
    const reasons = Array.isArray(last.reasons) ? last.reasons.join(', ') : '不明';
    console.log(`直近の Stop の判定(${fmt(Date.parse(last.at))}): ${verdict} — ${reasons}`);
  }
  console.log(`状態ファイル: ${dir}`);
}

// forget に渡せる ID。sessions/ の外を消さないよう、パスとして働く文字を含まないファイル名に限る。
// フックが書く ID(validSessionId)より広くするのは、手で置かれた・形の違う名前の記録も status の案内どおりに消せるようにするため
const safeFileId = (id) => typeof id === 'string' && /^[^\\/:*?"<>|\x00-\x1f]{1,200}$/.test(id) && id !== '.' && id !== '..';

function forget(dir, id, force, now) {
  if (!safeFileId(id)) return fail('forget にはセッション ID を 1 つ指定する(status で表示される)');
  const { armed, sessions } = state.load(dir);
  const s = sessions[id];
  if (!s) return fail(`セッション ${id} の記録はない。`);
  // 発動を止めている記録(発動の判定と同じ基準 holdReason)は、経過時間に関係なく --force を求める。
  // 経過時間で異常終了を推し量る方式は、権限の承認待ち・1 回が長いツール呼び出し・背景の作業待ち・確認への返事の途中で
  // 次々に外れた(どれも updatedAt が更新されないまま作業が続く)。判断は status の経過時間を見た利用者に任せる。
  // 予約後に作業して合図していない記録(質問して返事を待っているなど)も、消すとそのまま発動しうるので同じく止める
  const hold = holdReason(s, armProblem(armed, now) ? null : armSince(armed));
  if (!force && hold) {
    const why = hold === 'unsignaled' ? '予約の後に作業して、まだ合図していない(質問して返事を待っているなど)' : `${hold}で、まだ作業中かもしれない(権限の承認待ちや長いツール呼び出しでも更新は止まる)`;
    return fail(`セッション ${id} は ${why}(最後の更新: ${ago(s.updatedAt, now)})。異常終了した・中断したまま離れたと確かめたら --force を付けて消す。`);
  }
  state.writeSession(dir, id, null);
  console.log(`セッション ${id} の記録を消した。`);
  if (!armProblem(armed, now)) console.log(`予約が残っている(${fmt(armed.expiresAt)} に失効)。残りのセッションがすべて終わると発動する。`);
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
  if (cmd === 'forget' && rest.length >= 1 && rest.length <= 2 && (rest.length === 1 || rest[1] === '--force')) return forget(dir, rest[0], rest[1] === '--force', now);
  fail('使い方: shutdown-after [--hours N] | cancel | status | forget <session_id> [--force]');
}

try {
  main(process.argv.slice(2));
} catch (e) {
  fail(`shutdown-after: ${e.message}`);
}
