'use strict';
// 発動の判定。ファイルも時計も触らない純粋な関数に集め、フック(hook.js)は「状態を読む → decide →
// 結果を書く」だけにする(docs/shutdown-after.md「テスト方針」)。総当たり・不変条件・変異の各テストは
// この関数を直接叩くので、判定をここ以外に書き足さないこと。
//
// 倒し方: 判定を誤ったときは必ず「発動しない」に倒す。発動は「禁止条件を 1 つも踏まなかった」ときだけで、
// 壊れた状態・欠けた入力・おかしな時刻はそれぞれ禁止条件として理由に残す(後から log で追えるように)。
//
// 変異テスト(test/mutate.js)は `if (...) return '...'` と `if (...) reasons.push(` の行の条件を
// 1 つずつ false に置き換える。禁止条件を足すときはこの形で書くと自動で変異の対象になる。

// Claude に返させる完了の合図。前後の空白を除いて完全一致したときだけ合図とみなす
// (部分一致にすると、質問の文中で合図を引用しただけの応答を完了と誤認しうる)。
const SIGNAL = 'SHUTDOWN-AFTER: DONE';
const CONFIRM_PROMPT =
  `shutdown-after の予約中です(作業がすべて終わると PC が自動でシャットダウンします)。` +
  `依頼された作業が完了しているなら、「${SIGNAL}」とだけ返してください。` +
  `ユーザーの入力や判断が必要なら、合図は返さずにそれを質問してください。`;
// 予約の有効期限の上限。CLI は 24 時間までしか受け付けないので、それを超える期限は
// 状態ファイルの破損か手書きとみなす(前回の予約の消し忘れで次のセッションが落ちるのを防ぐ期限を骨抜きにしない)。
const MAX_ARM_MS = 24 * 3600 * 1000;
const CONFIRMS = ['none', 'requested', 'answered'];

const isTime = (v) => Number.isFinite(v) && v > 0;
const validSessionId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

// 予約が now の時点で有効なら null、そうでなければ理由を返す
function armProblem(armed, now) {
  if (armed == null) return 'not-armed';
  // 文字列や数値の予約は欄を引くと undefined になるので、型を別に確かめなくてもここで弾かれる
  if (!isTime(armed.armedAt) || !isTime(armed.expiresAt)) return 'arm-invalid';
  // 時計が巻き戻った場合。予約時刻より前の「今」は信用できない
  if (armed.armedAt > now) return 'arm-in-future';
  if (now >= armed.expiresAt) return 'arm-expired';
  if (armed.expiresAt - armed.armedAt > MAX_ARM_MS) return 'arm-too-long';
  return null;
}

// 予約後に作業したか。busy / paused は作業中、idle なら最後の Stop が予約より後かで見る
// (Stop は作業したターンの終わりにしか来ないので、予約後の Stop = 予約後に作業した)
function workedSince(s, armedAt) {
  return s.status !== 'idle' || (isTime(s.lastStopAt) && s.lastStopAt >= armedAt);
}

// 自分の前回の記録のうち、次の記録に引き継ぐ欄だけを既知の形に揃える。壊れていたら初期状態として扱う
// (確認中には決して倒さない)。status と signaled はイベントごとに決め直すので引き継がない
function sanitize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    lastStopAt: isTime(r.lastStopAt) ? r.lastStopAt : null,
    confirm: CONFIRMS.includes(r.confirm) ? r.confirm : 'none',
  };
}

// 戻り値: { fire, reasons, session, block }
//   session: このイベントのセッションの新しい記録。null は削除、undefined は変更なし
//   block:   Stop で Claude に返す文(完了の確認)。null なら止めない
function decide(state, event, now) {
  const result = (reasons, session, block = null) => ({ fire: false, reasons, session, block });
  if (!isTime(now)) return result(['bad-clock'], undefined);
  if (!event || typeof event !== 'object' || !validSessionId(event.sessionId)) return result(['bad-event'], undefined);
  const sessions = state && state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
  const prev = sanitize(sessions[event.sessionId]);

  switch (event.type) {
    // 新しい入力で作業が始まった。前の確認の往復は無効にする(次の Stop で改めて確認する)
    case 'UserPromptSubmit':
      return result(['busy'], { ...prev, status: 'busy', updatedAt: now, confirm: 'none', signaled: false });
    // API エラー・使用量上限。上限からの自動再開を待つので発動を止める側に数える
    case 'StopFailure':
      return result(['paused'], { ...prev, status: 'paused', updatedAt: now, confirm: 'none', signaled: false });
    case 'SessionEnd':
      return result(['session-end'], null);
    case 'Stop':
      return onStop(state, sessions, event, prev, now);
    default:
      return result(['unknown-event'], undefined);
  }
}

function onStop(state, sessions, event, prev, now) {
  const s = { status: 'idle', updatedAt: now, lastStopAt: now, confirm: prev.confirm, signaled: false };
  // こちらから確認を求めた直後の応答だけを合図として数える。stop_hook_active は他の Stop フックの継続でも
  // true になるので使わない。確認の後にもう一度 Stop が来た(応答の後に作業が続いた)ときは、
  // confirm が answered のまま signaled が false になり、合図なしとして扱われる
  if (prev.confirm === 'requested') {
    s.confirm = 'answered';
    s.signaled = typeof event.lastAssistantMessage === 'string' && event.lastAssistantMessage.trim() === SIGNAL;
  }
  const armErr = armProblem(state && state.armed, now);
  if (armErr) return { fire: false, reasons: [armErr], session: s, block: null };

  // バックグラウンドの作業が残っていれば、完了通知で再開してからもう一度 Stop が来る。そこで改めて
  // 確認するため確認の往復を初期化する。入力に欄が無い(古い版など)ときも残っているとみなす
  const bgProblem = pendingWork(event.backgroundTasks, 'background-tasks') || pendingWork(event.sessionCrons, 'session-crons');
  if (bgProblem) return { fire: false, reasons: [bgProblem], session: { ...s, confirm: 'none' }, block: null };

  if (s.confirm === 'none') {
    return { fire: false, reasons: ['confirm-requested'], session: { ...s, confirm: 'requested' }, block: CONFIRM_PROMPT };
  }

  const reasons = [];
  if (!s.signaled) reasons.push(prev.confirm === 'answered' ? 'already-answered' : 'no-signal');
  for (const [id, raw] of Object.entries(sessions)) {
    if (id === event.sessionId) continue;
    const o = raw && typeof raw === 'object' ? raw : {};
    // 読めなかった記録(state.js が status: 'unreadable' を入れる)もここで止まる
    if (o.status !== 'idle') reasons.push(`other-${o.status || 'unreadable'}:${id}`);
    else if (workedSince(o, state.armed.armedAt) && !(o.confirm === 'answered' && o.signaled === true)) reasons.push(`other-unsignaled:${id}`);
  }
  if (reasons.length) return { fire: false, reasons, session: s, block: null };
  return { fire: true, reasons: ['all-conditions-met'], session: s, block: null };
}

function pendingWork(list, name) {
  if (!Array.isArray(list)) return `${name}-missing`;
  if (list.length > 0) return name;
  return null;
}

module.exports = { decide, armProblem, SIGNAL, CONFIRM_PROMPT, MAX_ARM_MS, validSessionId };
