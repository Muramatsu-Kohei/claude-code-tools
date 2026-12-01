'use strict';
// 偽のホームを作り、その中で hook.js / cli.js を子プロセスとして動かすヘルパー。
// 本物の ~/.shutdown-after/ に触れないよう USERPROFILE と HOME の両方を差し替える。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function makeSandbox(name) {
  const home = path.join(__dirname, '.tmp', name);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  const dir = path.join(home, '.shutdown-after');

  function spawn(script, args, input, extraEnv = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
      input: input === undefined ? '' : input,
      // entrypoint は対話起動に揃える(テストを claude -p から走らせても headless 扱いにならないように)
      env: { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_CODE_ENTRYPOINT: 'cli', ...extraEnv },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  const hook = (payload, extraEnv) => spawn('hook.js', [], typeof payload === 'string' ? payload : JSON.stringify(payload), extraEnv);
  const cli = (...args) => spawn('cli.js', args);
  const readJson = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8')); } catch { return undefined; } };
  const log = () => { try { return fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const fires = () => log().filter((e) => e.type === 'would-fire').length;
  const reset = () => { fs.rmSync(dir, { recursive: true, force: true }); };
  const writeRaw = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

  return { home, dir, hook, cli, readJson, log, fires, reset, writeRaw };
}

// フックへの入力。Stop は背景の作業なしを既定にする
const ev = {
  prompt: (id) => ({ hook_event_name: 'UserPromptSubmit', session_id: id, prompt: 'x' }),
  stop: (id, msg, extra = {}) => ({ hook_event_name: 'Stop', session_id: id, stop_hook_active: false, last_assistant_message: msg, background_tasks: [], session_crons: [], ...extra }),
  failure: (id) => ({ hook_event_name: 'StopFailure', session_id: id }),
  end: (id) => ({ hook_event_name: 'SessionEnd', session_id: id, reason: 'clear' }),
};

module.exports = { makeSandbox, ev, ROOT };
