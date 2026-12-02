'use strict';
// 偽のホームと、リポジトリのコピー(cct/cct.js と偽ツールのフォルダ)を一時ディレクトリに作るヘルパー。
// 本物の ~/.cct・~/.local/bin に触れないよう USERPROFILE と HOME の両方を差し替える。
// リポジトリをコピーで作るのは、リポジトリの移動・古いコピー・余計な cct.json を再現しやすくするため。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CCT_SRC = path.join(__dirname, '..', 'cct.js');
const ECHO_TEMPLATE = fs.readFileSync(path.join(__dirname, 'testdata', 'echo-args.js'), 'utf8');

function makeSandbox(name) {
  const root = path.join(__dirname, '.tmp', name);
  fs.rmSync(root, { recursive: true, force: true });
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const sb = {
    root, home,
    repo: path.join(root, 'repo'),
    bin: path.join(home, '.local', 'bin'),
    registryFile: path.join(home, '.cct', 'installed.json'),
    env: { ...process.env, USERPROFILE: home, HOME: home },
  };
  fs.mkdirSync(path.join(sb.repo, 'cct'), { recursive: true });
  fs.copyFileSync(CCT_SRC, path.join(sb.repo, 'cct', 'cct.js'));

  sb.cctJs = () => path.join(sb.repo, 'cct', 'cct.js');
  // 偽ツールを置く。commands は { コマンド名: エントリ }。エントリは echo-args を tag つきで置く
  sb.addTool = (folder, commands, { tag = folder, manifest } = {}) => {
    const dir = path.join(sb.repo, folder);
    fs.mkdirSync(dir, { recursive: true });
    for (const entry of Object.values(commands)) {
      const file = path.join(dir, entry);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, ECHO_TEMPLATE.split("__TAG__").join(tag));
    }
    fs.writeFileSync(path.join(dir, 'cct.json'), manifest !== undefined ? manifest : JSON.stringify({ commands }));
    return dir;
  };
  // リポジトリを別の場所へ動かす(cct.js も一緒に動く)。以後 sb.repo は新しい場所を指す
  sb.moveRepo = (to) => {
    const dest = path.join(root, to);
    fs.renameSync(sb.repo, dest);
    sb.repo = dest;
  };
  sb.run = (args, { cwd, input, env } = {}) => {
    const r = spawnSync(process.execPath, [sb.cctJs(), ...args], {
      cwd, input: input === undefined ? '' : input, env: { ...sb.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', all: `${r.stdout || ''}${r.stderr || ''}` };
  };
  sb.registry = () => { try { return JSON.parse(fs.readFileSync(sb.registryFile, 'utf8')); } catch { return undefined; } };
  sb.writeRegistry = (obj) => { fs.mkdirSync(path.dirname(sb.registryFile), { recursive: true }); fs.writeFileSync(sb.registryFile, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); };
  sb.shim = (n) => path.join(sb.bin, n);
  sb.readShim = (n) => { try { return fs.readFileSync(sb.shim(n), 'utf8'); } catch { return undefined; } };
  // 偽ツール 3 つを置いた標準の構成
  sb.standard = () => {
    sb.addTool('account-guard', { swap: 'swap.js', guard: 'account-guard.js' });
    sb.addTool('claude-worklog', { worklog: 'worklog.js' });
    sb.addTool('shutdown-after', { 'shutdown-after': 'cli.js' });
    return sb;
  };
  return sb;
}

// echo-args の出力(1 行の JSON)を読む
const parseEcho = (stdout) => { try { return JSON.parse(stdout.trim().split('\n').pop()); } catch { return undefined; } };

module.exports = { makeSandbox, parseEcho };
