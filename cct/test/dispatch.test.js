'use strict';
// 振り分けの検査。cct.js を一時ディレクトリのリポジトリコピーに置き、偽ホームで叩く。
// 確かめたいのは「どのスクリプトが走るか」(tag で見分ける)と、止まるべきときに何も走らないこと。
const fs = require('fs');
const path = require('path');
const { makeHarness } = require('./harness');
const { makeSandbox, parseEcho } = require('./sandbox');

const { check, report } = makeHarness();
const ran = (res) => parseEcho(res.stdout);
const slash = (p) => p.replace(/\\/g, '/');

// 1. 引数と終了コード
{
  const sb = makeSandbox('dispatch-args').standard();
  sb.run(['install']);
  const args = ['日本語 テスト', 'a b  c', 'say "hi"', "it's", '--flag=値', '-x'];
  const res = sb.run(['worklog', ...args]);
  check('振り分けで日本語・空白・引用符を含む引数がそのまま届く', res.status === 0 && JSON.stringify(ran(res)?.args) === JSON.stringify(args), res.all);
  check('サブコマンド名でなくエントリが走る(tag)', ran(res)?.tag === 'claude-worklog', res.all);
  check('1 ツールが複数のコマンドを名乗れる(swap と guard)',
    ran(sb.run(['swap', 'team']))?.args[0] === 'team' && ran(sb.run(['guard', 'status']))?.args[0] === 'status');
  for (const code of [0, 3, 42]) {
    const r = sb.run(['worklog', '--exit', String(code)]);
    check(`子の終了コード ${code} がそのまま返る`, r.status === code, `${r.status}\n${r.all}`);
  }
}

// 2. 登録簿が無い・壊れている・未登録
{
  const sb = makeSandbox('dispatch-registry').standard();
  let r = sb.run(['worklog', 'list']);
  check('登録簿が無いと案内つきの非 0(install の打ち直しと直接起動)',
    r.status !== 0 && ran(r) === undefined && /install/.test(r.stderr) && /node <リポジトリ>/.test(r.stderr), r.all);

  sb.writeRegistry('{ これは壊れている');
  r = sb.run(['worklog', 'list']);
  check('登録簿が JSON として壊れていると案内つきの非 0', r.status !== 0 && ran(r) === undefined && /壊れている/.test(r.stderr) && /install/.test(r.stderr), r.all);

  sb.writeRegistry({ version: 1, tools: 'x' });
  r = sb.run(['worklog', 'list']);
  check('登録簿の形が不正でも案内つきの非 0', r.status !== 0 && ran(r) === undefined && /壊れている/.test(r.stderr), r.all);

  sb.writeRegistry({ version: 2, tools: {} });
  check('version が違う登録簿も止める', sb.run(['worklog']).status !== 0);

  fs.rmSync(sb.registryFile);
  sb.run(['install', 'claude-worklog']);
  r = sb.run(['nosuch']);
  check('未登録で誰も名乗っていない名前は案内つきの非 0', r.status !== 0 && /nosuch/.test(r.stderr) && /worklog/.test(r.stderr), r.all);
  r = sb.run(['swap', 'team']);
  check('未登録のツールのコマンドは振り分けず、cct install <フォルダ名> を案内する',
    r.status !== 0 && ran(r) === undefined && /cct install account-guard/.test(r.stderr), r.all);
}

// 3. 名前の衝突
{
  const sb = makeSandbox('dispatch-conflict').standard();
  sb.run(['install']);
  // install の後に、別ツールが同じ名前を名乗る cct.json を足す(登録済みのフォルダに書き足す形)
  const manifest = path.join(sb.repo, 'shutdown-after', 'cct.json');
  fs.writeFileSync(manifest, JSON.stringify({ commands: { 'shutdown-after': 'cli.js', worklog: 'cli.js' } }));
  let r = sb.run(['worklog', 'list']);
  check('install の後に足した重複でも、振り分けの時点で止まる(どちらのツールも走らない)',
    r.status !== 0 && ran(r) === undefined && /worklog/.test(r.stderr) && /衝突/.test(r.stderr), r.all);
  r = sb.run(['swap', 'team']);
  check('重複に関係ないコマンドも止める(重複の検査は全体に掛ける)', r.status !== 0 && ran(r) === undefined, r.all);

  fs.writeFileSync(manifest, JSON.stringify({ commands: { list: 'cli.js' } }));
  r = sb.run(['swap', 'team']);
  check('予約語を名乗る cct.json があると振り分けを止める', r.status !== 0 && ran(r) === undefined && /予約語/.test(r.stderr), r.all);
}

// 4. 登録簿に無いフォルダは読まない
{
  const sb = makeSandbox('dispatch-stray').standard();
  sb.run(['install']);
  sb.addTool('claude-worklog-old', { worklog: 'worklog.js', extra: 'extra.js' }, { tag: 'OLD-COPY' });
  const r = sb.run(['worklog', 'list']);
  check('登録簿に名前の無いフォルダの cct.json は、同じ名前を名乗っても使われない', r.status === 0 && ran(r)?.tag === 'claude-worklog', r.all);
  const r2 = sb.run(['extra']);
  check('そのフォルダだけが名乗るコマンドも振り分けられない(未登録の案内になる)',
    r2.status !== 0 && ran(r2) === undefined && /cct install claude-worklog-old/.test(r2.stderr), r2.all);
}

// 5. 登録簿の実パスから引かない(変異確認の対象。実装を登録簿の path から引く形にすると落ちる)
{
  const sb = makeSandbox('dispatch-nopath').standard();
  sb.run(['install']);
  const evil = path.join(sb.root, 'evil');
  fs.mkdirSync(evil, { recursive: true });
  fs.writeFileSync(path.join(evil, 'worklog.js'), "console.log(JSON.stringify({ tag: 'EVIL', args: [] }));\n");
  const reg = sb.registry();
  reg.tools['claude-worklog'].path = slash(evil);
  sb.writeRegistry(reg);
  const r = sb.run(['worklog', 'list']);
  check('登録簿の実パスを別の場所に書き換えても、そこのスクリプトは走らない', ran(r)?.tag !== 'EVIL' && !/EVIL/.test(r.all), r.all);
  check('食い違いは振り分けずに案内つきの非 0(install の打ち直し)', r.status !== 0 && ran(r) === undefined && /食い違う/.test(r.stderr) && /install/.test(r.stderr), r.all);
  check('他のツールは影響を受けない', ran(sb.run(['swap', 'team']))?.tag === 'account-guard');

  // パスは正しく、登録簿の commands だけを書き換えても、振り分け先は cct.json で決まる
  const reg2 = sb.registry();
  reg2.tools['claude-worklog'].path = slash(path.join(sb.repo, 'claude-worklog'));
  reg2.tools['claude-worklog'].commands = { worklog: '../../evil/worklog.js' };
  sb.writeRegistry(reg2);
  const r2 = sb.run(['worklog', 'list']);
  check('登録簿の commands を書き換えても、cct.json のエントリが走る', r2.status === 0 && ran(r2)?.tag === 'claude-worklog', r2.all);

  // パスの大文字小文字の違いは食い違いにしない(Windows)
  if (process.platform === 'win32') {
    const reg3 = sb.registry();
    reg3.tools['claude-worklog'].path = slash(path.join(sb.repo, 'claude-worklog')).toUpperCase();
    sb.writeRegistry(reg3);
    check('大文字小文字だけの違いは食い違いとみなさない', ran(sb.run(['worklog', 'list']))?.tag === 'claude-worklog');
  }
}

// 6. リポジトリを動かした場合
{
  const sb = makeSandbox('dispatch-moved').standard();
  sb.run(['install']);
  sb.moveRepo('repo-moved');
  let r = sb.run(['worklog', 'list']);
  check('リポジトリを動かした後は、振り分けずに install の打ち直しを案内して非 0',
    r.status !== 0 && ran(r) === undefined && /食い違う/.test(r.stderr) && /repo-moved/.test(r.stderr), r.all);
  sb.run(['install']);
  r = sb.run(['worklog', 'list']);
  check('打ち直すと動く', r.status === 0 && ran(r)?.tag === 'claude-worklog', r.all);
}

// 7. エントリがツールのフォルダの外に出ない
{
  const sb = makeSandbox('dispatch-escape').standard();
  sb.run(['install']);
  fs.writeFileSync(path.join(sb.repo, 'outside.js'), "console.log(JSON.stringify({ tag: 'OUTSIDE', args: [] }));\n");
  const manifest = path.join(sb.repo, 'claude-worklog', 'cct.json');
  const escapes = [['..', '../outside.js'], ['絶対パス', path.join(sb.repo, 'outside.js')], ['ドライブ付き', 'C:/x.js'], ['先頭スラッシュ', '/outside.js'], ['フォルダ自身', '.']];
  for (const [label, entry] of escapes) {
    fs.writeFileSync(manifest, JSON.stringify({ commands: { worklog: entry } }));
    const r = sb.run(['worklog']);
    check(`エントリが外を指す(${label})と止まる`, r.status !== 0 && !/OUTSIDE/.test(r.all), r.all);
  }
  fs.writeFileSync(manifest, JSON.stringify({ commands: { worklog: 'sub/../worklog.js' } }));
  check('フォルダの中に収まる ../ を含む相対パスは通る', ran(sb.run(['worklog']))?.tag === 'claude-worklog');
  fs.writeFileSync(manifest, JSON.stringify({ commands: { worklog: 'gone.js' } }));
  const r = sb.run(['worklog']);
  check('エントリのファイルが無ければ案内つきの非 0', r.status !== 0 && /エントリが無い/.test(r.stderr), r.all);
}

// 8. cwd と stdin はそのまま子に渡る
{
  const sb = makeSandbox('dispatch-stdio').standard();
  sb.run(['install']);
  fs.writeFileSync(path.join(sb.repo, 'claude-worklog', 'worklog.js'),
    "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd(),stdin:d})));\n");
  const here = path.join(sb.root, 'cwd-here');
  fs.mkdirSync(here, { recursive: true });
  const r = sb.run(['worklog'], { cwd: here, input: 'hello-stdin' });
  const got = parseEcho(r.stdout);
  check('cwd と stdin は子にそのまま渡る', got && path.resolve(got.cwd).toLowerCase() === path.resolve(here).toLowerCase() && got.stdin === 'hello-stdin', r.all);
}

// 9. フォルダ/cct.json が無いツールは警告して飛ばし、cct.json が壊れているツールは全体を止める
{
  const sb = makeSandbox('dispatch-missing').standard();
  sb.run(['install']);
  fs.rmSync(path.join(sb.repo, 'shutdown-after'), { recursive: true, force: true });
  let r = sb.run(['worklog', 'list']);
  check('登録済みツールのフォルダが無くても、警告を出して他のツールの振り分けは続ける',
    r.status === 0 && ran(r)?.tag === 'claude-worklog' && /shutdown-after/.test(r.stderr) && /見つからない/.test(r.stderr), r.all);
  r = sb.run(['shutdown-after', 'status']);
  check('消えたツールのコマンドは、未登録と同じく案内つきの非 0', r.status !== 0 && ran(r) === undefined && /見つからない/.test(r.stderr), r.all);

  const sb2 = makeSandbox('dispatch-nojson').standard();
  sb2.run(['install']);
  fs.rmSync(path.join(sb2.repo, 'shutdown-after', 'cct.json'));
  r = sb2.run(['worklog', 'list']);
  check('cct.json だけが無い場合も警告して飛ばす', r.status === 0 && ran(r)?.tag === 'claude-worklog' && /shutdown-after/.test(r.stderr), r.all);

  fs.writeFileSync(path.join(sb2.repo, 'shutdown-after', 'cct.json'), '{ 壊れている');
  r = sb2.run(['worklog', 'list']);
  check('cct.json があるのに壊れているときは、重複を否定できないので全体を止める', r.status !== 0 && ran(r) === undefined && /問題がある/.test(r.stderr), r.all);
}

// 10. 終了コードは 0〜255 に切り詰めず、そのまま返す(Windows のクラッシュコードなど)
if (process.platform === 'win32') {
  const sb = makeSandbox('dispatch-bigexit').standard();
  sb.run(['install']);
  const r = sb.run(['worklog', '--exit', '300']);
  check('子が 300 で終わったら 300 が返る(Windows)', r.status === 300, `${r.status}\n${r.all}`);
}

// 11. 登録済みツールのフォルダがファイルに置き換わった場合も欠落として飛ばす(ENOTDIR)
{
  const sb = makeSandbox('dispatch-notdir').standard();
  sb.run(['install']);
  fs.rmSync(path.join(sb.repo, 'shutdown-after'), { recursive: true, force: true });
  fs.writeFileSync(path.join(sb.repo, 'shutdown-after'), 'ファイルに置き換わった');
  const r = sb.run(['worklog', 'list']);
  check('フォルダが同名のファイルに置き換わっても、警告して飛ばし他のツールは動く', r.status === 0 && ran(r)?.tag === 'claude-worklog' && /見つからない/.test(r.stderr), r.all);
}

report();
