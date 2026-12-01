'use strict';
// 電源操作が power.js の外に現れないことの構造検査(docs/shutdown-after.md「作り方の前提」)。
// 判定やフックのコードから電源操作に直接届く経路を作らせない。PR 1 は試験モードだけなので、
// power.js 自身にも電源操作のコマンドとプロセス起動が無いことを確かめる(PR 2 でここを書き換える)。
const fs = require('fs');
const path = require('path');
const { makeHarness } = require('./harness');
const { ROOT } = require('./sandbox');

const { check, report } = makeHarness();

// 電源操作に使われうるもの。ツール名 shutdown-after とは衝突しないよう、shutdown は後ろに空白と
// オプションが続く形だけを拾う
const POWER_PATTERNS = [
  /\bshutdown(\.exe)?\s+[/-]/i,
  /\bpowercfg\b/i,
  /SetSuspendState/i,
  /Stop-Computer|Restart-Computer/i,
  /\brundll32\b/i,
  /InitiateSystemShutdown|ExitWindowsEx/i,
  /\bpsshutdown\b/i,
  /Win32Shutdown/i,
  /\bwmic\b/i,
];
// プロセスを起動できるもの。電源操作は外部コマンドで行うので、起動の手段ごと power.js に閉じ込める
// この検査は文字列一致なので、見える形の混入(うっかり書いた・コピーした)だけを止める。
// require('child_' + 'process') のような意図的な迂回は防げない(防御線ではなく事故防止)
const SPAWN_PATTERNS = [/child_process/, /\bprocess\.binding\b/, /\bprocess\.dlopen\b/, /\bworker_threads\b/];

// test/ を除く全ファイルをサブディレクトリまで検査する。拡張子で絞ると、.mjs・.vbs・lib/ の下など
// 想定外の形式や場所に置いたコードが素通りする。除くのは文章(.md)とライセンスだけで、未知の拡張子も検査に入る
function listFiles(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (r !== 'test') out.push(...listFiles(path.join(dir, e.name), r));
    } else if (!/\.md$/i.test(e.name) && e.name !== 'LICENSE') {
      out.push(r);
    }
  }
  return out;
}
const codeFiles = listFiles(ROOT);
check(`検査対象のファイルがある(${codeFiles.join(', ')})`, ['decide.js', 'hook.js', 'power.js', 'shutdown-after', 'shutdown-after.cmd'].every((f) => codeFiles.includes(f)));

for (const f of codeFiles) {
  const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
  const hits = [...POWER_PATTERNS, ...SPAWN_PATTERNS].filter((re) => re.test(text)).map(String);
  check(`${f}: 電源操作のコマンド・プロセス起動が無い`, hits.length === 0, hits.join(', '));
}

// 検査そのものが効いていること(パターンが何にも当たらないように壊れていないか)
for (const sample of ['shutdown /s /t 0', 'shutdown.exe -s', 'powercfg /a', "require('child_process')", 'Stop-Computer']) {
  check(`検査の感度: ${sample} を検出する`, [...POWER_PATTERNS, ...SPAWN_PATTERNS].some((re) => re.test(sample)));
}
check('ツール名 shutdown-after は検出しない', ![...POWER_PATTERNS, ...SPAWN_PATTERNS].some((re) => re.test('node shutdown-after/cli.js; shutdown-after status')));

report();
