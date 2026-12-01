'use strict';
// 電源を操作する実行役。電源操作に到達しうるコードはこのファイルだけに置く
// (test/structure.test.js が他のファイルへの混入を検査する)。
//
// PR 1 は試験モードだけで、本物の実行役はまだ無い。発動の判定が通ったら log.jsonl に
// would-fire を書くだけにして、判定の理由が想定どおりかを普段の作業で数日見る
// (docs/shutdown-after.md「実機で確かめること」)。本物の実行役を足すときは、テスト中に呼ばれたら
// 即座に例外を投げる仕掛けを一緒に入れること(同「作り方の前提」)。

const ACTIONS = ['shutdown'];

function execute(armed, log) {
  // 知らない種類は実行しない。予約ファイルが壊れていた・手で書き換えられた場合に、
  // 別の電源操作へ黙って読み替えないため
  if (!ACTIONS.includes(armed.action)) throw new Error(`未知の電源操作: ${armed.action}`);
  log({ type: 'would-fire', action: armed.action, mode: 'test' });
}

module.exports = { execute, ACTIONS };
