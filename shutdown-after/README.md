# shutdown-after

Claude Code に長い作業を任せて離席するとき、予約しておくと **全セッションの作業が終わったところで PC をシャットダウンする**。

> **現在は試験モード。** 条件がそろっても `~/.shutdown-after/log.jsonl` に `would-fire` を記録するだけで、電源は操作しない。
> 判定の理由が想定どおりかを普段の作業で確かめてから、実行(PR 2)を足す。設計の経緯と全体の計画は
> [docs/shutdown-after.md](../docs/shutdown-after.md)。

## 仕組み

フックが各セッションの状態(作業中・待機・上限待ち)を `~/.shutdown-after/` に記録し、予約中に Stop が来たら発動の条件を判定する。
発動するのは次をすべて満たしたときだけ。1 つでも外れたら落とさない。

1. 予約があり、期限内である(既定 12 時間、最大 24 時間)
2. その Stop に背景の作業(`background_tasks` / `session_crons`)が残っていない
3. ほかのセッションがすべて待機中である(作業中・上限待ち・記録が読めないものが 1 つでもあれば発動しない)
4. 予約後に作業したセッションが、すべて完了の合図を出している

**完了の合図**: Claude が質問して止まったときも Stop は来るので、完了と区別するために確認を 1 往復はさむ。
予約中の最初の Stop で `decision: "block"` を返して「完了しているなら `SHUTDOWN-AFTER: DONE` とだけ返す。入力が必要なら質問する」と頼み、
次の Stop の応答が前後の空白を除いてこの文字列と完全に一致したときだけ合図ありとする。こちらから確認を求めた直後の応答しか数えない。

予約はユーザーしか通れない経路(端末と `!` コマンド)に限る。プロンプトの文字列で予約を検知すると、別セッションからのメッセージや定時タスクでも予約されうるため。

## インストール

1. このフォルダを `PATH` に入れる。cmd / PowerShell は `shutdown-after.cmd`、Git Bash(Claude Code の `!` コマンド)は拡張子なしの `shutdown-after` が使われる
2. [hooks-snippet.json](hooks-snippet.json) の 4 つのフック(`UserPromptSubmit` / `Stop` / `StopFailure` / `SessionEnd`)を `~/.claude/settings.json` の `hooks` にマージする。既存の配列には要素として追加する。
   `CLAUDE_CONFIG_DIR` で設定ディレクトリを分けている場合は、それぞれの `settings.json` に入れる(状態は `~/.shutdown-after/` に集まるので、インスタンスをまたいで全セッションを見られる)
3. **`command` のパスは自分の置き場所に書き換える。** パスを誤るとフックが黙って失敗し、セッションが記録されない。
   予約中にほかのセッションの作業を見落として落とす方向の失敗になるので、`shutdown-after status` にセッションが出ることを確かめる

```console
$ shutdown-after status
予約: なし
セッション: 2 件
  0f3c...  busy  1 分前
  9a41...  idle  12 分前
状態ファイル: C:\Users\you\.shutdown-after
```

## コマンド

| コマンド | 内容 |
| --- | --- |
| `shutdown-after [--hours N]` | 予約する(既に予約があれば期限を更新)。`N` は 0 より大きく 24 以下、既定 12 |
| `shutdown-after cancel` | 予約を取り消す |
| `shutdown-after status` | 予約・セッションの一覧・直近の Stop の判定とその理由を表示する |
| `shutdown-after forget <session_id>` | 異常終了して `busy` のまま残ったセッションの記録を消す |

Claude Code の中からは `! shutdown-after` で打つ。

## 状態ファイル(`~/.shutdown-after/`)

| ファイル | 中身 |
| --- | --- |
| `armed.json` | 予約時刻・期限・電源操作の種類。発動した時点で消す |
| `sessions/<session_id>.json` | `busy` / `idle` / `paused`、最後の Stop の時刻、確認の往復の段階(`none` / `requested` / `answered`)と合図の有無 |
| `log.jsonl` | 全フックの判定と理由。応答の本文は残さない。1 MB を超えたら `log.jsonl.1` に回す |

`log.jsonl` の `reasons` が「なぜ発動した/しなかったか」。主なもの:

| 理由 | 意味 |
| --- | --- |
| `not-armed` / `arm-expired` / `arm-invalid` | 予約なし / 期限切れ / 予約ファイルが壊れている |
| `background-tasks` / `session-crons` | 背景の作業が残っている。`-missing` は入力に欄が無かった(安全側に、残っているとみなす) |
| `confirm-requested` | 完了の確認を求めた(Claude に `block` を返した) |
| `no-signal` / `already-answered` | 確認への応答が合図でなかった / 確認の応答の後にもう一度 Stop が来た(合図は古いので使わない) |
| `other-busy:<id>` / `other-paused:<id>` / `other-unreadable:<id>` / `other-unsignaled:<id>` | ほかのセッションが止めている |
| `all-conditions-met` | 発動した(試験モードでは直後に `would-fire` を記録) |

## 設計上の判断

- **判定は純粋な関数に集める。** `decide.js` はファイルも時計も触らない。`hook.js` は「状態を読む → `decide` → 結果を書く」だけ
- **迷ったら落とさない。** 例外・壊れた状態ファイル・欠けた入力・おかしな時刻(予約時刻より前の現在時刻など)はすべて「発動しない」に倒す。
  列挙したのに読めないセッションの記録は、`SessionEnd` との競合で消えた可能性があっても `unreadable` として発動を止める
- **予約の消費は rename で 1 回だけ。** 複数のフックが同時に発動を判定しても、`armed.json` の rename に成功した 1 つしか発動しない。
  判定に使った予約と中身が違えば(判定の間に予約し直された)戻して発動しない
- **電源操作は `power.js` だけ。** ほかのファイルに電源操作のコマンドやプロセス起動が現れたら `test/structure.test.js` が失敗する
- **異常終了したセッションは `busy` のまま残り、発動を止め続ける。** 誤って落とすより落ちない方を選ぶ。`status` で見つけて `forget` で消す
- フックは何も出力しない(確認の `block` だけが例外)ので、毎回のセッションに入るトークンは増えない

## テスト

```console
$ node test/run.js            # 全部(1 分弱)
$ node test/run.js decide     # 名前の一部で絞る
$ node test/mutate.js         # 変異テスト(数分。判定を変えたら手で回す)
```

| ファイル | 内容 |
| --- | --- |
| `decide.test.js` | 発動条件の各要素の総当たり(約 6 万通り)を、実装とは別に書いた正解の式と突き合わせる |
| `invariants.test.js` | 複数セッションのイベント列を乱数で作り(`SEED` で再現)、イベントの履歴だけから組み立てた正解と規則を毎手検査する |
| `hook.test.js` | `hook.js` / `cli.js` を子プロセスで動かす端から端の確認。予約の消費を 8 プロセスで同時に叩く検査を含む |
| `fault.test.js` | 状態ファイルの読み書きの 1 回ごとに失敗(例外・強制終了・書き込み途中の中断)を差し込み、どこで失敗しても規則を破らないことを確かめる |
| `structure.test.js` | 電源操作が `power.js` の外に現れないこと |
| `mutate.js` | 判定の条件を 1 つずつ外した版を作り、すべてテストで検出されることを確かめる |

## 制約

- Windows のみ(電源操作を足す PR 2 以降。試験モードの判定自体は OS に依存しない)
- 電源が落ちると Remote Control・SSH などの外部からのアクセスもすべて切れる。離れた場所から作業を続けたい日は予約しない
- Claude の早すぎる完了判断は完全には防げない(PR 2 で猶予中の通知と取り消しを足す)

## アンインストール

`settings.json` から 4 つのフックを外し、`~/.shutdown-after/` を消す。

## ライセンス

[LICENSE](LICENSE)
