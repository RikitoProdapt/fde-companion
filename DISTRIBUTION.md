# FDE Traning Companion：導入手順

## 必要環境

- Windows 64bit、ChromeまたはEdge
- Node.js 24以降（npmを含む）
- Python（`python`コマンドが使えること。音声認識用のPython 3.12はセットアップ時にuvが準備）
- サブスク接続の場合はChatGPTアカウントとCodexモデルへのアクセス、API接続の場合は自分のOpenAI APIキー
- 初回ダウンロードとAI利用のためのインターネット接続

既定では質問はGPT-6.1 Sol／Medium、翻訳はGPT-6 Luna／Lowを使用します。接続方式・モデル・推論量は`.env`で指定できます。アカウントによって利用可否・利用上限が異なります。

## 初回だけ

ZIPを展開し、そのフォルダでPowerShellを開いて実行します。

```powershell
npm.cmd ci
npm.cmd install -g @openai/codex@0.171.0-alpha.13.2
codex login
npm.cmd run setup:speech
```

サブスク接続では`codex login`で自分のChatGPTアカウントにログインします。API接続ならCodexのインストールとログインの2行は不要です。代わりに`.env.example`を`.env`へコピーし、`FDE_AI_PROVIDER=openai`と`OPENAI_API_KEY`、利用するモデル名を設定します。Node.jsやPythonがない場合は先に導入してください。管理された会社PCでは、インストール・拡張機能・マイクの利用が制限される場合があります。

Chromeの`chrome://extensions`、またはEdgeの`edge://extensions`を開き、デベロッパーモードをオンにして「展開して読み込み」から付属の`extension`フォルダを選びます。以後、このフォルダを移動しないでください。

拡張は、対象Teamsタブを裏でも動かすために`debugger`権限を使います。取得中はブラウザ上部にデバッグ接続の通知が出ます。会議ボタンや音声設定は操作しません。停止・対象タブの変更・Companionとの切断で解除します。

## 起動

`Start.cmd`をダブルクリックし、ChromeまたはEdgeで http://127.0.0.1:4318 を開きます。終了するときは起動したコンソールでCtrl+Cを押します。

PCマイクで文字起こしする場合は、入力元でマイクを選び、ブラウザの使用許可に同意します。Teamsの字幕を使う場合は、Teamsに字幕が表示された状態で対象タブを選びます。マイク文字起こしとTeams共有画面の取得は併用できます。Teamsのマイク・スピーカー設定を変更する必要はありません。

## 保存・通信

- マイクの文字起こしはfaster-whisperでPC内処理します。認識モデルは初回セットアップで取得します。
- 翻訳・質問には各自が選んだCodexサブスク認証またはAPIキーを使い、字幕・質問・必要な共有画像をOpenAIへ送信します。API接続は従量課金です。
- 履歴・画像・英語ストックは`data`、音声認識環境は`.cache`に保存します。これらは初期配布物に含みません。
- 画像重複判定も共通の接続方式と質問モデルを使います。サブスク接続なら画像判定にAPIキーは不要です。APIキーの存在だけでAPI接続へ切り替わりません。
- 更新時はアプリのファイルを差し替え、既存の`data`・`.cache`・`.env`を残してください。起動中のサーバーは終了してから更新します。

Lunaだけを使う場合の`.env`例です。画像判定もLunaのサブスク枠で動きます。

```dotenv
FDE_AI_PROVIDER=codex
FDE_QUESTION_MODEL=gpt-6-luna
FDE_QUESTION_EFFORT=low
FDE_TRANSLATION_MODEL=gpt-6-luna
FDE_TRANSLATION_EFFORT=low
OPENAI_API_KEY=
```

画像判定だけ別に設定する場合は`FDE_SCREEN_DEDUP_PROVIDER`（`codex`／`openai`）、`FDE_SCREEN_DEDUP_MODEL`、`FDE_SCREEN_DEDUP_EFFORT`を指定します。方式・モデルを空にすると共通の方式・質問モデルを継承します。画像判定の推論量は既定で`low`です。サブスクでは質問・翻訳と同じアカウントの利用枠を消費します。

## 依存関係

Node.jsライブラリは`package.json`と`package-lock.json`で管理します。音声認識のセットアップは`scripts/setup-speech.mjs`に定義し、faster-whisper 1.2.1、av 16.0.1、small.enモデルを使用します。実行環境・ライブラリ・モデル・認証情報はZIPに同梱しません。
