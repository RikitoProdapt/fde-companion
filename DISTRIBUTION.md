# FDE Traning Companion：導入手順

## 必要環境

- Windows 64bit、ChromeまたはEdge
- Node.js 24以降（npmを含む）
- Python（`python`コマンドが使えること。音声認識用のPython 3.12はセットアップ時にuvが準備）
- ChatGPTアカウントと、このアプリが使用するCodexモデルへのアクセス
- 初回ダウンロードとAI利用のためのインターネット接続

質問はGPT-6.1 Sol／Medium、翻訳はGPT-6 Luna／Lowを使用します。アカウントによって利用可否・利用上限が異なります。

## 初回だけ

ZIPを展開し、そのフォルダでPowerShellを開いて実行します。

```powershell
npm.cmd ci
npm.cmd install -g @openai/codex@0.171.0-alpha.13.2
codex login
npm.cmd run setup:speech
```

`codex login`で自分のChatGPTアカウントにログインします。Node.jsやPythonがない場合は先に導入してください。管理された会社PCでは、インストール・拡張機能・マイクの利用が制限される場合があります。

Chromeの`chrome://extensions`、またはEdgeの`edge://extensions`を開き、デベロッパーモードをオンにして「展開して読み込み」から付属の`extension`フォルダを選びます。以後、このフォルダを移動しないでください。

## 起動

`Start.cmd`をダブルクリックし、ChromeまたはEdgeで http://127.0.0.1:4318 を開きます。終了するときは起動したコンソールでCtrl+Cを押します。

PCマイクで文字起こしする場合は、入力元でマイクを選び、ブラウザの使用許可に同意します。Teamsの字幕を使う場合は、Teamsに字幕が表示された状態で対象タブを選びます。マイク文字起こしとTeams共有画面の取得は併用できます。Teamsのマイク・スピーカー設定を変更する必要はありません。

## 保存・通信

- マイクの文字起こしはfaster-whisperでPC内処理します。認識モデルは初回セットアップで取得します。
- 翻訳・質問には各自のCodex認証を使い、字幕・質問・必要な共有画像をOpenAIへ送信します。
- 履歴・画像・英語ストックは`data`、音声認識環境は`.cache`に保存します。これらは初期配布物に含みません。
- APIキーは必須ではありません。自分のキーを`.env.example`に従って設定した場合だけ、追加の画像重複判定にAPI課金が発生します。
- 更新時はアプリのファイルを差し替え、既存の`data`・`.cache`・`.env`を残してください。起動中のサーバーは終了してから更新します。

## 依存関係

Node.jsライブラリは`package.json`と`package-lock.json`で管理します。音声認識のセットアップは`scripts/setup-speech.mjs`に定義し、faster-whisper 1.2.1、av 16.0.1、small.enモデルを使用します。実行環境・ライブラリ・モデル・認証情報はZIPに同梱しません。
