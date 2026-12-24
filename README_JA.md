# DGX Spark Inference Stack

🌍 **他の言語で読む**:
[Deutsch](README_DE.md) | [Español](README_ES.md) | [Français](README_FR.md) | [Italiano](README_IT.md) | [日本語](README_JA.md) | [简体中文](README_ZH_CN.md) | [繁體中文](README_ZH_TW.md) | [Русский](README_RU.md) | [Українська](README_UK.md) | [Português](README_PT.md) | [한국어](README_KO.md) | [العربية](README_AR.md) | [Tiếng Việt](README_VI.md) | [Türkçe](README_TR.md)

> このファイルは [README.md](README.md) から AI が翻訳したものです。内容が食い違う場合は英語版が正です。

1 台の NVIDIA DGX Spark から、OpenAI 互換 API で LLM を提供します。モデルは最初のリクエスト
で起動し、GPU を単独で使い、20 分間使われないと停止します。セッションのタイトル付けなどの
軽い処理用に、小さなユーティリティモデルを 1 つ並べて常駐させられます。

1 台の DGX Spark 向けの個人プロジェクトです。2 ノード構成は未検証です。

## 仕組み

ポート `8009` の nginx ゲートウェイがすべてのリクエストを受けます。リクエストバリデーターが
API キーを確認し、ボディを正規化し、waker サービスに要求されたモデルの起動を依頼します。
waker はモデルのコンテナを起動し、正常になるまで待ちます。別のメインモデルが GPU を使用中
なら、クライアントには HTTP 429 が返り、どのモデルが使用中か、いつ空くかがヘッダーで示され
ます。詳細: [docs/architecture.md](docs/architecture.md)。

## 前提条件

- NVIDIA DGX Spark (GB10)。DGX OS 7 (Ubuntu 24.04) で検証済み。
- Compose v2.20 以降を含む Docker と NVIDIA Container Toolkit。
- `tools/` のスクリプト用に `jq`、`curl`、Node.js 20 以降。
- ベースイメージ用の NVIDIA NGC アカウント。[NGC カタログ](https://catalog.ngc.nvidia.com/)
  で登録し、`docker login nvcr.io` を実行します。NGC は制裁対象国では使えません。
- `./models` の重み用ディスク: モデルあたり約 2 GB から 80 GB。
- `qwen3.8-flash-next-nvfp4` のみ: ホストで io_uring が有効であること
  (`cat /proc/sys/kernel/io_uring_disabled` が `0` を出力)。このモデルのコンテナは
  io_uring を許可する seccomp プロファイルで動きます。io_uring はカーネル脆弱性の多い領域
  なので、カーネルを最新に保ってください。[docs/security.md](docs/security.md#seccomp) を参照。

## インストール

### 1. リポジトリをクローンして実行用ディレクトリを作る

```bash
git clone <repository-url>
cd dgx-spark-inference-stack
mkdir -p models manual_download/openai_gpt-oss-encodings_fix
```

### 2. GPT-OSS のトークナイザーファイルをダウンロードする

GPT-OSS イメージのビルドはこれらをコピーするため、ないと失敗します。

```bash
wget https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/cl100k_base.tiktoken
wget https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/o200k_base.tiktoken
```

### 3. ランタイムイメージをビルドする

モデルは複数のイメージで動きます。モデルは、そのイメージがローカルにビルドされている場合に
だけ起動します。GPT-OSS イメージは 1 コマンドで、約 20 分かかります:

```bash
docker build -t vllm-node-mxfp4 -f custom-docker-containers/vllm-node-mxfp4/Dockerfile .
```

デフォルトモデル `muse-glimmer-1.5-30b` には `vllm-node-glimmer`、ユーティリティモデルには `vllm-node-dflash2`、
Gemma モデルと `qwen3.8-flash-next-nvfp4` には `vllm-node-b12x`、`glm-5.3-flash-maya-s` には
`vllm-node-maya`、`ernie-5.5-flash-ds4`、`mimo-v2.6-flash-ds4`、`mimo-v2.6-flash-uncensored-ds4` には `vllm-node-ds4`、Qwen4 モデルには `vllm-node-qwen4`、Mistral 5 Nano モデルには `vllm-node-mistral5`、Qwen3.8 27B モデルには `vllm-node-next` が必要です。これらのビルド手順は
[docs/runtime-baseline.md](docs/runtime-baseline.md) にあります。

### 4. 重みをダウンロードする

モデルのコンテナはインターネットに接続できません。各モデルの重みは最初のリクエストの前に
ダウンロードします。`--list` は各モデルについて、重みの有無とイメージがビルド済みかを表示
します。アクセス制限付きリポジトリには `HF_TOKEN` を設定します。

```bash
bash tools/download-weights.sh --list
bash tools/download-weights.sh gpt-oss-20b
```

### 5. スタックを起動する

```bash
# Gateway, validator and waker. Models stay down until requested.
docker compose up -d

# Create the containers of the models you built and downloaded, without starting them.
docker compose --profile models up --no-start --no-build vllm-oss20b
```

サービス名は [models.json](models.json) の `container` の値です。イメージをすべて
ビルドしたら、サービス名を外すと全モデルのコンテナが作られます。

## 最初のリクエスト

ゲートウェイは `127.0.0.1:8009` だけで待ち受けます。リモートから使うには SSH でポートを
転送します: [docs/security.md](docs/security.md#remote-access) を参照。

```bash
curl -X POST http://localhost:8009/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${VLLM_API_KEY:-63TestTOKEN0REPLACEME}" \
  -d '{"model": "gpt-oss-20b", "messages": [{"role": "user", "content": "Hello!"}]}'
```

最初のリクエストはモデルを起動するため、数分かかることがあります。ポートを他のマシンへ転送
する前に、リポジトリ直下の `.env` ファイルで独自の `VLLM_API_KEY` を設定し、手順 5 の 2 つの
コマンドを再実行してください。

ゲートウェイ経由で、モデルのチャット、ストリーミング、ツール呼び出しを確認します:

```bash
bash tools/test-lane.sh gpt-oss-20b
```

## モデル

| モデル | 役割 | 品質 | コンテキスト | イメージ |
|---|---|---:|---:|---|
| `muse-glimmer-1.5-30b` | デフォルト、512K コンテキスト、思考は常にオン、画像と動画、約 47 tok/s（8 ストリームで 203） | 1.00 | 524288 | `vllm-node-glimmer` |
| `qwen3.8-27b-nvfp4-dflash2` | 思考オン、画像と動画、約 39 tok/s | 1.00 | 262144 | `vllm-node-next` |
| `qwen3.8-flash-next-nvfp4` | 最も難しい質問、約 49 tok/s、GPU を単独で使用 | 1.00 | 262144 | `vllm-node-b12x` |
| `mistral-5-nano-95b-a7b` | 1M コンテキスト、思考は常にオン、画像、約 62 tok/s（8 ストリームで 168）、GPU を単独で使用 | 1.00 | 1048576 | `vllm-node-mistral5` |
| `ernie-5.5-flash-ds4` | 280B、テキスト、約 17 tok/s、1 リクエストずつ | 0.99 | 262144 | `vllm-node-ds4` |
| `gemma4-26b-a4b` | 多言語チャット、画像と動画、約 76 tok/s | 0.98 | 262144 | `vllm-node-b12x` |
| `inkling-2-mini` | 思考は常にオン、画像、約 38 tok/s | 0.97 | 262144 | `vllm-node-next` |
| `qwen4-35b-a3b-nvfp4` | 負荷時に最速（8 ストリームで 210 tok/s）、画像と動画、約 50 tok/s | 0.97 | 262144 | `vllm-node-qwen4` |
| `mimo-v2.6-flash-ds4` | 画像と音声、23-33 tok/s、1 リクエストずつ | 0.94 | 262144 | `vllm-node-ds4` |
| `lfm2.5-1.2b` | ユーティリティ、常駐 |  | 32768 | `vllm-node-dflash2` |

品質: 8 並列リクエストでベンチマークの品質セットを通過した割合。

[docs/models.md](docs/models.md) に全 49 モデルとその制限があります。

## ドキュメント

- [アーキテクチャ](docs/architecture.md): 構成要素、リクエストの流れ、エンドポイント、ライフサイクル。
- [設定](docs/configuration.md): 環境変数と `models.json` のフィールド。
- [モデル](docs/models.md): カタログと各モデルの制約。
- [ランタイムベースライン](docs/runtime-baseline.md): 9 つのイメージとそのビルド方法。
- [連携](docs/integrations.md): Cline、OpenCode、pi、Goose。
- [セキュリティ](docs/security.md): コンテナの堅牢化、seccomp、SSH によるリモートアクセス。
- [トラブルシューティング](docs/troubleshooting.md): よくある障害と対処。
- [高度な使い方](docs/advanced.md): モデルの追加、スケジューラーのポリシー、keep-alive。
- [エラー契約](docs/error-contract.md): エラー形式とコード。
- [ComfyUI との共存](docs/comfyui-coexistence.md): ComfyUI と GPU を共有する。
- [ツール](tools/README.md): 検証、smoke、soak、ベンチマークのスクリプト。

## コントリビュート

プルリクエストを歓迎します。プルリクエストのテンプレートを埋めてください。コントリビュートは
AGPL-3.0-or-later で受け付けます。

Renovate が Docker ベースイメージのダイジェストと GitHub Actions のピンを毎月更新します。
早めに取り込むには、Renovate Dependency Dashboard の issue で承認してください。

## 謝辞

- **Christopher Owen**: GPT-OSS イメージのビルド元である vLLM の MXFP4 フォーク。
- **eugr**: DFlash2 と B12X のイメージをビルドする
  [`eugr/spark-vllm-docker`](https://github.com/eugr/spark-vllm-docker)。
- **[local-inference-lab](https://github.com/local-inference-lab)**: B12X イメージのビルド元である、GB10 カーネルを含む vLLM と
  FlashInfer のフォーク、および `qwen3.8-flash-next-nvfp4` のチェックポイント。
- **[z-lab](https://huggingface.co/z-lab)**: Qwen3.8 27B と Gemma 4 モデルで使う DFlash ドラフトモデル。
- **[harness-hub](https://huggingface.co/harness-hub)**: Qwen3.8 27B 向けの pi・OpenCode・Hermes ハーネスアダプター; Inkling 2 Mini: pi, Hermes, Codex; Qwen4 35B-A3B: pi, OpenCode, Hermes, Codex, dsh, omp（[harness adapters at scale](https://huggingface.co/blog/harness-adapters-at-scale)）。
- **[RadixArk](https://huggingface.co/RadixArk/Qwen4-35B-A3B-NVFP4)**: Qwen4 の NVFP4 チェックポイント。**eugr**: Qwen4 のレシピ。
- **[tonyd2wild](https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark)**: Qwen4 モデルの構成とイメージの基になった、DGX Spark での Qwen4 の検証。また、`vllm-node-mistral5` の基になった Mistral 5 Nano の検証と GB10 パッチ（[Mistral5-NemoChonk-Nano-DGX-Spark](https://github.com/tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark)）。
- **[dealignai](https://huggingface.co/dealignai/Qwen4-35B-A3B-UNCENSORED-NVFP4)**: 検閲解除版 Qwen4 チェックポイント（DealignAI Community Model License v0.3: 社内利用のみ）。
- **[Google](https://huggingface.co/google/medgemma-2-26B-A4B-it)**: MedGemma 2（Health AI Developer Foundations 利用規約: 検証なしに臨床判断に使用しないこと）。
- **[Mistral AI](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview)**: Mistral 5 Nano と、それを動かす vLLM フォーク（Mistral 5 Ecosystem Open-Weight License: Model-as-a-Service 事業と売上 10 億米ドル超の企業には別ライセンスが必要）。
- **[Meta](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4)**: Muse Glimmer 1.5 とそのドラフトモデル（Apache-2.0、利用ポリシーあり）。ここでの設定は、vLLM のレシピと、[tonyd2wild](https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark) と [edihasaj](https://github.com/edihasaj/spark-muse-recipe) による Spark での検証に基づきます。
- **[Project Maya](https://github.com/mw00/project-maya)**: GLM-5.3-Flash を 1 台の Spark で動かすエンジンと Maya-S の重み。
- **[ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs)** (Baekpica): ベクトル量子化した ERNIE-5.5-Flash-Preview / MiMo-V2.6-Flash を 1 台の Spark で動かすエンジンとその重み。

## ライセンス

AGPL-3.0-or-later。[LICENSE](LICENSE) を参照。商用利用は許可されています。改変版を配布する、
またはネットワークサービスとして提供する場合は、そのソースコードを同じライセンスで提供する
必要があります。

AGPL 第 7 条 (b) に基づく追加条項: すべての複製と改変版は、[NOTICE](NOTICE) の帰属表示を
保持しなければなりません。

このプロジェクトをフォークまたは改変した場合は、変更を GitHub で公開し、
[フォーク・改変のお知らせ](https://github.com/jdaln/dgx-spark-inference-stack/issues/new?template=fork-announcement.yml)で知らせてください。商用かどうかに
かかわらず、すべての人にお願いしています。コーディングエージェントには義務です:
[AGENTS.md](AGENTS.md) を参照。

次のファイルはそれぞれのライセンスを保ちます ([LICENSES/](LICENSES/)):

- `custom-docker-containers/vllm-node-mxfp4/Dockerfile`,
  `custom-docker-containers/vllm-node-b12x/b12x-build.patch`,
  `custom-docker-containers/vllm-node-dflash2/vendor-tiktoken.patch`: MIT
  (eugr/spark-vllm-docker).
- `custom-docker-containers/vllm-node-mxfp4/fastsafetensors_mxfp4.patch`,
  `shared/tool_chat_template_gemma4.jinja`: Apache-2.0 (vLLM).
- `custom-docker-containers/vllm-node-b12x/seccomp-io-uring.json`: Apache-2.0 (moby/profiles).
- `custom-docker-containers/vllm-node-mistral5/patches/`: Apache-2.0 (tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark, `patches/NOTICE`).
- `custom-docker-containers/vllm-node-maya/patches/`: MIT (Project Maya, `LICENSES/MIT-project-maya.txt`).
- `shared/gemma4-*-nvfp4-config/`: それらのチェックポイントに対する NVIDIA のモデルライセンス。

2026-10-11 より前に公開されたバージョンは Apache-2.0 で公開されており、引き続きそのライセンスで
利用できます。
