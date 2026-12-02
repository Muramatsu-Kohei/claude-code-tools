# cct: 自作コマンドの入口

`swap`・`worklog`・`shutdown-after` などの自作コマンドを `cct <ツール> [引数...]` の形にまとめる入口と、
その入口を置くインストーラ(`cct install`)の設計記録。実装前に方針を固めるための文書で、
実装が進んだら README と各ツールの README に要点を移す。

## 名前

`cct` は claude-code-tools(このリポジトリ)の頭文字。2026-12-02 に確定した。

- 衝突の確認: `where cct`(cmd / PowerShell)と `type cct`(Git Bash)のどちらでも見つからない。
  配置先の `~/.local/bin` にも同名のものはない
- 3 文字なので `! cct worklog list` のように何度も打っても負担が小さい。`cc` は C コンパイラ、
  `ct` は他ツールと衝突しやすい
- `claude-` で始まる名前は Anthropic 公式のコマンドと紛れるので使わない
- 確定を急いだのは、スキル・インストーラ・`~/.cct/` がこの名前を前提にするため。後から変えると全部の書き換えになる

## なぜ入口をまとめるのか

いまは配置の仕方が 2 通り(フォルダごと PATH に足す/`~/.local/bin` にコピーして中のパスを書き換える)に割れていて、
PATH に足す方式のものも、短く打つために `~/.local/bin` へ複製して中を書き換える使い方がされうる。

| ツール | 入口 | 置き方 |
|---|---|---|
| account-guard の `swap` | `swap.cmd` | リポジトリのものは自分の場所(`%~dp0`)から本体を呼ぶので、フォルダごと PATH に足す。Git Bash 用のラッパーはリポジトリに無い |
| account-guard の `guard` | `guard.cmd` | `%~dp0` から本体を呼ぶので、フォルダごと PATH に足す |
| claude-worklog | `bin/worklog` / `bin/worklog.cmd` | リポジトリのラッパー自体が作者の環境の絶対パスを直書きしている。`~/.local/bin` にコピーしてから書き換える(README の手順) |
| shutdown-after | `shutdown-after` / `shutdown-after.cmd` | ツールのフォルダごと PATH に足す |

このままだと、ツールが増えるたびに PATH が伸びるか、手でコピーした複製が増える。複製は中に
絶対パスを持つので、リポジトリを動かすと全部書き換えになる。入口を 1 つにすると、PATH に置くのは
`cct` だけで済み、パスの書き換えも `cct install` を叩き直すだけになる。

## 形

```
cct <ツール> [引数...]     各ツールへ振り分ける(例: cct worklog list、cct swap team)
cct install [ツール...]    入口を置き、ツールを登録する(引数なしは全ツール)
cct uninstall [ツール...]  登録を外す(引数なしは全部と入口)
cct list                   登録済みのツールとその実パスを表示する
cct help                   使い方
```

- サブコマンド名はツール側が名乗る(下の「マニフェスト」)。`swap` は account-guard の中の機能なので、
  ツール名でなく `swap` を名乗る
- `install` / `uninstall` / `list` / `help` は予約語。ツールはこれと同じ名前を名乗れない。
  別々のツールが同じ名前を名乗った場合も同じく扱う(インストーラが衝突を検出して登録を拒否する)
- `install` / `uninstall` の引数は**ツールのフォルダ名**(`claude-worklog`、`account-guard` など。登録簿のキーと同じ)。
  サブコマンド名(`worklog`)は受け付けない。1 つのツールが複数のサブコマンドを名乗るので、サブコマンド単位で
  入れ外しすると登録簿の単位と合わなくなるため
- 登録されていない名前を叩いたら、リポジトリの `cct.json` からその名前を名乗るツールを探し、
  `cct install <そのフォルダ名>`(例: `cct worklog` なら `cct install claude-worklog`)を案内して非 0 で終わる。
  探すのは案内の文言を作るためだけで、未登録のツールへ振り分けはしない

### マニフェスト

各ツールのフォルダに `cct.json` を置き、`cct` に何を名乗るかを宣言する。

```json
{
  "commands": { "swap": "swap.js", "guard": "account-guard.js" },
  "hooks": "hooks-snippet.json"
}
```

(account-guard の例。1 つのツールが複数のサブコマンドを名乗ってよい)

- `commands` はサブコマンド名からエントリスクリプト(ツールのフォルダからの相対パス)への対応
- `hooks` は後で入れるフック登録(下の「将来: フックの登録」)が読むファイル。PR A / PR B では読まず、検証もしない(フック登録の PR で使う)
- `cct.json` を置かないツールは `cct` から見えないだけで、単体ではこれまでどおり動く

`cct install`(ツール名の指定なし)がリポジトリ直下のフォルダを走査して `cct.json` を探し、見つけたツールを登録簿に載せる。
振り分けは登録簿に載ったツールのフォルダだけを読む(下の「インストーラ」)。ツールの一覧を `cct` のコードに
書かないのは、ツールを足すたびに `cct` を直す必要をなくすため。

### 対象のツール

今回 `cct.json` を置くのは、いま短縮ラッパーを持っているものに限る。

| サブコマンド | ツール | エントリ |
|---|---|---|
| `swap` | account-guard | `swap.js` |
| `guard` | account-guard | `account-guard.js` |
| `worklog` | claude-worklog | `worklog.js` |
| `shutdown-after` | shutdown-after | `cli.js` |

- **`guard` は名前を変えない**。account-guard は「コマンド文字列に `guard`(または `account-guard`)と `unlock` が
  単語として両方ある」ことで Claude からの解除を止めている(`account-guard.js` の該当判定)。
  `cct guard unlock` なら両方の語が残るので今のまま止まるが、サブコマンドを別の名前(例: `cct ag unlock`)に
  すると遮断をすり抜ける。名前を変えるなら判定も同じ PR で直す。解除はこれまでどおりユーザーが
  `! cct guard unlock` で打つ(`!` のコマンドはフックを通らない)
- 別名(例: `cct.json` に `"ag": "account-guard.js"` を足して `cct ag unlock`)による迂回は、下の「脅威モデル」の
  対象外として扱う。account-guard の解除判定は変えない
- 対象外: usage-tracker(`analyze.js`・`guard.js`・`transcript/*.js` は `node` で直接叩く運用で、ラッパーが無い)、
  claude-window-keeper(PowerShell のスクリプトで、`cct` は node のエントリしか起動しない)、
  claude-statusline(Claude Code が起動するもので、人が叩くコマンドが無い)。必要になったら `cct.json` を足す

### 振り分け

`cct.js` はエントリスクリプトを **子プロセス**(`node <エントリ> 引数...`)で起動し、終了コードを
そのまま返す。stdin / stdout / stderr は引き継ぐ。

- 同じプロセスで `require` しないのは、各ツールが「自分がメインのモジュールである」前提で
  `process.argv`・終了コード・カレントディレクトリを扱っているから。`require` だとその前提が崩れる
- 代償は node の起動 1 回分(数十ミリ秒)。人が叩くコマンドなので問題にならない
- フックは `cct` を経由しない。フックは呼ばれる回数が多く、起動 1 回分の遅れが積み上がるため。
  フックの登録先はこれまでどおり各ツールのスクリプトを直接指す
- Ctrl+C は子プロセスにも届くので、`cct.js` 側は SIGINT で先に死なず、子の終了を待ってその終了コードを返す。
  ただし `cct.cmd` 経由(cmd / PowerShell)では、cmd が「バッチ ジョブを終了しますか (Y/N)?」を出し、Y と答えると
  呼び出し元に見える終了コードは cmd のものになる。これは `.cmd` という入口の制約として受け入れる。
  Git Bash の `cct` も、Windows では `exec` が node へ本当には置き換わらず、bash が子を起動して待つ形になる
  (mintty 上でのネイティブのコンソールプログラムの Ctrl+C の扱いも環境で変わる)。どちらの入口でも、
  Ctrl+C の後の終了コードは実測してから README に書き、保証しない場合はそう書く
  - 実装後の実測(2026-12-02、`cct/README.md`): どちらの入口も node を直接起動したときと同じ値になった
    (PowerShell から `cct.cmd` で -1073741510、mintty の Git Bash から `cct` で 130)。`cct.cmd` の node の行を
    `(goto) 2>nul & node ...` にした(実行中の `cct.cmd` を install / uninstall が書き換えても cmd が続きを読み直さないため)
    結果、バッチの文脈が先に消えるので Y/N の質問も出なくなり、上の「`.cmd` の制約」は当たらなくなった

### 脅威モデル

cct が安全の前提に触れるのは、account-guard の解除の遮断と、Claude Code の allow ルールの 2 つ。
判定の基準は次の 2 つで、新しい経路はこの基準で振り分ける。

- **対象内**: Claude が普段の作業の流れで(誰も何かを書き換えていないのに)、承認なしに危険な操作へ届くこと。
  そして、**事故**(登録簿が古い・壊れている、リポジトリを動かした、余計なフォルダが残っている)のせいで、
  allow のもとで意図しないスクリプトが走ること
- **対象外**: Claude が**意図して**コードや設定を書き換え、仕組みを外すこと。書き換える場所がリポジトリの中か外か
  (登録簿・入口・`cct.json`・ツールのソース)は問わない。account-guard 自身も同じ前提に立っていて、
  歯止めは `!` との経路の分離に置き、ソースやラッパーを書き換えれば外せることは限界として受け入れている

| 経路 | 扱い |
|---|---|
| `cct guard unlock` を Claude が打つ | 対象内。今の判定(`guard` と `unlock` の 2 語)で止まる。`guard` は改名しない |
| `cct swap` / `cct guard` が自動で走る | 対象内。allow に入れない(下の「権限ルールが当たらなくなる」) |
| 登録簿が古い・壊れていて、allow の当たるサブコマンドが別のスクリプトへ向く | 対象内(事故)。振り分け先を登録簿の実パスから引かず、食い違いは止める(下の「インストーラ」の登録簿) |
| 古いコピーのフォルダなど、余計な `cct.json` が同じ名前を名乗る | 対象内(事故)。登録簿に名前のあるツールのフォルダだけを読み、名前が重なったら振り分けずに止める |
| 登録簿・入口・`cct.json` に別名や別の参照先を意図して書く(例: `cct ag unlock`) | 対象外。ツールのソースを書き換えるのと同じ種類 |
| フックの登録で `settings.json` を書き換える | 将来の PR。ユーザーが `!` で打つ前提(下の「将来: フックの登録」) |

account-guard の解除判定に「`cct` と `unlock` の 2 語」を足す案は採らない。スキルが Claude 自身の実行で
`cct worklog add --summary "...unlock..."` を叩くと、要約に語が入っただけで記録が止まり、`!` に逃がす道も無い。
対象外の経路を塞ぐために、普段の経路を壊すことになる。

## インストーラ

最初の 1 回はリポジトリから直接叩く。

```sh
node <リポジトリ>/cct/cct.js install
```

これで次のものができる。

1. **入口の 2 ファイル**を `~/.local/bin` に置く
   - `cct`(Git Bash 用、拡張子なし): 1 行目は必ず `#!/bin/sh`(拡張子の無いファイルは、先頭が `#!` でないと
     Git Bash が実行できるものとして扱わない。既存の `claude-worklog/bin/worklog` と同じ形)。印のコメントは 2 行目以降に置き、
     本体は `exec node "<リポジトリ>/cct/cct.js" "$@"`
   - `cct.cmd`(cmd / PowerShell 用): 先頭に `@echo off`、本体は `node "<リポジトリ>\cct\cct.js" %*`
     (既存の `swap.cmd`・`guard.cmd` と同じ形。`@echo off` が無いと、下の印のコメント行が実行のたびに出力へ混ざる)。コメントは ASCII だけにする
     (cmd は `.cmd` を CP932 で読むので、日本語が入ると構文エラーになる)。引数は cmd の `%*` を通るので、
     `%`・`^`・`&`・`!` を含む引数は cmd の解釈で変わりうる。これは `.cmd` の入口の制約として README に書き、
     そうした引数は Git Bash 側から渡す(Claude Code の `!` と Bash ツールはこちらを通る)
   - どちらにも cct が生成したことを示す印(固定のコメント行)を入れる。上書きと削除の判定に使う
   - どちらも node を起動する前に `cct.js` があるかを確かめ、無ければ「リポジトリを動かしたか消した。新しい場所で
     `node <リポジトリ>/cct/cct.js install` を叩き直す」と出して非 0 で終わる(リポジトリを動かすと `cct.js` 自体が
     起動できず、`cct.js` が出す案内に届かないため。`.cmd` 側の文言は ASCII にする)
   - 両方要るのは、Claude Code の `!` を Git Bash が解釈し、`.cmd` を拾わないため
   - 中身はインストーラが実パスを埋めて生成する。リポジトリには実パスを持ったファイルを置かない
     (公開リポジトリに手元のパスを残さないため)
2. **登録簿** `~/.cct/installed.json` を書く

```json
{
  "version": 1,
  "repo": "C:/path/to/claude-code-tools",
  "shims": ["C:/Users/<ユーザー>/.local/bin/cct", "C:/Users/<ユーザー>/.local/bin/cct.cmd"],
  "tools": {
    "account-guard": { "path": "C:/path/to/claude-code-tools/account-guard", "commands": { "swap": "swap.js", "guard": "account-guard.js" } },
    "claude-worklog": { "path": "C:/path/to/claude-code-tools/claude-worklog", "commands": { "worklog": "worklog.js" } }
  }
}
```

- 登録簿の役割は「どのツールを入れたか」(ツールのフォルダ名の一覧)と、`cct list` の表示・`uninstall` のための記録に限る。
  **振り分け先は登録簿の実パスから引かない**。`cct.js` は、自分が置かれたリポジトリ(`cct.js` の場所の 1 つ上)の中で、
  登録簿に名前のあるツールのフォルダの `cct.json` だけを読み、そこからエントリを解決する
  - 実パスを登録簿から引くと、登録簿が古いとき(リポジトリを動かした後に古いコピーが残っている、など)に、
    `Bash(cct worklog add *)` のようなサブコマンド単位の allow のもとで古いスクリプトが承認なしに走る。
    リポジトリの `cct.json` から引けば、振り分け先は登録簿でなくリポジトリの作業ツリーで決まる。
    作業ツリーなので、未マージのブランチをチェックアウトしている間はそのブランチのコードが allow のもとで走る。
    これはスクリプトのパスに当てた allow でも同じで、cct で新しく増える性質ではない
  - 登録簿に名前の無いフォルダは、`cct.json` があっても読まない(古いコピーや作業用のフォルダを拾わないため)
  - 振り分けのたびに、読んだ `cct.json` の間で名前が重なっていないかを確かめ、重なっていたら振り分けずに止める。
    重複の検査を `install` だけに置くと、`install` の後に足したツールの重複を見逃す
  - 登録簿の実パスと `cct.json` から解決した実パスが食い違ったら(リポジトリを動かした、登録簿が壊れた)、
    振り分けずに `cct install` の打ち直しを案内して非 0 で終わる
- 置き場所を `~/.claude` にしないのは、そこが Claude Code の設定ディレクトリだから。
  `CLAUDE_CONFIG_DIR` でアカウントごとに分けると `~/.claude` が複数になるが、`cct` はアカウントでなく
  ユーザーに 1 つでよい
- リポジトリの外に置くのは、実パスを公開リポジトリに入れないため
- リポジトリを動かしたら、新しい場所で `node <新しい場所>/cct/cct.js install` を叩き直す。
  入口の 2 ファイルと登録簿が新しいパスで上書きされる
- `install` はツールを指定した場合(`cct install claude-worklog`)でも、毎回 `repo` を自分の場所から求め直し、
  **登録済みの全ツールの実パスを書き直す**。指定したツールは追加するだけで、他のツールを外したり古いパスのまま
  残したりしない(リポジトリを動かした後に一部だけ入れ直すと、残りが食い違いで止まるのを防ぐため)

### 繰り返し叩いてよい

`cct install` は何度叩いても同じ結果になるようにする。既に入口があれば中身を比べ、同じなら触らない。
違えば(リポジトリを動かした場合など)上書きし、何を変えたかを表示する。ただし上書きするのは、既存の
ファイルに cct の印がある場合だけ。印が無ければ、同名の別のファイルとみなして上書きせずに止まる。
`shims` に記録するのも cct が置いたファイルだけにする。`uninstall` も `shims` を信じ切らず、消す直前に
各ファイルの印を確かめ、印の無いものは消さずに報告する(登録簿は壊れたり手で書き換えられたりしうるため)。`~/.local/bin` が PATH に
無ければ、置いたうえで PATH に足す方法を案内する(PATH はインストーラからは書き換えない。
シェルの設定ファイルや環境変数の編集はユーザーの環境ごとに違い、壊したときの影響が大きいため)。

## 将来: フックの登録

いまは各ツールの `hooks-snippet.json` を見て、ユーザーが `~/.claude/settings.json` に手で写している。
スニペットの中のパスは作者の環境の絶対パスのままなので、写すときに書き換えも要る。
これを `cct install --hooks` で肩代わりする。

- 書き込む前に `settings.json` のバックアップを取り、追記する差分を表示してから書く
- 同じフックが既にあれば足さない(コマンドのパスで判定する)
- 足したものは登録簿に記録し、`cct uninstall` では **自分が足したものだけ** を外す。
  ユーザーが手で足したフックには触らない
- Claude Code から `cct install --hooks` を叩かせない。ユーザーが `!` で打つ。auto モードの classifier は
  `settings.json` の編集をブロックするし、権限の変更は本人が見て決めるべきものだから

フックの登録は今回の 2 本の PR に含めない(下の「PR の分け方」)。usage-tracker の `install.ps1`
(配置済みの `statusline.js` に収集処理を追記する独自のインストーラ)も、そのときに `cct install` へ
寄せるかを決める。今は別のまま残す。

## README の約束の書き換え

README の冒頭は「各ツールは独立して動作し、ツール間で共有するコードはありません」と書いている。
`cct` はツールを読み込むので、字面どおりには成り立たなくなる。守りたかったのは「1 つのツールだけを
取り出しても動く」ことなので、それが伝わるように改める。

> コマンドは `cct <ツール>` で呼びます。`cct` は各ツールのマニフェスト(`cct.json`)に従って起動するだけで、
> ツールは `cct` のコードを読み込みません。`cct` を入れずに使いたいツールだけを取り出す場合は、
> `node <ツール>/<スクリプト>` で直接起動できます。

依存の向きは `cct` → 各ツールの一方向に限る。ツールから `cct` を `require` しない。

## PR の分け方

### PR A: cct 本体

- `cct/cct.js`(振り分け・`install`・`uninstall`・`list`・`help`)とテスト。テストは偽の HOME で動かし、少なくとも次を確かめる
  - 振り分けで引数(日本語・空白・引用符を含む)がそのまま届き、子の終了コードがそのまま返る
  - `installed.json` が無い・壊れている・登録の無い名前、のそれぞれで案内つきの非 0 になる
  - `install` を 2 回叩いても結果が変わらない。リポジトリの場所を変えて叩き直すと入口と登録簿が新しいパスになる
  - 予約語やツール間で重なる名前を名乗るマニフェストを拒否する。`install` の後に重なる `cct.json` を足しても、振り分けの時点で止まる
  - 登録簿に名前の無いフォルダの `cct.json` は、同じ名前を名乗っていても振り分けに使われない
  - リポジトリを動かして `cct install <1 ツール>` だけを叩いても、他の登録済みツールの実パスも書き直される
  - `install` / `uninstall` はフォルダ名を受け付け、サブコマンド名を渡すと案内つきで拒否する。未登録の `cct worklog` は
    `cct install claude-worklog` を案内する
  - 生成した `cct` の 1 行目が `#!/bin/sh` で、Git Bash から実行できる。`cct.js` を消した状態で両方の入口を叩くと、
    node の生のエラーでなく打ち直しの案内が出る
  - `uninstall` は自分が置いた入口と登録簿だけを消す。印の無い同名のファイルがあれば `install` は上書きせずに止まる
  - 生成した `cct.cmd` と `cct` を実際に通して、日本語・空白・引用符を含む引数が届くことを確かめる
    (`cct.js` を直接叩くテストだけだと、入口の層の化けを見逃す)。`%`・`^`・`&`・`!` は `.cmd` 経由では保証しない
  - `uninstall` は登録簿の `shims` に印の無いファイルが載っていても消さない
  - 登録簿のツールの実パスを別の場所に書き換えても、振り分け先は変わらない(リポジトリの `cct.json` から解決し、
    食い違いは案内つきの非 0 になる)。登録簿から引く実装に戻すとこのテストが落ちることを確かめる
  - `cct guard unlock` が account-guard の今の解除判定で止まる(判定のテストに 1 件足す。account-guard.js 自体は変えない)
  - Ctrl+C の後の終了コードを、`cct` と `cct.cmd` の両方の入口で実測して記録する(自動テストにしにくければ手順として残す)
- 各ツールの `cct.json`(上の「対象のツール」の 4 つ)
- README の冒頭の約束の書き換え、`cct` の行をツール一覧に足す
- 既存のラッパー・スキル・各ツールの README には触らない

マージ後は `worklog` と `cct worklog` の両方が動く状態になる。ここで数日使って入口の不具合を出し切る。

### PR B: 移行

- claude-worklog のスキル(wrap / finish / handoff)の worklog 呼び出しを `cct worklog ...` に書き換える(分岐は入れない)。
  スキルは素の `worklog` でなく `node <作者の環境の絶対パス>/claude-worklog/worklog.js add|handoff` を直接叩いている
  (wrap・finish の `add`、handoff の `handoff` と事前実行の `` !`...` ``)。これを置き換えると、公開しているスキルから
  手元の実パスも消える。本文中の `worklog list --verbose` などの言及も合わせて直す
- `worklog.js` の案内文(「全文は worklog list --verbose で確認できる」、使い方の表示など)を `cct worklog` に合わせる
- 単体ラッパー(`account-guard/swap.cmd`・`guard.cmd`、`claude-worklog/bin/`、`shutdown-after/shutdown-after`・`.cmd`)を消す。
  ラッパーを前提にした案内は全部 `cct swap` / `cct guard` に直す。account-guard の拒否メッセージは、アカウントが
  合わないときに「`swap <name>` で切り替える」「`swap` が見つからなければ README のセットアップ(`swap.cmd` を PATH に)」と
  案内しているので、ここを直し漏らすと、止められた直後に打てる次の手が無くなる。対象は次のとおり
  - `account-guard.js`: `guard unlock` の案内、`swap` の案内(`swapCwdNote`・`swap.cmd` の設置を促す一文・`swap <name>` / `swap save` の手順)
  - `account-guard.js`・`swap.js` のコメントで `swap.cmd` の配置を前提にした説明
  - account-guard の README(`guard unlock` 9 か所と `swap.cmd` の節)
  - `docs/account-separation.md`(`guard unlock` と swap の手順)
  - `shutdown-after/cli.js`: `shutdown-after status` / `cancel` / `forget` を案内している箇所(予約を確かめる・取り消す手順。
    ここが古いままだと、シャットダウンの予約を止めたい場面で打てないコマンドを案内することになる)
  - 漏れを防ぐため、PR B の最後に `guard unlock`・`swap`・`swap.cmd`・`worklog`・`shutdown-after` をリポジトリ全体で grep し、残りを 1 件ずつ判定する
  - **止められた直後の案内には、直接起動も併記する**。拒否メッセージは `cct swap <name>` を主に示し、次の行に
    `node "<swap.js の実パス>" <name>` を添える(実パスは `account-guard.js` が自分の場所から組み立てる)。
    cct を入れずに account-guard だけを取り出した人が、止められて次の手を失わないようにするため。
    入口を 2 通りに戻すのではなく、README の「退避路は `node` での直接起動」と同じものを、行き詰まる場面に限って出す。
    `worklog.js` の「`worklog list --all` で確認する」のような参考の案内は `cct worklog` だけでよい
- 各ツールの README の導入手順を `cct install` に書き換え、退避路として `node` での直接起動を 1 行添える。
  account-guard の README は `swap.cmd` の説明がまとまった量あるので、そこを `cct swap` に置き換える
- `docs/shutdown-after.md` 末尾の「関連: 自作コマンドの入口 `cct`」を、この文書へのリンクに差し替える
  (shutdown-after の次の作業が同じファイルを触りうるので、この PR では触らない)。
  PR B のときにあちらの作業の状態を見て、終わっていれば差し替え、続いていればあちらの PR に差し替えを頼む。
  それまでの間、あちらの「既存の `swap.cmd` などはそのまま残す」はこの文書の決定と食い違うが、この文書を正とする

### その後(別 PR)

- フックの登録(`cct install --hooks`)
- 移行期間の終わりに、`~/.local/bin` などへ複製したラッパーを消す(リポジトリの変更ではなく手元の作業)

## 移行手順(手元)

1. PR A をマージし、`node <リポジトリ>/cct/cct.js install` を叩く
2. `cct list` で 3 ツールが実パスつきで出ること、`cct worklog list` と `worklog list` が同じ結果になることを確かめる
3. PR B をマージする。スキルが `cct worklog` を呼ぶようになる。shutdown-after のフォルダを PATH に入れていれば
   **同時に外し**、以後は `! cct shutdown-after status` を使う。PATH はリポジトリのフォルダを直接指していて、PR B でそこの
   ラッパーが消えるため、マージした時点で `! shutdown-after` は使えなくなる。account-guard のフォルダを PATH に
   入れている場合も同じで(`swap.cmd`・`guard.cmd` が消える)、PATH から外して `cct swap` / `! cct guard unlock` に切り替える。
   あわせて `/permissions` で、スキルが使うサブコマンドだけを足す(下の「権限ルールが当たらなくなる」)。
   スクリプトのパスに当てた allow(`Bash(node <リポジトリ>/claude-worklog/worklog.js *)` など)があれば、スキルが叩かなくなるので外してよい
4. `/wrap` を 1 回通し、承認を求められずに記録が入ることを確かめる
5. 移行期間(数日)の後、`~/.local/bin` などへ複製したラッパー(`worklog`・`worklog.cmd`、`swap.cmd` など)を消す。
   複製はスクリプトを直接指しているので、PR B の後も移行期間中は動き続ける。
   Claude Code のメモリや CLAUDE.md に `swap <name>`・`worklog list` のような旧い呼び方が残っていれば、同じときに直す

## 決定: 入口は cct の 1 通りにする(2026-12-02)

リポジトリ内の単体ラッパー(`account-guard/swap.cmd`・`guard.cmd`、`claude-worklog/bin/worklog`・`worklog.cmd`、
`shutdown-after/shutdown-after`・`shutdown-after.cmd`)は PR B で消す。スキルも `cct worklog` だけを書き、
「`cct` が無ければ `worklog`」のような分岐は入れない。

- 入口を複数許すなら、まとめる意味がない。案内も「cct の場合」「単体の場合」の 2 通りを書き続けることになる
- 単体で動くかどうかを決めているのはラッパーでなくスクリプト本体。`node <場所>/claude-worklog/worklog.js list`
  は `cct` が無くても動くので、ラッパーを消して失うのは短く打てることだけ。1 ツールだけ取り出して使う道は残る
- フックは `cct` を通らずスクリプトを直接呼ぶので、`cct` が壊れても自動で動く部分(記録・保護)は止まらない。
  止まるのは手で打つコマンドとスキルで、その退避路として `node <場所>/<ツール>/<スクリプト>` を README に書く
- `docs/shutdown-after.md` に書いた「既存の `swap.cmd` などはそのまま残し、単体で取り出す人に影響させない」は
  これで覆す。取り出す人への影響はスクリプトの直接起動で吸収できると判断した

### 必須にして起きうる問題と対策

- **権限ルールが当たらなくなる**: allow をスクリプトのパス(`Bash(node <リポジトリ>/claude-worklog/worklog.js *)`)や
  旧いコマンド名(`PowerShell(worklog list *)`)で書いていると、`cct worklog ...` には当たらない。移行するとスキルが叩くたびに承認を求められる。
  PR B のマージ時に、スキルが使うものだけを Bash と PowerShell の両方に足す:
  `cct worklog add *`・`cct worklog handoff`・`cct worklog handoff *`・`cct worklog list`・`cct worklog list *`
  (引数なしと引数ありを別の行にする。`handoff*` のように空白を省くと、将来 `handoff` で始まる別のサブコマンド
  (例えば仮に `handoff-clear`。今の worklog には無い)が足されたときに、それにも当たってしまう)。
  `cct worklog *` とまとめると、記録を動かす
  `move --all --force` のような書き換え系まで承認なしで通る(スキルが使わないものまで広げる理由が無い)。**`Bash(cct *)` で一括に許すのはもっと悪い**。`cct swap` まで素通りになり、マシン全体の
  認証を入れ替えるコマンドが自動で走りうる。`cct swap` と `cct guard` は allow に入れない。入口を 1 つにすると
  権限の粒度が粗くなりやすいので、ルールはサブコマンド単位で書く。サブコマンド単位の allow が意味を持つのは、
  振り分け先を登録簿でなくリポジトリの `cct.json` から引くから(上の「脅威モデル」と「インストーラ」の登録簿)。settings.json は Claude Code からは
  編集できない(auto モードの classifier がブロックする)ので、ユーザーが `/permissions` で足す
- **1 か所の故障で手打ちのコマンドが全部止まる**: `cct.js` か `installed.json` が壊れると、手打ちのコマンドと
  スキル(wrap / finish / handoff)が止まる。フックは `cct` を通らないので記録と保護は止まらない。
  エラーには `cct install` の打ち直しと、`node` での直接起動を案内する
- **終了コード・stdin・Ctrl+C の受け渡し**: スキルは worklog の成否を終了コードで見るので、子の終了コードを
  そのまま返すことをテストで固定する
- **日本語の引数と node の選び方**: 子プロセスはシェルを通さず引数を配列で渡す(cmd の CP932 で化ける経路を作らない)。
  子の node は PATH から探し直さず `process.execPath` を使う。これで保証するのは「`cct.js` と子が同じ node で動く」
  ことだけ。入口(`cct` / `cct.cmd`)が起動する最初の node は PATH で決まるので、Node のバージョン管理ツールを
  切り替える前から開いているセッションなど、古い PATH を持つ環境では `cct.js` も子も古い node で動く。
  これは cct では解決しない(その環境の PATH を直すか開き直す)
