'use strict';
// 障害注入。子プロセスに NODE_OPTIONS=--require <このファイル> で先読みさせ、fs のメソッドを差し替える
// (account-guard/test/fault-fs.js と同じ方式。ツール間でコードは共有しない方針なので別に書いてある)。
// require('fs') はモジュールキャッシュで共有されるので、本体の const fs = require('fs') にそのまま効き、
// 本番コードにテスト用の差し込み口は要らない。
//
// 指定: 環境変数 SA_FAULT = {"call": fs の関数名, "nth": n 回目, "match": 引数に含む文字列(省略可),
//   "kind": "throw" | "kill" | "truncate", "code": throw 時の e.code(既定 EBUSY)}
//   kill     … 本来の処理を実行した直後にプロセスを終わらせる(書き込み直後の電源断・強制終了)
//   truncate … writeFileSync の中身を半分だけ書いてから終わらせる(書き込み途中の中断)
// SA_FAULT が無ければ何もしない。
const fs = require('fs');

// 状態ファイルの判定に関わる呼び出し。log.jsonl だけが使う appendFileSync / statSync は対象外
// (記録の失敗は判定に影響させない設計で、state.js の appendLog が握りつぶす)。fault.test.js が
// 本体の fs 呼び出しとこの一覧を突き合わせ、増えた呼び出しの注入漏れを検出する
const WRAPPED_CALLS = ['readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'mkdirSync', 'readdirSync'];
const EXEMPT_CALLS = ['appendFileSync', 'statSync'];

if (process.env.SA_FAULT) {
  const spec = JSON.parse(process.env.SA_FAULT);
  let count = 0;
  const orig = fs[spec.call];
  fs[spec.call] = function (...args) {
    if (spec.match !== undefined && !args.some((a) => typeof a === 'string' && a.includes(spec.match))) return orig.apply(fs, args);
    if (++count !== spec.nth) return orig.apply(fs, args);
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
    if (spec.kind === 'kill' || spec.kind === 'truncate') process.exit(137);
    return result;
  };
}

module.exports = { WRAPPED_CALLS, EXEMPT_CALLS };
