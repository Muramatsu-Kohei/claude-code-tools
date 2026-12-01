'use strict';
// 各テストファイルの集計。account-guard/test/harness.js と同じ形(ツール間でコードは共有しない方針なので複製)。
// 終了は process.exit でなく exitCode で行う。Windows で出力先がパイプだと書き込みが非同期になり、
// exit を即座に呼ぶと最後の集計行や直前の FAIL 明細が切れて届かないため。
function makeHarness() {
  const state = { pass: 0, fail: 0 };
  // quiet: 総当たりのように件数が多い検査は PASS を 1 行ずつ出さず、FAIL だけを出す
  function check(label, cond, extra, quiet = false) {
    if (cond) state.pass++; else state.fail++;
    if (cond && quiet) return;
    const tail = extra && !cond ? `\n      ${String(extra).replace(/\n/g, '\n      ')}` : '';
    console.log(`  ${cond ? 'PASS' : 'FAIL'} ${label}${tail}`);
  }
  function report() {
    console.log(`\n  ${state.pass} PASS / ${state.fail} FAIL`);
    if (state.fail) process.exitCode = 1;
  }
  return { state, check, report };
}

// 種を固定した乱数(xorshift32)。失敗した乱数列を SEED で再現できるようにする
function makeRng(seed) {
  let x = seed >>> 0 || 1;
  const next = () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (a) => a[Math.floor(next() * a.length)] };
}

module.exports = { makeHarness, makeRng };
