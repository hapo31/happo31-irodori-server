# ムムの朝の挨拶を合成する

Muse のムムが使う Irodori-TTS v5 のローカル API。普段は MeanFlow 版で `voice: "mumu"` を指定する。声を作り直すときだけ通常版に切り替える。

以下のコマンドはリポジトリのルートで実行する。

## 音声の生成テスト

[このホスト](http://127.0.0.1:8088/) または `tailscale serve status` に表示される HTTPS URL でフォームを開く。右上の鍵ボタンの「適用」は、認証に成功したキーをブラウザの `localStorage` に保存する。サーバーの `.env` だけにキーを保管する場合は、フォームに入力せず下記の Python の例で試す。API キーの保存先は接続先のオリジンごとに分かれる。ホスト名・ポート・HTTP/HTTPS が変わっても、同じサーバーにキーを設定すれば共通の生成履歴を開ける。

`POST /studio/speech` は既存の `/v1/audio/speech` と同じ Bearer 認証と JSON 形式を使い、`{"input":"こんにちは。"}` だけでも合成できる。モデルは稼働中のものを使い、声の指定がない場合は設定済みの既定の声、`mumu`、参照なしの順で選ぶ。参照や声質を明示した場合はそちらを使う。パス指定はコンテナ内のパス（例 `/app/voices/mumu.wav`）。複数候補の出力は公式 API と同じく先頭の1件。

`GET /studio/config` はフォーム用のモデル情報・既定値を返す。登録済みの声は認証後に `GET /v1/audio/voices` から取得する。`python3 check.py studio` でフォーム配信、認証、入力検証、2秒の合成を確認できる（`outputs/studio.wav` を上書き）。

### タグあり生成（試験版）

[通常生成](http://127.0.0.1:8088/) と [タグあり生成](http://127.0.0.1:8088/tagged) を上部のタブで切り替える。生成を続けたまま移動でき、タブを押すと下書きをブラウザのセッションに一時保存する。API キーと登録ボイスは共通。待機リストと共有履歴はモードごとに分かれる。タグあり画面では、本文を選択して「左耳」「右耳」「ささやき」などのボタンで囲める。

```xml
<whisper>
  <left>こっちだよ。</left>
  <silence ms="300"/>
  <right>聞こえる？</right>
  <move from="right" to="left">ゆっくり移動するよ。</move>
</whisper>
```

- `left`、`center`、`right` で位置を固定する。タグ外の本文は中央。`<pan value="-0.5">本文</pan>` で中間位置を指定できる。`move` の両端も −1（左）〜 1（右）の数値で指定できる。両端では左右の音量差が約12 dB、時間差が0.5ミリ秒になる。
- 定位タグの入れ子は不可。Irodori の `<whisper>` などは定位タグの内外で使える。無音は 1〜10000 ミリ秒。独立して合成するため、発話の途中で区切ると抑揚や間が変わる場合がある。
- 読み上げ1区間が1バッチ。例は3バッチ。自動分割は同じバッチ内で処理する。固定秒数は区間ごとに適用。続きの生成は1区間のみ。試験版では4096文字、64バッチ、無音を含む出力10分まで。生 PCM 以外の形式でステレオ出力する。
- `POST /studio/tagged/jobs` に通常ジョブと同じ JSON を送り、`input` にタグを含める。認証、再送、履歴、お気に入り、削除は下記の `/studio/jobs` を `/studio/tagged/jobs` に読み替える。8件の上限は両モードの合計。通常の同期 API は変更なし。
- 受付時と `GET /studio/tagged/jobs/{id}` の処理中は HTTP 202。応答の `progress` に `phase`、現在の `batch`（1始まり）、総数 `batches`、区間の `batch_percent`、全体の `percent` が入る。`Retry-After` に従い再取得する。完了時は HTTP 200 と音声本体。
- 推論中は実測の `step` と `steps`、音声変換中は音声長と処理時間に基づく推定（`estimated: true`）を使う。全体の目安は各バッチを等分し、95%以降を定位・結合（処理済みフレーム数）、エンコード、保存に割り当てる。短い工程はポーリングの間に終わることがある。サーバーの動的バッチ処理を有効にした場合（`IRODORI_MAX_BATCH_SIZE > 1`）は推論ステップを取得できず、分割区間単位の更新になる。

### 通信が切れたときの再開

フォームは通信断に備えて、送信前に再送用のキーとリクエストをブラウザの `localStorage` に保存する。受付後は UUID で進捗を確認し、結果を取得したら端末の待機リストから取り除く。ページを閉じてもサーバー側で合成が続き、別の端末から履歴を開いて結果を確認できる。

- `POST /studio/jobs` に `/studio/speech` と同じ JSON を送ると、HTTP 202 と `{"id":"<UUID>"}`、結果の URL を示す `Location` が返る。ストリーミングは指定できない。実行・待機中の合計上限は8件。上限に達すると HTTP 429 が返る。
- 通信断で開始応答を受け取れなかった場合は、最初の送信と同じ `Idempotency-Key` ヘッダー（任意、ランダムな小文字16進32桁）と同じ本文で再送すると同じ ID が返る。異なる条件でのキー再利用は HTTP 409。
- `GET /studio/jobs/{id}` は処理中なら HTTP 202 と `Retry-After: 2`、完了時には HTTP 200 と音声バイナリを返す。生成失敗は HTTP 422 と `status: failed`、未登録または期限切れは HTTP 404。開始・取得ともに既存の Bearer 認証を使う。
- `GET /studio/jobs` は共有履歴を新しい順に返す。フォームは `POST` 時に復元用の `studio_values` を添える。`PUT /studio/jobs/{id}/favorite` に `{"favorite":true}` または `{"favorite":false}` を送ると完了した音声のお気に入りを変更できる。`DELETE /studio/jobs/{id}` で全員の履歴から削除する。すべて Bearer 認証が必要。
- 通常の音声は完了から24時間、お気に入りは解除または手動削除まで再取得できる。期限切れのデータは起動時と30分ごとに削除する。サーバー再起動前に完了したジョブは保持され、処理途中だったものは失敗として扱う。実行中のタスクを管理するため、現行の単一プロセス構成で使う。

`python3 check.py jobs` で認証、UUID 検証、二重送信、2秒の WAV 生成と再取得を確認できる。既存の `/studio/speech` と `/v1/audio/speech` は同期方式のまま使える。

Playwright と Chromium を利用できる Node.js 環境では `node tests/history.cjs` で履歴のブラウザテストを実行できる。通信はテスト内で処理し、実際の音声合成は行わない。API と SQLite のテストは `docker compose run --rm --no-deps -v "$PWD/tests:/app/tests:ro" api /app/.venv/bin/python -m unittest discover -s tests` で実行できる。テストは一時 DB を使う。

### 生成履歴とボイス

- 右上の時計ボタンで、同じサーバーの API キーを持つ全員がフォームから生成した音声を確認できる。入力文・参照パスを含む生成設定・実際のシード・モデル名・日時・お気に入りはサーバーの SQLite に記録する。同期 API の `/studio/speech` と `/v1/audio/speech` は履歴に追加しない。
- 生成結果または履歴の「☆ お気に入り」で自動削除を防げる。解除しても期限は延びず、完了から24時間経過済みならすぐに期限切れになる。お気に入りの変更と手動削除は全員に反映される。ボイスとして保存した参照 WAV は別に残る。
- 更新前の履歴のうち、サーバーに残っている音声は他の端末でも再生できる。元の端末にしかない入力文や音声は自動送信しない。「この端末のみ」と表示される履歴はその端末に残り、削除もその端末にだけ反映される。
- 履歴の「生成中…」は完了すると「再生」に変わる。「再生成」は確認後に元の設定で新しいジョブを作る。元の履歴と編集中の入力は残る。生成中に再生成した場合は両方の処理が続く。シードを自動にして元の生成が未完了の場合は、新しいシードが使われる。
- 「設定を復元」は同じモデルで使える。生成時に `mumu` が参照していたボイスも復元する。任意のファイルパスを指定した場合は、同じファイルが引き続き必要。
- 生成結果か履歴の「ボイスとして保存」で名前を付けると、参照 WAV と生成設定をサーバーに保存する。API キーを持つ他の端末からも、保存した音声や読み上げテキストを参照できる。保存しただけでは Muse の声は変わらない。
- 右上の星ボタンから「Muse に適用」を押すと、次回以降の `voice: "mumu"` の参照先が変わる。話し方や話速などは呼び出し側の指定が使われる。「元の声に戻す」で `voices/mumu.wav` に戻せる。再起動は不要。

ボイス API はいずれも Bearer 認証が必要。`GET /studio/presets` で一覧と適用中の ID を取得し、`POST /studio/presets` に multipart で `name`、`snapshot`（`checkpoint`、`created`、`values` を含む JSON）、`audio` を送って保存する。入力と変換後の WAV はそれぞれ最大 64 MiB。`GET /studio/presets/{id}/audio` で試聴、`POST /studio/presets/{id}/apply` で切り替える。元の声の ID は `studio_original`。

## ムムからの呼び出し

- このホストからの送信先は `POST http://127.0.0.1:8088/v1/audio/speech`。OpenAI 互換クライアントの base URL は `http://127.0.0.1:8088/v1`。
- ヘッダーは `Authorization: Bearer <IRODORI_API_KEYの値>` と `Content-Type: application/json`。モデル名は両フェーズとも `irodori-tts`。応答は WAV バイナリ。
- キーはサーバー上の `.env` に保存する（権限 0600）。アプリは同じファイルを `/app/.env` から読み取り専用で参照する。Docker 管理者はこのファイルを読める。キーをチャット、Git、ログに転載しない。
- ムムの Secure Vault には `tailscale serve status` で確認したホスト名を登録する。送信先は `POST https://<ホスト名>/v1/audio/speech`、base URL は `https://<ホスト名>/v1`。キーは Vault の専用フォームで登録し、登録したホストへの HTTPS 通信にだけ挿入する。
- CPU で同時に1件処理する。900秒は合成開始までの待ち時間。クライアントの応答待ちには合成時間も含めて余裕を取る。

次の例はローカルでキーを読み、応答を `morning.wav` に保存する。毎朝の送信やスケジュールはクライアント側で行う。

```bash
python3 - <<'PY'
import json
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

settings = dict(line.split("=", 1) for line in Path(".env").read_text().splitlines()
                if "=" in line and not line.startswith("#"))
payload = {
    "model": "irodori-tts",
    "voice": "mumu",
    "input": "おはよう、" + (settings.get("IRODORI_SAMPLE_NAME") or "みなさん") + "！今日もいい一日にしようね。ムムだよ。",
    "response_format": "wav",
    "irodori": {"style_caption": "朝の挨拶らしく、明るく元気に、楽しそうに話す。"},
}
url = "http://127.0.0.1:" + settings["IRODORI_PORT"] + "/v1/audio/speech"
req = Request(url, data=json.dumps(payload).encode(), headers={
    "Content-Type": "application/json",
    "Authorization": "Bearer " + settings["IRODORI_API_KEY"],
})
with build_opener(ProxyHandler({})).open(req, timeout=1800) as response:
    Path("outputs/morning.wav").write_bytes(response.read())
PY
```

## サーバー管理

| 操作 | コマンド |
| --- | --- |
| 起動 | `docker compose up -d --wait --wait-timeout 1200` |
| 状態・待受 | `docker compose ps` |
| 正常性と認証 | `python3 check.py health` |
| Serve 経由の HTTPS・認証・ムムの WAV 合成（ファイル保存なし） | `python3 check.py https` |
| ログ | `docker compose logs --tail 50 api` |
| 停止 | `docker compose stop` |
| 設定変更なしの再起動 | `docker compose restart api` |
| .env 変更後の反映 | `docker compose up -d --force-recreate --wait --wait-timeout 1200` |

Docker は OS 起動時に有効。再起動ポリシーは `unless-stopped`。手動停止後は起動コマンドで再開する。モデルの初回取得とロードが完了するまで API は応答しない。公式仕様で `GET /health` は認証不要。音声合成とモデル一覧にはキーが必要。

### Tailscale 経由の接続確認

Docker の公開先は `127.0.0.1:8088` のみ。tailnet からは [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) を使う。初回は tailnet 管理者が MagicDNS と [HTTPS 証明書](https://tailscale.com/docs/how-to/set-up-https-certificates) を有効にする。証明書の発行でホスト名が公開証明書ログに載る。Funnel は使わない。

サーバーで既存の Serve 設定を確認し、443 番が空いている場合に次の設定を行う。管理権限が必要な場合は sudo を使う。

```bash
tailscale serve status
tailscale serve --bg http://127.0.0.1:8088
tailscale serve status
```

`--bg` で設定すると再起動後も Serve が復帰する。状態表示で 表示された HTTPS URL が tailnet 内限定で、`/` から `http://127.0.0.1:8088` に転送されることを確認する。ホストの `ss -lnt 'sport = :8088'` には `127.0.0.1:8088` だけが表示される。

`python3 check.py https` を使う場合は、サーバーの `.env` に `IRODORI_SERVE_HOST=<ホスト名>` を設定する。自分のサーバーの HTTPS URL からホスト名だけを転記する（`https://` や末尾の `/` は含めない）。このホストに API キーが送信される。

ムム側の端末で `curl --noproxy '*' -fsS 'https://<ホスト名>/health'` を実行する。接続できない場合は MagicDNS の名前解決、tailnet の TCP 443 へのアクセス許可、Serve の状態、サーバー上の `python3 check.py health` の順に確認する。IP アドレスや平文 HTTP への切り替え、証明書検証の無効化は行わない。

## 声を作る・選び直す

1. 通常版を使う場合、`.env` の1行を `IRODORI_HF_CHECKPOINT=Aratako/Irodori-TTS-v5-Small` にして上表の「.env 変更後の反映」を実行する。
2. `python3 check.py design` で候補を3つ作る。既存の同名ファイルは上書きされるため、残したい場合は先に退避する。`voice: "none"` に `irodori.voice_caption` と `irodori.style_caption` を指定する。実在の人の録音は使わない。
3. 候補を聴いて選び、例えば2番なら `cp outputs/mumu-2.wav voices/mumu.wav` とする。参照 WAV の差し替えだけなら再起動不要。参照ディレクトリは API から読み取り専用。
4. 日常用は `IRODORI_HF_CHECKPOINT=Aratako/Irodori-TTS-v5-Small-MF` に戻して再作成する。`python3 check.py daily` で別の挨拶を `outputs/daily.wav` に保存できる。MeanFlow は Voice caption を受け付けない。話し方は Style caption で指定できる。

`IRODORI_DEFAULT_NUM_STEPS` は設定せず通常版40、MeanFlow 版4の既定値を使う。`python3 check.py bench` は現在のモデルで同じ参照音声と文章を使い、10秒の WAV を生成する。各コマンドは先に正常性と認証を検査する。

## 構成と再構築

| 場所 | 用途 |
| --- | --- |
| `compose.yaml` | 公式 Dockerfile を CPU 専用でビルド。ホスト側の公開先、再起動、ヘルスチェックを設定 |
| `studio.py` / `presets.py` / `web/` | 公式 FastAPI アプリにテスト用のルートとボイス管理を追加する起動モジュールとフォーム。読み取り専用でマウント |
| `upstream/` | [公式サーバー](https://github.com/Aratako/Irodori-TTS-Server) の無変更の作業コピー。ローカルの Compose だけを親ディレクトリで実行 |
| `.env.example` / `init_env.py` | 通常版用の初期設定とランダムな256ビットのキー生成。既存ファイルの上書きは拒否 |
| `check.py` | Python 標準ライブラリによる疎通・音声検証と時間計測 |
| `voices/mumu.wav` | 選択した合成音声。コンテナ内では `/app/voices/mumu.wav` |
| `outputs/` | 試聴用と計測用の WAV |
| Docker ボリューム `mumu-irodori_voice_store` | 保存済みの WAV、生成設定、適用先の `aliases.json`。コンテナ内の `/app/voice_store` にマウント。`down -v` で消えるので注意 |
| `speech_jobs.py` / Docker ボリューム `mumu-irodori_speech_jobs` | 共有履歴。コンテナ内の `/app/job_results` に SQLite の `jobs.db` と UUID 名の音声を保存。お気に入りも含めて `down -v` で消えるので注意 |
| Docker ボリューム `mumu-irodori_hf_cache` | モデル・トークナイザー・コーデックの永続キャッシュ。再作成時に再利用する。`down -v` はキャッシュも削除するため避ける |

新しい環境でローカル構成ファイルだけがある場合の初回手順。既存環境では上表の起動コマンドを使う。

```bash
git clone https://github.com/Aratako/Irodori-TTS-Server.git upstream
git -C upstream checkout --detach 274f55f8db3b127b902387a76999efd7006f9f0d
mkdir -p voices outputs
python3 init_env.py
docker compose up -d --build --wait --wait-timeout 1200
python3 check.py design
```

[本体](https://github.com/Aratako/Irodori-TTS) は上流の uv.lock が `671c62b078acc6477662488d12da8e5814029e45` に固定している。ホストの uv は不要。CPU 専用ビルドとデバイス指定は Compose にも固定している。

## このサーバーでの選定

2026年12月15日、Ubuntu 26.04.1 LTS、Ryzen 7 2700X（8コア16スレッド）、RAM 30.26 GiB、作業開始時のディスク空き267 GiB。Docker Engine 29.1.3、Compose 2.40.3、ホスト Python 3.14.4、ホスト uv なし。8088番は空いていた。Docker 内は Python 3.12、PyTorch 2.10.0+cpu。物理コア数に合わせて計算スレッドを8に設定した。GPU は割り当てていない。

両フェーズともモデルとコーデックは FP32。[公式の量子化モデルカード](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-Quantized) によると、通常版の重みは4,528 MiB、INT8 weight-only は1,356 MiB。重みの保存量やメモリ負荷を減らせる可能性はあるが、実行時にはコーデックや中間データも必要になる。INT8 版は BF16 計算で、この CPU に BF16 命令はない。公式の CPU での動作検証と音質のベンチマークがなく、速度向上も見込めるとは限らない。メモリに余裕があり、日常用にはステップ数の少ない MeanFlow 版を使えるため、今回は INT8 を採用せず、速度や音質の比較実測もしていない。GGUF など第三者の実装は導入していない。

参照した仕様は [公式サーバー README](https://github.com/Aratako/Irodori-TTS-Server/blob/274f55f8db3b127b902387a76999efd7006f9f0d/README.md)、[通常版](https://huggingface.co/Aratako/Irodori-TTS-v5-Small)、[MeanFlow 版](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-MF)。

## 動作確認と試聴（2026年12月15日）

文中の〈呼び名〉は `.env` の `IRODORI_SAMPLE_NAME` で指定できる。未設定時は「みなさん」を使う。

通常版で「おはよう、〈呼び名〉！今日もいい一日にしようね。ムムだよ。」を合成した。話し方は「朝の挨拶らしく、明るく元気に、楽しそうに話す。」に統一した。声の説明は以下のとおり。**1番を仮採用**しており、最終選択は試聴後に変更できる。

| WAV | 声の指定 | HTTP | 音声の長さ | 生成時間 | バイト数 |
| --- | --- | ---: | ---: | ---: | ---: |
| [候補1](outputs/mumu-1.wav) | 明るく元気な若い女性の声。少し高めで丸みがあり、可愛らしい。 | 200 | 5.20秒 | 45.148秒 | 499,244 |
| [候補2](outputs/mumu-2.wav) | 元気で親しみやすい女の子の声。はきはきしていて、笑顔が浮かぶような明るさ。 | 200 | 5.32秒 | 41.534秒 | 510,764 |
| [候補3](outputs/mumu-3.wav) | 柔らかく優しい若い女性の声。少し甘えた感じで、聞き取りやすい。 | 200 | 5.16秒 | 37.729秒 | 495,404 |

計測は起動時のロードが完了してから、ローカル HTTP リクエスト開始から応答を全て受け取るまでを各1回測った。通常版の初回ロードは、モデル取得約127秒を含めて約165秒。公式ランタイムがコーデックと透かし用の SilentCipher も自動取得した。MeanFlow 版は公式の取得関数で事前に同じボリュームに保存した。キャッシュ使用量は合計約9.4 GiB。

10秒比較では参照音声に候補1、seed に31を指定し、`irodori.seconds=10`、`irodori.trim_tail=false` にした。読み上げ文は「おはよう、〈呼び名〉。今日は火曜日だよ。缶とビンのごみ出しを忘れないでね。出かける前に、今日の予定も一緒に確認しようね。」。日常テストは同じ文章の最後の一文を除き、長さを自動推定した。

| WAV | モデル | HTTP | 音声の長さ | 生成時間 | バイト数 |
| --- | --- | ---: | ---: | ---: | ---: |
| [10秒・通常](outputs/bench-rf.wav) | v5-Small | 200 | 10.00秒 | 79.859秒 | 960,044 |
| [10秒・MeanFlow](outputs/bench-mf.wav) | v5-Small-MF | 200 | 10.00秒 | 21.102秒 | 960,044 |
| [日常テスト](outputs/daily.wav) | v5-Small-MF | 200 | 6.40秒 | 17.784秒 | 614,444 |

この条件では MeanFlow 版は通常版の約3.8倍の速さ。10秒分の合成に音声の長さの約2.1倍かかる。指定時刻に届ける場合は、事前に生成しておくとよい。日常用コンテナへの切り替え時、キャッシュでのモデル確認は0.53秒、ロード全体は21.48秒だった。

両モデルで `GET /health` は200（CPU、ロード済み）、認証なしの `POST /v1/audio/speech` は401、正しいキー付きの `GET /v1/models` は200。WAV は48 kHz、16ビット、モノラル。形式、長さ、無音でないことを機械的に確認した。声の好みや呼び名の発音は試聴して判断してほしい。
