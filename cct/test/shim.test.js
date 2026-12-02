'use strict';
// 生成した入口(cct と cct.cmd)を実際に通す検査。cct.js を直接叩くテストだけでは、入口の層での
// 引数の化け・終了コードの欠落・存在確認の抜けを見逃すため。
// リポジトリのパスに空白を含める(サンドボックス名の空白)。入口の中のパスの引用が効いていることも見る。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeHarness } = require('./harness');
const { makeSandbox, parseEcho } = require('./sandbox');

const { check, report } = makeHarness();

// Git Bash の sh を探す(CI の windows-latest にも入っている)。CCT_TEST_SH で上書きできる
function findSh() {
  const cands = [process.env.CCT_TEST_SH, 'C:/Program Files/Git/usr/bin/sh.exe', 'C:/Program Files/Git/bin/sh.exe', 'C:/Program Files (x86)/Git/usr/bin/sh.exe'];
  const hit = cands.find((p) => p && fs.existsSync(p));
  if (hit) return hit;
  const w = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['sh'], { encoding: 'utf8' });
  return w.status === 0 ? w.stdout.split(/\r?\n/)[0] : undefined;
}

// cmd /c "<cct.cmd> <引数...>" を組み立てる。Node の自動クォートを避けて verbatim で渡し、
// 各引数は C ランタイムの規則(" は \" に、末尾の \ は倍にする)で囲む
const winQuote = (s) => `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
function runCmd(file, args, env) {
  const line = `"${[winQuote(file), ...args.map(winQuote)].join(' ')}"`;
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', line], { env, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 30000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', all: `${r.stdout || ''}${r.stderr || ''}` };
}
// sh には引数でなく標準入力のスクリプトで渡す。sh.exe(msys)は起動時にコマンドラインを自前で
// 解釈し直すので、引数で渡すと ' などがテスト側の経路で変わってしまう。Git Bash に打つのと同じ
// 「単一引用符で囲んだ引数」の形にして、入口の層だけを見る
const shQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
function runSh(sh, file, args, env) {
  const script = `${shQuote(file.replace(/\\/g, '/'))} ${args.map(shQuote).join(' ')}\n`;
  const r = spawnSync(sh, ['-s'], { input: script, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', all: `${r.stdout || ''}${r.stderr || ''}` };
}

const sh = findSh();
check('前提: Git Bash の sh が見つかる(無ければ CCT_TEST_SH で指定する)', !!sh, '見つからない');

const sb = makeSandbox('shim test space').standard();
// 入口が起動する node は PATH で決まる。テストを動かしている node を先頭に置く
const env = { ...sb.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}` };
env.Path = env.PATH;
let r = sb.run(['install']);
check('前提: install できる(空白を含むパスのリポジトリ)', r.status === 0 && /\s/.test(sb.repo), r.all);

const args = ['日本語 テスト', 'a b  c', 'say "hi"', "it's", '--flag=値', '-x', 'C:\\Users\\x y\\'];
const shimCct = sb.shim('cct');
const shimCmd = sb.shim('cct.cmd');

if (sh) {
  r = runSh(sh, shimCct, ['worklog', ...args, ''], env);
  const got = parseEcho(r.stdout);
  check('cct(sh 経由)で日本語・空白・引用符・空引数がそのまま届く', r.status === 0 && JSON.stringify(got?.args) === JSON.stringify([...args, '']) && got?.tag === 'claude-worklog', `${r.all}\n${JSON.stringify(got)}`);
  for (const code of [3, 42]) {
    r = runSh(sh, shimCct, ['worklog', '--exit', String(code)], env);
    check(`cct(sh 経由)で子の終了コード ${code} が返る`, r.status === code, `${r.status}\n${r.all}`);
  }
}

if (process.platform === 'win32') {
  r = runCmd(shimCmd, ['worklog', ...args], env);
  const got = parseEcho(r.stdout);
  check('cct.cmd(cmd 経由)で日本語・空白・引用符がそのまま届く', r.status === 0 && JSON.stringify(got?.args) === JSON.stringify(args) && got?.tag === 'claude-worklog', `${r.all}\n${JSON.stringify(got)}`);
  for (const code of [3, 42]) {
    r = runCmd(shimCmd, ['worklog', '--exit', String(code)], env);
    check(`cct.cmd(cmd 経由)で子の終了コード ${code} が返る`, r.status === code, `${r.status}\n${r.all}`);
  }
  r = runCmd(shimCmd, ['worklog'], env);
  check('cct.cmd を通しても印の行が出力に混ざらない(@echo off)', !/cct-generated-shim/.test(r.all), r.all);
} else {
  console.log('  (cct.cmd のテストは Windows のみ)');
}

// 実行中の cct.cmd 自身を uninstall / install が消す・書き換える場合。cmd はバッチを実行中に
// バイトオフセットで読み直すので、node の行で終わらせないと「バッチ ファイルが見つかりません」や
// 書き換え後の残骸の実行が起きる
if (process.platform === 'win32') {
  const clean = (x) => x.status === 0 && !/batch|バッチ|not recognized|認識されていません/i.test(x.stderr) && x.stderr.trim() === '';
  const sbU = makeSandbox('shim self uninstall').standard();
  const envU = { ...sbU.env, PATH: env.PATH, Path: env.PATH };
  sbU.run(['install']);
  r = runCmd(sbU.shim('cct.cmd'), ['uninstall'], envU);
  check('cct.cmd 経由で uninstall しても(自身が消えても)終了コード 0 で batch のエラーが出ない', clean(r) && !fs.existsSync(sbU.shim('cct.cmd')), `${r.status}\n${r.all}`);

  const sbI = makeSandbox('shim self install').standard();
  const envI = { ...sbI.env, PATH: env.PATH, Path: env.PATH };
  sbI.run(['install']);
  // テンプレート差し替えを模す: 印つきで、今より短い(存在確認の無い)旧版の cct.cmd にしておく。
  // 実行中に新しい版へ置き換わると、cmd は旧版の終端のオフセットで新版の途中を読み直す
  const cur = fs.readFileSync(sbI.shim('cct.cmd'), 'utf8');
  const nodeLine = cur.split('\r\n').find((l) => /node "/.test(l) && !/echo/.test(l));
  fs.writeFileSync(sbI.shim('cct.cmd'), `@echo off\r\nrem cct-generated-shim: old template\r\n${nodeLine}\r\n`);
  r = runCmd(sbI.shim('cct.cmd'), ['install'], envI);
  check('cct.cmd 経由で install して自身が書き換わっても、終了コード 0 で batch のエラーが出ない', clean(r) && fs.readFileSync(sbI.shim('cct.cmd'), 'utf8') === cur, `${r.status}\n${r.all}`);
}

// sh 側(exec node)も、実行中の cct 自身を消す・書き換える場合に問題が出ないことを確かめる
if (sh) {
  const sbS = makeSandbox('shim sh self').standard();
  const envS = { ...sbS.env, PATH: env.PATH, Path: env.PATH };
  sbS.run(['install']);
  const cur = fs.readFileSync(sbS.shim('cct'), 'utf8');
  fs.writeFileSync(sbS.shim('cct'), `#!/bin/sh\n# cct-generated-shim: old template\nexec node "${sbS.repo.split(path.sep).join('/')}/cct/cct.js" "$@"\n`);
  r = runSh(sh, sbS.shim('cct'), ['install'], envS);
  check('cct(sh 経由)で install して自身が書き換わっても、終了コード 0 でエラーが出ない', r.status === 0 && r.stderr.trim() === '' && fs.readFileSync(sbS.shim('cct'), 'utf8') === cur, `${r.status}\n${r.all}`);
  r = runSh(sh, sbS.shim('cct'), ['uninstall'], envS);
  check('cct(sh 経由)で uninstall して自身が消えても、終了コード 0 でエラーが出ない', r.status === 0 && r.stderr.trim() === '' && !fs.existsSync(sbS.shim('cct')), `${r.status}\n${r.all}`);
}

// cct.js を消した状態(リポジトリを動かした・消した)。node の生のエラーでなく打ち直しの案内が出る
fs.rmSync(sb.cctJs());
const notRaw = (all) => !/Cannot find module|MODULE_NOT_FOUND|node:internal/.test(all);
if (sh) {
  r = runSh(sh, shimCct, ['worklog'], env);
  check('cct.js が無いとき、cct は node の生エラーでなく打ち直しの案内を出して非 0', r.status === 1 && notRaw(r.all) && /install/.test(r.stderr) && /moved or deleted/.test(r.stderr), r.all);
}
if (process.platform === 'win32') {
  r = runCmd(shimCmd, ['worklog'], env);
  check('cct.js が無いとき、cct.cmd は node の生エラーでなく打ち直しの案内を出して非 0', r.status === 1 && notRaw(r.all) && /install/.test(r.stderr) && /moved or deleted/.test(r.stderr), r.all);
}

report();
