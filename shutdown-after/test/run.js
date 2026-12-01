'use strict';
// テストランナー。test/*.test.js を順に子プロセスで走らせ、終了コードを集計する。
// 使い方: node test/run.js [名前の一部]
// (account-guard/test/run.js と同じ流儀。起動時に test/.tmp/ を丸ごと消すが、フィルタ指定時は
// 並列に走らせている別スイートのサンドボックスを巻き添えにしないよう消さない)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP = path.join(__dirname, '.tmp');
const only = process.argv[2];

if (!only) {
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    // 止めずに続ける。各テストは自分のサブディレクトリを消して作り直すので影響はそこに閉じる
    console.error(`test/.tmp の削除に失敗した: ${e.message}`);
    process.exitCode = 1;
  }
}

const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js') && (!only || f.includes(only))).sort();
if (!files.length) {
  console.error(only ? `${only} に一致するテストがない。` : 'test/*.test.js が見つからない。');
  process.exitCode = 1;
}
const failed = [];
for (const f of files) {
  console.log(`\n=== ${f} ===`);
  // ファイル単位の timeout。最長の fault.test.js の実測(約 30 秒)に対して余裕を取る
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], {
    stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, timeout: 180000, killSignal: 'SIGKILL',
  });
  if (r.signal) console.log(`  (${f} は signal で強制終了: ${r.signal})`);
  if (r.error) console.log(`  (${f} は起動に失敗: ${r.error.message})`);
  if (r.status !== 0) failed.push(f);
}
console.log('');
if (failed.length) {
  console.log(`失敗: ${failed.join(', ')}`);
  process.exitCode = 1;
} else if (files.length) {
  console.log(`${files.length} ファイル すべて PASS`);
}
