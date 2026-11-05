# 離席中の長時間タスクと完了通知

長い作業を Claude Code に依頼して離席するときに、完了を知る方法・途中で止まったときに対処する方法の検討記録。
仕様は 2026-11-06 時点の公式ドキュメントで確認した。Claude Code の更新で変わりうるので、使う前に出典を見直すこと。

## 結論

- 完了後に PC を自動シャットダウンする案は見送り、**Remote Control でスマホに通知する**方式を採る
- Remote Control は改変不要。スマホから承認・質問への回答もできるので、「承認待ちで止まったまま帰ってくる」問題も解消する
- Team / Enterprise プランでは組織の Owner による有効化が必要(既定オフ)

## 検討した案

| 案 | 改変 | 主なリスク・制約 |
| --- | --- | --- |
| 完了後に自動シャットダウン | Stop フック + 宣言用フラグ | 暴発で未保存の作業を失う・外部からのアクセスが切れる |
| Remote Control で通知 | なし | Team/Enterprise は管理者の有効化が必要。記録が Anthropic のサーバーに保存される |
| フック + 外部通知サービス(ntfy.sh 等) | Stop / Notification フック | 公開サーバーではトピック名が合言葉になる。通知文に秘密を入れない |

### 自動シャットダウンを見送った理由

脆弱性(権限昇格や情報漏えい)は増えない。`shutdown` は一般ユーザー権限で元々実行でき、プロンプトインジェクションで直接打たせる攻撃はこの機能が無くても成立する。
問題は可用性で、暴発の経路が複数ある。

- 前回のフラグの消し忘れで、次のセッションの最初の応答で落ちる → フラグにセッション ID と有効期限を持たせる
- 並行する別セッションの応答終了で落ちる → セッション ID で照合する
- Claude が早すぎる「完了」判断をする → 猶予付き予約 + `shutdown /a` で取り消し
- 読み込んだ外部コンテンツの指示でフラグを作られる → PreToolUse フックでフラグのパスへの書き込みを拒否する
- `shutdown /s /t N` は N > 0 で `/f`(強制終了)が暗黙に付く。他のアプリの未保存の作業は失われる

防御を全部入れれば安全にできるが、通知だけで目的(離席中に完了を知る)は果たせるため、リスクゼロの方を採った。
なお `/finish` のような `disable-model-invocation: true` のスキルは Claude から呼べないので、自動化するなら別途対応が要る。`/wrap` のように Claude から呼べるスキルは、依頼文で明示すれば完了時に実行させられる。

## Remote Control の使い方

### 前提条件

- プラン: Pro / Max / Ultra / Team / Enterprise
- Team / Enterprise: Owner が claude.ai の管理画面(Claude Code 設定)で **Remote Control** をオンにする。Enterprise でカスタムロールを使う場合は「cloud sessions」と「Claude Code remote control」の権限が要る
- 認証: claude.ai ログイン必須。API キー(`ANTHROPIC_API_KEY` 等)・`claude setup-token` の長期トークンは不可
- Bedrock / Vertex / Foundry、`ANTHROPIC_BASE_URL` が api.anthropic.com 以外、ZDR / HIPAA 構成の組織は不可
- 環境変数 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` / `DISABLE_GROWTHBOOK` があると不可
- 接続中はセッションの記録(メッセージ・応答・ツールの動き)が Anthropic のサーバーに保存される。コードの実行とファイルアクセスはローカルのまま。扱いに制約のあるデータを含む作業では考慮する

### 一度だけやる準備

1. スマホに Claude 公式アプリ(iOS / Android)を入れ、PC と同じアカウント・組織でサインインする。`/mobile` でストアへの QR コードが出る
2. スマホ側で通知を許可する
3. PC の `/config` で次をオンにする
   - **Push when actions required**: 権限承認・質問(AskUserQuestion)のとき通知
   - **Push when Claude decides**: 完了など、Claude の判断で通知
4. `/config` に **No mobile registered** と出たら、スマホでアプリを一度開く

### 離席時の手順

1. 既存のセッションなら `/remote-control`(短縮 `/rc`)。会話を引き継いだまま接続し、ターミナルに `/rc active` と出る。新しく起動するなら `claude --rc "作業名"`
2. スマホのアプリの **Code** タブに、緑の点付きでセッションが出ることを確認する
3. 依頼文に「終わったら /wrap で記録して、スマホに通知して」のように明記して離席する

毎回自動で接続したいなら `/config` の **Enable Remote Control for all sessions**(settings.json では `remoteControlAtStartup`)。

### 離席中にできること

- 権限プロンプトと AskUserQuestion は答えるまで開いたまま待つ。通知を受けてスマホから承認・回答できる
- リモートから選べる権限モードは Manual / Accept edits / Plan / Auto(Bypass permissions は不可)
- 単に次の指示を待つだけの状態(idle)で通知されるかは記載なし。依頼文で通知を明示するのが確実

### 注意点

- ターミナルに入力中か、ターミナルにフォーカスがあると通知はスキップされる。離席時は別のウィンドウを前面にしておく
- スリープや通信断から戻れば自動で再接続する。ネットワークが約 30 分つながらないと `/remote-control` で接続し直す必要がある
- ターミナルを閉じる・プロセスを終了するとオフラインになる。再開は `claude --continue`
- 一部のコマンド(`/plugin`, `/resume` など)はスマホから使えない
- Windows 固有の制約は記載なし

### 初回の動作確認

本番前に、`/rc` で接続 → 別のウィンドウを前面に → 承認が必要な操作を含む短い作業を依頼し、通知が届くか・スマホから承認できるかを確かめる。

## 出典

- https://code.claude.com/docs/en/remote-control.md
- https://code.claude.com/docs/en/mobile.md
- https://code.claude.com/docs/en/settings-reference
