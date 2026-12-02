'use strict';
// install / uninstall / list / help の検査。偽ホームの ~/.local/bin と ~/.cct だけを触る。
const fs = require('fs');
const { spawn } = require('child_process');
const path = require('path');
const { makeHarness } = require('./harness');
const { makeSandbox, parseEcho } = require('./sandbox');

const { check, report } = makeHarness();
const slash = (p) => p.replace(/\\/g, '/');
const exists = (p) => fs.existsSync(p);

// 1. 基本の install
{
  const sb = makeSandbox('install-basic').standard();
  const r = sb.run(['install']);
  check('install は成功する', r.status === 0, r.all);
  const reg = sb.registry();
  check('登録簿は version 1・repo・shims・tools を持つ', reg?.version === 1 && reg.repo === slash(sb.repo) && Array.isArray(reg.shims) && reg.shims.length === 2, JSON.stringify(reg));
  check('引数なしの install はリポジトリ直下の cct.json のある全フォルダを登録する',
    JSON.stringify(Object.keys(reg.tools).sort()) === JSON.stringify(['account-guard', 'claude-worklog', 'shutdown-after']), JSON.stringify(reg.tools));
  check('登録簿のパスはスラッシュ区切りで、コマンドが入る',
    reg.tools['account-guard'].path === slash(path.join(sb.repo, 'account-guard')) && reg.tools['account-guard'].commands.guard === 'account-guard.js', JSON.stringify(reg.tools['account-guard']));
  check('登録簿の shims は cct が置いた 2 ファイル', reg.shims.every((s) => exists(s)) && reg.shims.map((s) => path.basename(s)).sort().join() === 'cct,cct.cmd', JSON.stringify(reg.shims));
  const sh = sb.readShim('cct');
  const cmd = sb.readShim('cct.cmd');
  check('cct の 1 行目は #!/bin/sh で、印は 2 行目以降', sh.split('\n')[0] === '#!/bin/sh' && /^# cct-generated-shim:/m.test(sh), sh);
  check('cct は LF 改行で exec node を持つ', !sh.includes('\r') && sh.includes(`exec node "${slash(sb.repo)}/cct/cct.js" "$@"`), sh);
  check('cct.cmd は @echo off で始まり、印と存在確認を持つ', cmd.startsWith('@echo off\r\n') && /^rem cct-generated-shim:/m.test(cmd) && /if exist "/.test(cmd) && /node ".*cct\.js" %\*/.test(cmd), cmd);
  check('cct.cmd は ASCII だけ', !/[^\x00-\x7f]/.test(cmd), cmd);
  check('実パスはリポジトリに置いたファイルでなく、生成された入口にだけ入る', !fs.readFileSync(path.join(__dirname, '..', 'cct.js'), 'utf8').includes(slash(sb.root)));
}

// 2. 繰り返し叩いても同じ
{
  const sb = makeSandbox('install-idempotent').standard();
  sb.run(['install']);
  const before = { reg: fs.readFileSync(sb.registryFile, 'utf8'), sh: sb.readShim('cct'), cmd: sb.readShim('cct.cmd'), mtime: fs.statSync(sb.shim('cct')).mtimeMs };
  const r = sb.run(['install']);
  check('2 回目の install も成功する', r.status === 0, r.all);
  check('2 回叩いても登録簿・入口の中身は変わらない', fs.readFileSync(sb.registryFile, 'utf8') === before.reg && sb.readShim('cct') === before.sh && sb.readShim('cct.cmd') === before.cmd);
  check('同じ入口は触らない(更新時刻が変わらず「変更なし」と出る)', fs.statSync(sb.shim('cct')).mtimeMs === before.mtime && /変更なし/.test(r.stdout) && !/更新:/.test(r.stdout), r.all);
}

// 3. リポジトリを動かして叩き直す
{
  const sb = makeSandbox('install-move').standard();
  sb.run(['install']);
  const oldRepo = slash(sb.repo);
  sb.moveRepo('repo-new');
  const r = sb.run(['install']);
  check('場所を変えて叩き直すと入口が新しいパスになり、何を変えたか表示する',
    r.status === 0 && sb.readShim('cct').includes(`${slash(sb.repo)}/cct/cct.js`) && !sb.readShim("cct").includes(`${oldRepo}/cct/cct.js`) && sb.readShim('cct.cmd').includes(path.join(sb.repo, 'cct', 'cct.js').replace(/\//g, '\\')) && /更新:/.test(r.stdout) && /^\s+\+ /m.test(r.stdout), r.all);
  const reg = sb.registry();
  check('登録簿も新しいパスになる', reg.repo === slash(sb.repo) && Object.values(reg.tools).every((t) => t.path.startsWith(slash(sb.repo))), JSON.stringify(reg));
}

// 4. リポジトリを動かして 1 ツールだけ叩いても、登録済みの全ツールが書き直される
{
  const sb = makeSandbox('install-move-one').standard();
  sb.run(['install']);
  sb.moveRepo('repo-new');
  const r = sb.run(['install', 'claude-worklog']);
  const reg = sb.registry();
  check('cct install <1 ツール> でも、登録済みの他のツールの実パスも書き直される',
    r.status === 0 && Object.keys(reg.tools).length === 3 && Object.values(reg.tools).every((t) => t.path.startsWith(slash(sb.repo))), r.all + JSON.stringify(reg));
  check('書き直した後は他のツールも振り分けできる', parseEcho(sb.run(['swap', 'team']).stdout)?.tag === 'account-guard');
}

// 5. フォルダ名とサブコマンド名
{
  const sb = makeSandbox('install-names').standard();
  let r = sb.run(['install', 'worklog']);
  check('install にサブコマンド名を渡すと案内つきで拒否し、何も書かない',
    r.status !== 0 && /cct install claude-worklog/.test(r.stderr) && !exists(sb.registryFile) && !exists(sb.shim('cct')), r.all);
  r = sb.run(['install', 'nosuch']);
  check('install に cct.json の無い名前を渡すと拒否する', r.status !== 0 && !exists(sb.registryFile), r.all);
  r = sb.run(['install', 'claude-worklog']);
  check('install <フォルダ名> はそのツールだけ登録する', r.status === 0 && Object.keys(sb.registry().tools).join() === 'claude-worklog', r.all);
  r = sb.run(['install', 'swap']);
  check('登録済みでもサブコマンド名(swap)の install は拒否する', r.status !== 0 && /cct install account-guard/.test(r.stderr), r.all);
  r = sb.run(['install', 'shutdown-after']);
  check('フォルダ名と同じ名前のコマンドでも、フォルダ名として通る', r.status === 0 && 'shutdown-after' in sb.registry().tools, r.all);
  r = sb.run(['uninstall', 'worklog']);
  check('uninstall にサブコマンド名を渡すと案内つきで拒否する', r.status !== 0 && /cct uninstall claude-worklog/.test(r.stderr) && 'claude-worklog' in sb.registry().tools, r.all);
  r = sb.run(['uninstall', 'claude-worklog']);
  const reg = sb.registry();
  check('uninstall <フォルダ名> はそのツールだけ外し、入口は残す', r.status === 0 && !('claude-worklog' in reg.tools) && 'shutdown-after' in reg.tools && exists(sb.shim('cct')), r.all);
  r = sb.run(['uninstall', 'claude-worklog']);
  check('登録されていないフォルダの uninstall は拒否する', r.status !== 0, r.all);
  check('install の不明なオプションは拒否する', sb.run(['install', '--force']).status !== 0);
}

// 6. 衝突するマニフェストの拒否
{
  const sb = makeSandbox('install-conflict').standard();
  sb.addTool('bad-reserved', { install: 'x.js' });
  let r = sb.run(['install']);
  check('予約語を名乗るマニフェストがあると install を拒否し、何も書かない', r.status !== 0 && /予約語/.test(r.stderr) && !exists(sb.registryFile) && !exists(sb.shim('cct')), r.all);
  fs.rmSync(path.join(sb.repo, 'bad-reserved'), { recursive: true });
  sb.addTool('dup-worklog', { worklog: 'worklog.js' });
  r = sb.run(['install']);
  check('ツール間で重なる名前を名乗るマニフェストがあると install を拒否する', r.status !== 0 && /worklog/.test(r.stderr) && !exists(sb.registryFile), r.all);
  r = sb.run(['install', 'claude-worklog']);
  check('重複しているフォルダの片方だけを install しても、登録済みとの重複でなければ通る', r.status === 0, r.all);
  r = sb.run(['install', 'dup-worklog']);
  check('登録済みのツールと重なるツールの追加は拒否し、登録簿は変わらない', r.status !== 0 && !('dup-worklog' in sb.registry().tools), r.all);
  fs.writeFileSync(path.join(sb.repo, 'dup-worklog', 'cct.json'), JSON.stringify({ commands: { 'Bad Name': 'worklog.js' } }));
  r = sb.run(['install', 'dup-worklog']);
  check('不正なコマンド名のマニフェストは拒否する', r.status !== 0 && /不正/.test(r.stderr), r.all);
}

// 7. 既存の入口との関係(印)
{
  const sb = makeSandbox('install-mark').standard();
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.writeFileSync(sb.shim('cct'), '#!/bin/sh\necho my own cct\n');
  let r = sb.run(['install']);
  check('印の無い同名ファイルがあると上書きせず止まる', r.status !== 0 && fs.readFileSync(sb.shim('cct'), 'utf8') === '#!/bin/sh\necho my own cct\n', r.all);
  check('止まったときは登録簿も、もう一方の入口も書かない', !exists(sb.registryFile) && !exists(sb.shim('cct.cmd')), r.all);

  fs.rmSync(sb.shim('cct'));
  sb.run(['install']);
  const marked = sb.readShim('cct');
  fs.writeFileSync(sb.shim('cct'), marked.replace('exec node', 'exec node --no-warnings'));
  r = sb.run(['install']);
  check('印があって中身が違う入口は上書きし、変えた行を表示する', r.status === 0 && sb.readShim('cct') === marked && /更新:/.test(r.stdout) && /--no-warnings/.test(r.stdout), r.all);

  fs.writeFileSync(sb.shim('cct.cmd'), '@echo off\r\necho mine\r\n');
  r = sb.run(['install']);
  check('cct.cmd 側に印が無い場合も止まる', r.status !== 0 && sb.readShim('cct.cmd') === '@echo off\r\necho mine\r\n', r.all);
}

// 8. uninstall
{
  const sb = makeSandbox('uninstall').standard();
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.writeFileSync(path.join(sb.bin, 'worklog.cmd'), 'rem someone else\r\n');
  sb.run(['install']);
  const r = sb.run(['uninstall']);
  check('uninstall(引数なし)は自分が置いた入口と登録簿を消す', r.status === 0 && !exists(sb.shim('cct')) && !exists(sb.shim('cct.cmd')) && !exists(sb.registryFile), r.all);
  check('他のファイルには触らない', exists(path.join(sb.bin, 'worklog.cmd')));
  check('空になった ~/.cct も片付ける', !exists(path.dirname(sb.registryFile)));
  check('もう一度叩いても失敗しない', sb.run(['uninstall']).status === 0);

  // shims に印の無いファイルが載っていても消さない
  const sb2 = makeSandbox('uninstall-unmarked').standard();
  sb2.run(['install']);
  const notes = path.join(sb2.bin, 'notes.txt');
  fs.writeFileSync(notes, 'ユーザーのメモ');
  fs.writeFileSync(sb2.shim('cct.cmd'), '@echo off\r\necho user replaced this\r\n');
  const reg = sb2.registry();
  reg.shims.push(slash(notes), slash(path.join(sb2.bin, 'cct')) + '/../cct.cmd');
  sb2.writeRegistry(reg);
  const r2 = sb2.run(['uninstall']);
  check('shims に載っていても、印の無い cct.cmd は消さずに報告する', exists(sb2.shim('cct.cmd')) && /消さない/.test(r2.stdout) && /cct\.cmd/.test(r2.stdout), r2.all);
  check('shims に載っていても、入口の名前でないファイルは消さない', fs.readFileSync(notes, 'utf8') === 'ユーザーのメモ', r2.all);
  check('印のある cct は消え、登録簿も消える', !exists(sb2.shim('cct')) && !exists(sb2.registryFile), r2.all);

  // 登録簿が壊れていても、既定の場所の入口は片付ける
  const sb3 = makeSandbox('uninstall-broken').standard();
  sb3.run(['install']);
  sb3.writeRegistry('{ broken');
  const r3 = sb3.run(['uninstall']);
  check('登録簿が壊れていても uninstall で入口を片付ける', r3.status === 0 && !exists(sb3.shim('cct')) && !exists(sb3.shim('cct.cmd')) && !exists(sb3.registryFile), r3.all);
}

// 9. PATH の案内
{
  const sb = makeSandbox('install-path').standard();
  const sep = path.delimiter;
  const without = sb.run(['install'], { env: { PATH: path.dirname(process.execPath), Path: path.dirname(process.execPath) } });
  check('~/.local/bin が PATH に無ければ足し方を案内し、入口は置く', without.status === 0 && /PATH/.test(without.stdout) && exists(sb.shim('cct')), without.all);
  const withBin = sb.run(['install'], { env: { PATH: `${sb.bin}${sep}${path.dirname(process.execPath)}`, Path: `${sb.bin}${sep}${path.dirname(process.execPath)}` } });
  check('PATH にあれば案内しない', withBin.status === 0 && !/PATH/.test(withBin.stdout), withBin.all);
}

// 10. list / help
{
  const sb = makeSandbox('list-help').standard();
  check('登録簿が無いときの list は案内つきの非 0', sb.run(['list']).status !== 0 && /install/.test(sb.run(['list']).stderr));
  sb.run(['install']);
  let r = sb.run(['list']);
  check('list は登録済みのツール・実パス・コマンドを出す',
    r.status === 0 && /account-guard/.test(r.stdout) && /swap, guard/.test(r.stdout) && r.stdout.includes(slash(path.join(sb.repo, 'claude-worklog'))) && /worklog/.test(r.stdout), r.all);
  sb.moveRepo('repo-new');
  r = sb.run(['list']);
  check('リポジトリを動かした後の list は食い違いを知らせる', /食い違う/.test(r.stdout), r.all);
  for (const a of ['help', '-h', '--help']) {
    r = sb.run([a]);
    check(`${a} は使い方を出して 0 で終わる`, r.status === 0 && /cct install/.test(r.stdout) && /cct uninstall/.test(r.stdout), r.all);
  }
  r = sb.run([]);
  check('引数なしは使い方を出して非 0', r.status !== 0 && /cct list/.test(r.stderr), r.all);
}

// 11. 細部: shims キーが無い登録簿・大文字小文字だけの違い・消せない入口
{
  const sb = makeSandbox('uninstall-noshims').standard();
  sb.run(['install']);
  const reg = sb.registry();
  delete reg.shims;
  sb.writeRegistry(reg);
  const r = sb.run(['uninstall']);
  check('登録簿が有効でも shims キーが無ければ、既定の場所の入口を片付ける',
    r.status === 0 && !exists(sb.shim('cct')) && !exists(sb.shim('cct.cmd')) && !exists(sb.registryFile), r.all);

  if (process.platform === 'win32') {
    const sb2 = makeSandbox('install-case').standard();
    sb2.run(['install']);
    const reg2 = sb2.registry();
    for (const t of Object.values(reg2.tools)) t.path = t.path.toUpperCase();
    sb2.writeRegistry(reg2);
    const r2 = sb2.run(['install']);
    check('大文字小文字だけの違いは「パスを更新」と報告せず、登録簿は書き直す',
      r2.status === 0 && !/パスを更新/.test(r2.stdout) && sb2.registry().tools['claude-worklog'].path === slash(path.join(sb2.repo, 'claude-worklog')), r2.all);
  }

  check('shims が空配列の登録簿でも、既定の場所の入口を片付ける', (() => {
    const sbE = makeSandbox('uninstall-emptyshims').standard();
    sbE.run(['install']);
    const regE = sbE.registry();
    regE.shims = [];
    sbE.writeRegistry(regE);
    const rE = sbE.run(['uninstall']);
    return rE.status === 0 && !exists(sbE.shim('cct')) && !exists(sbE.shim('cct.cmd')) && !exists(sbE.registryFile);
  })());
}

// 入口の場所がディレクトリ(ファイルとして読めない形)なら cct の物でないので、飛ばして登録簿は消す
{
  const sbD = makeSandbox('uninstall-dir').standard();
  sbD.run(['install']);
  fs.rmSync(sbD.shim('cct.cmd'));
  fs.mkdirSync(sbD.shim('cct.cmd'));
  const rD = sbD.run(['uninstall']);
  check('入口の場所がディレクトリでも uninstall は 0 で終わり、登録簿は消え、ディレクトリは残る',
    rD.status === 0 && !exists(sbD.registryFile) && !exists(sbD.shim('cct')) && fs.statSync(sbD.shim('cct.cmd')).isDirectory(), rD.all);
}

// 12. 入口を別プロセスに開かせたままにして、消せない・読めない場合を作る(Windows のみ)。
// 共有を許さないで開いたファイルは unlink が失敗し(share=Read なら読めるが消せない、None なら読めもしない)、
// 登録簿は残って非 0 になるはず。spawn した PowerShell の待ちは非同期なので、ここから先は Promise でつなぎ、
// どの経路(spawn 失敗・早期終了・タイムアウト)でも report() をちょうど 1 回呼ぶ
function holdOpen(file, share, { neverReady = false, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const body = neverReady ? 'Start-Sleep -Seconds 600' : `$f=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','${share}'); Write-Output ready; [Console]::In.ReadToEnd() | Out-Null; $f.Close()`;
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', body], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let closed = false;
    // 子を確実に終わらせる(stdin を閉じて正常終了を促し、残っていれば kill)。close 済みなら即 resolve する
    const release = () => new Promise((res) => {
      if (closed) return res();
      holder.once('close', res);
      try { holder.stdin.end(); } catch { /* 既に閉じている */ }
      try { holder.kill(); } catch { /* 既に終わっている */ }
    });
    let settled = false;
    const finish = (ok, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) release(); // 失敗経路でも子を残さない(残るとテストプロセスが終わらない)
      resolve({ ok, why, release, isClosed: () => closed });
    };
    const timer = setTimeout(() => finish(false, `${timeoutMs} ms 以内に開き終わらなかった`), timeoutMs);
    holder.on('error', (e) => { closed = true; finish(false, `PowerShell を起動できない: ${e.message}`); });
    holder.on('close', () => { closed = true; finish(false, 'PowerShell が開く前に終了した'); });
    holder.stdout.on('data', (d) => { if (String(d).includes('ready')) finish(true); });
  });
}

async function lockTests() {
  // タイムアウト経路: ready を出さない子でも、失敗として返り、子が残らないこと
  const sbT = makeSandbox('uninstall-holdtimeout').standard();
  const ht = await holdOpen(sbT.shim('cct.cmd'), 'None', { neverReady: true, timeoutMs: 1000 });
  await ht.release();
  check('ready を出さない子はタイムアウトで失敗として返り、子は終了している', !ht.ok && /以内に開き終わらなかった/.test(ht.why) && ht.isClosed(), JSON.stringify(ht.why));

  for (const [share, label] of [['Read', '消せない'], ['None', '読めない']]) {
    const sb3 = makeSandbox(`uninstall-locked-${share}`).standard();
    sb3.run(['install']);
    const h = await holdOpen(sb3.shim('cct.cmd'), share);
    try {
      if (!h.ok) { check(`前提: 入口を開いたままにできる(${label})`, false, h.why); continue; }
      const r3 = sb3.run(['uninstall']);
      check(`${label}入口があれば報告して続け、登録簿は残して非 0`,
        r3.status !== 0 && (share === 'Read' ? /消せなかった/ : /読めない/).test(r3.stdout) && !exists(sb3.shim('cct')) && exists(sb3.shim('cct.cmd')) && exists(sb3.registryFile) && /登録簿は残した/.test(r3.stderr), r3.all);
    } finally {
      await h.release();
    }
    const r4 = sb3.run(['uninstall']);
    check(`原因を直してやり直すと、残った入口と登録簿が片付く(${label})`, r4.status === 0 && !exists(sb3.shim('cct.cmd')) && !exists(sb3.registryFile), r4.all);
  }
}

if (process.platform === 'win32') {
  lockTests().catch((e) => check('ロックのテストが例外で終わった', false, e.stack)).finally(report);
} else {
  report();
}
