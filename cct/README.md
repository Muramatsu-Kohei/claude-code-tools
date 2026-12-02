# cct

自作コマンドの入口。`cct <ツール> [引数...]` の形で、各ツールのスクリプトへ振り分けます
(Node.js 標準機能のみ、依存なし)。設計の経緯は [docs/cct.md](../docs/cct.md)。

```
cct <コマンド> [引数...]       各ツールへ振り分ける(例: cct worklog list、cct swap team)
cct install [フォルダ名...]    入口を置き、ツールを登録する(引数なしは cct.json のある全フォルダ)
cct uninstall [フォルダ名...]  登録を外す(引数なしは全ツールと入口と登録簿)
cct list                       登録済みのツールとその実パスを表示する
cct help                       使い方
```

## 導入

最初の 1 回だけリポジトリから直接叩きます。

```sh
node <リポジトリ>/cct/cct.js install
```

- `~/.local/bin` に入口の 2 ファイル(Git Bash 用の `cct`、cmd / PowerShell 用の `cct.cmd`)を置き、
  `~/.cct/installed.json`(どのツールを入れたかの記録)を書きます。`~/.local/bin` が PATH に無ければ、
  足し方を表示します(PATH は書き換えません)
- 何度叩いても同じ結果になります。既に入口があれば中身を比べ、同じなら触りません。違えば(リポジトリを
  動かした場合など)上書きして変えた行を表示します。ただし、cct が置いた印のないファイルは別物とみなし、
  何も書かずに止まります
- `install` / `uninstall` に渡すのは**ツールのフォルダ名**(`claude-worklog` など)で、コマンド名(`worklog`)ではありません

## 使い方

- 各ツールのフォルダの `cct.json` が、`cct` に何を名乗るかを宣言します。1 つのツールが複数のコマンドを
  名乗れます(例: account-guard は `swap` と `guard`)

  ```json
  { "commands": { "swap": "swap.js", "guard": "account-guard.js" }, "hooks": "hooks-snippet.json" }
  ```

- `install` / `uninstall` / `list` / `help` は予約語で、ツールは名乗れません。別のツールが同じ名前を名乗った場合も
  登録と振り分けを止めます
- 振り分け先は登録簿のパスからでなく、`cct.js` が置かれたリポジトリの中の、登録簿に名前のあるツールの
  `cct.json` から決めます。登録簿が古くても、古いコピーのスクリプトは走りません
- 子プロセスで `node <エントリ> 引数...` を起動し、終了コードをそのまま返します。引数はシェルを通さず配列で渡します
- フックは `cct` を経由しません(呼ばれる回数が多いため)。フックの登録先は各ツールのスクリプトを直接指します

## 制約

- **`cct.cmd` 経由では `%`・`^`・`&`・`!` を含む引数を保証しません**(cmd がこれらを解釈して変えうるため)。
  そうした引数は Git Bash の `cct` から渡してください
- リポジトリを動かしたら、新しい場所で `node <新しい場所>/cct/cct.js install` を叩き直してください。
  入口と登録簿が新しいパスで上書きされます。叩き直すまでは、入口が打ち直しの案内を出して止まります
- リポジトリのパスに ASCII 以外の文字があると `install` は止まります(`cct.cmd` に正しく埋め込めないため)
- 子の node は `cct.js` と同じものです。入口が最初に起動する node は PATH で決まるので、Node のバージョン管理ツールを
  切り替える前から開いているセッションでは、古い node で動きます

## 動かないとき

`cct` が壊れても、ツール本体は単体で動きます。退避路として直接起動してください。

```sh
node <リポジトリ>/claude-worklog/worklog.js list
```

`cct` 自身の故障は、まず `node <リポジトリ>/cct/cct.js install` の打ち直しで直ります。

## Ctrl+C の後の終了コード

未計測。`cct.js` は SIGINT で先に死なず、子の終了を待ってその終了コードを返します。ただし `cct.cmd` 経由では cmd が
「バッチ ジョブを終了しますか (Y/N)?」を出し、Y と答えると呼び出し元に見える終了コードは cmd のものになります。
Git Bash の `cct` も、Windows では `exec` が node に置き換わらず bash が子を待つ形になります。
`cct` と `cct.cmd` の両方で実測してから、ここに書きます。

## テスト

```sh
node test/run.js
```

偽の HOME とリポジトリのコピーを `test/.tmp/` に作って動かします(実際の `~/.cct`・`~/.local/bin` には触れません)。
生成した `cct`(Git Bash の sh)と `cct.cmd`(cmd)を実際に通すテストを含むため、Windows と Git Bash を前提にします。
sh の場所は環境変数 `CCT_TEST_SH` で指定できます。

## ライセンス

MIT License。[LICENSE](LICENSE) を参照してください。
