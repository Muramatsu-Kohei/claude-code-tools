'use strict';
// 各テストファイルの集計。shutdown-after/test/harness.js と同じ形(ツール間でコードは共有しない方針なので複製)。
// 終了は process.exit でなく exitCode で行う。Windows で出力先がパイプだと書き込みが非同期になり、
// exit を即座に呼ぶと最後の集計行や直前の FAIL 明細が切れて届かないため。
function makeHarness() {
  const state = { pass: 0, fail: 0 };

  function check(label, cond, extra) {
    if (cond) state.pass++; else state.fail++;
    const tail = extra && !cond ? `\n      ${String(extra).replace(/\n/g, '\n      ')}` : '';
    console.log(`  ${cond ? 'PASS' : 'FAIL'} ${label}${tail}`);
  }

  // 成功時に 0 を代入しないのは、既に別の理由で立っている非 0 を消さないため
  function report() {
    console.log(`\n  ${state.pass} PASS / ${state.fail} FAIL`);
    if (state.fail) process.exitCode = 1;
  }

  return { state, check, report };
}

module.exports = { makeHarness };
