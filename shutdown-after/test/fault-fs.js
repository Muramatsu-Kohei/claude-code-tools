'use strict';
// 障害注入。子プロセスに NODE_OPTIONS=--require <このファイル> で先読みさせ、fs のメソッドを差し替える
// (account-guard/test/fault-fs.js と同じ方式。ツール間でコードは共有しない方針なので別に書いてある)。
// require('fs') はモジュールキャッシュで共有されるので、本体の const fs = require('fs') にそのまま効き、
// 本番コードにテスト用の差し込み口は要らない。
//
// 指定: 環境変数 SA_FAULT = {"call": fs の関数名, "nth": n 回目, "match": 引数に含む文字列(省略可),
//   "kind": "throw" | "kill" | "truncate" | "delay", "code": throw 時の e.code(既定 EBUSY), "ms": delay の待ち時間,
//   "times": nth 回目から続けて注入する回数(既定 1)}。配列で複数を重ねられる
//   kill     … 本来の処理を実行した直後にプロセスを終わらせる(書き込み直後の電源断・強制終了)
//   truncate … writeFileSync の中身を半分だけ書いてから終わらせる(書き込み途中の中断)
//   delay    … 本来の処理を実行した後に ms だけ止まる。複数のフックの読み書きを確実に重ねるためのもので、
//              node の起動のばらつきに任せると判定の区間が短すぎて競合が起きず、ロックの有無を検出できない
// SA_FAULT が無ければ何もしない。
const fs = require('fs');

// 状態ファイルの判定とロックに関わる呼び出し。log.jsonl だけが使う appendFileSync は対象外
// (記録の失敗は判定に影響させない設計で、state.js の appendLog が握りつぶす)。fault.test.js が
// 本体の fs 呼び出しとこの一覧を突き合わせ、増えた呼び出しの注入漏れを検出する
const WRAPPED_CALLS = ['readFileSync', 'writeFileSync', 'renameSync', 'linkSync', 'unlinkSync', 'mkdirSync', 'readdirSync', 'statSync'];
const EXEMPT_CALLS = ['appendFileSync'];
const HIT_MARK = 'SA_FAULT_HIT';

// 指定は配列でもよい(複数の故障を重ねる。例: rename を 3 回続けて失敗させ、その後の直接書きを途中で切る)。
// 同じ関数への指定は後のものが外側に包む。外側が注入した呼び出し(throw など)は内側に届かず、内側の回数を
// 進めない。同じ関数に重ねるときは、内側の nth を「外側が通した呼び出しの何回目か」で書くこと
function install(spec) {
  let count = 0;
  const orig = fs[spec.call];
  const times = spec.times || 1;
  fs[spec.call] = function (...args) {
    if (spec.match !== undefined && !args.some((a) => typeof a === 'string' && a.includes(spec.match))) return orig.apply(fs, args);
    // nth 回目から times 回続けて注入する(再試行を持つ処理を、再試行ごと失敗させるため)
    const n = ++count;
    if (n < spec.nth || n >= spec.nth + times) return orig.apply(fs, args);
    // 注入が当たった印。テストはこれが無ければ n 回目の呼び出しが無かったとみなし、それより大きい n を打ち切る
    // (呼び出しの並びは注入の前までは決定的なので、当たらなかった n より先も当たらない)。kill で直後に
    // 終わっても失われないよう、Windows のパイプで非同期になる process.stderr ではなく writeSync で書く
    fs.writeSync(2, `${HIT_MARK}\n`);
    if (spec.kind === 'throw') {
      const e = new Error(`SA_FAULT: ${spec.call} に ${spec.code || 'EBUSY'} を注入`);
      e.code = spec.code || 'EBUSY';
      throw e;
    }
    if (spec.kind === 'truncate' && spec.call === 'writeFileSync') {
      orig.call(fs, args[0], String(args[1]).slice(0, Math.floor(String(args[1]).length / 2)));
      process.exit(137);
    }
    const result = orig.apply(fs, args);
    if (spec.kind === 'delay') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, spec.ms);
    if (spec.kind === 'kill' || spec.kind === 'truncate') process.exit(137);
    return result;
  };
}

if (process.env.SA_FAULT) {
  const parsed = JSON.parse(process.env.SA_FAULT);
  for (const spec of Array.isArray(parsed) ? parsed : [parsed]) install(spec);
}

module.exports = { WRAPPED_CALLS, EXEMPT_CALLS, HIT_MARK };
