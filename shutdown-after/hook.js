'use strict';
// UserPromptSubmit / PreToolUse / Stop / StopFailure / SessionEnd の共通フック。どのイベントかは入力の
// hook_event_name で見る。「状態を読む → decide → 結果を書く」だけの薄い層で、判定は decide.js に置く。
// PreToolUse はツール呼び出しのたびに作業中を記録し直すためのもので、UserPromptSubmit の取りこぼしや
// 他の Stop フックによる継続で idle に見えたままになるのを防ぐ(外すと H2・H3・H6 の対策が消える)。
//
// 倒し方: 例外はすべて握りつぶして何も出力せずに終わる(= 発動しない、Claude も止めない)。
// フックの失敗で Claude の作業を止めないことと、壊れた状態で発動しないことの両方を満たすため。
// 出力するのは完了の確認(Stop の decision: "block")だけで、それ以外は会話に何も足さない。
const fs = require('fs');
const { decide } = require('./decide');
const state = require('./state');
const power = require('./power');

function readInput() {
  if (process.stdin.isTTY) return null;
  try {
    const v = JSON.parse(fs.readFileSync(0, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function main(dir) {
  const input = readInput();
  if (!input) return;
  // 発動しうるのは Stop だけなので、ロックは Stop の判定にだけ使う。作業中の記録(UserPromptSubmit・
  // PreToolUse など)はロックを待たずに書く。待って書き損ねる方が危ないのと、ツール呼び出しごとに待たせないため
  const lock = input.hook_event_name === 'Stop' ? state.acquireLock(dir) : null;
  try {
    decideAndWrite(dir, input, lock !== null);
  } finally {
    state.releaseLock(lock);
  }
}

function decideAndWrite(dir, input, locked) {
  const now = Date.now();
  // 全体を読むのは発動しうる Stop だけ。それ以外は自分の記録だけを読み、他のセッションの記録が読めない
  // ことで作業中の記録を書き損ねないようにする(state.loadOwn)
  const st = input.hook_event_name === 'Stop' ? state.load(dir) : state.loadOwn(dir, input.session_id);
  const event = {
    type: input.hook_event_name,
    sessionId: input.session_id,
    backgroundTasks: input.background_tasks,
    sessionCrons: input.session_crons,
    lastAssistantMessage: input.last_assistant_message,
    // claude -p の実行。entrypoint は対話起動で "cli"、-p で "sdk-cli" になる(claude-worklog の isDisabled と
    // 同じ判別。-p でもフックが発火することはそちらで実測済み)。将来の対話系の値を弾かないよう sdk/print 系に限る。
    // 対話セッションの中(フック・Bash ツール)から起動した -p も、親の "cli" を引き継がず "sdk-cli" になる(2026-12-01 実測)
    headless: /^(sdk|print)/.test(process.env.CLAUDE_CODE_ENTRYPOINT || ''),
  };
  const r = decide(st, event, now);
  // ロックが取れなければ、他のフックと同時に読んだ状態かもしれないので発動だけを諦める
  if (r.fire && !locked) Object.assign(r, { fire: false, reasons: ['lock-unavailable'] });
  // 自分のセッションの記録を先に書く。ここで失敗したら投げて発動に進まない
  if (r.session !== undefined) state.writeSession(dir, event.sessionId, r.session);
  const fired = r.fire && state.consumeArm(dir, st.armed.armedAt);
  // 実行の失敗(未知の action など)を判定の記録に載せるため、記録より先に実行する。予約は消費済みなので、
  // 記録に「発動」とだけ出ると、何も起きずに予約が消えた理由を status から追えない
  let executeError;
  if (fired) {
    try {
      power.execute(st.armed, (entry) => state.appendLog(dir, entry));
    } catch (e) {
      executeError = String(e && e.message);
    }
  }
  // 「実機で確かめること」の材料。応答の本文は記録しない(会話の中身をログに残さない)。
  // 背景の作業は欄の有無と件数だけを残す(欄が来るかどうか自体を確かめたい)
  const count = (v) => (Array.isArray(v) ? v.length : typeof v);
  // PreToolUse は記録が変わったときだけ残す(ツール呼び出しごとに 1 行増えるのを避ける)
  if (event.type !== 'PreToolUse' || r.session !== undefined) state.appendLog(dir, {
    event: event.type,
    session: event.sessionId,
    fire: r.fire,
    fired,
    ...(executeError !== undefined && { executeError }),
    reasons: r.reasons,
    ...(event.type === 'Stop' && {
      backgroundTasks: count(event.backgroundTasks),
      sessionCrons: count(event.sessionCrons),
      stopHookActive: input.stop_hook_active,
      blocked: r.block !== null,
    }),
  });
  if (r.block) process.stdout.write(JSON.stringify({ decision: 'block', reason: r.block }));
}

let dir = null;
try {
  dir = state.baseDir();
  main(dir);
} catch (e) {
  if (dir) state.appendLog(dir, { type: 'error', message: String(e && e.message) });
}
