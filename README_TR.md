# DGX Spark Inference Stack

🌍 **Bunu diğer dillerde oku**:
[Deutsch](README_DE.md) | [Español](README_ES.md) | [Français](README_FR.md) | [Italiano](README_IT.md) | [日本語](README_JA.md) | [简体中文](README_ZH_CN.md) | [繁體中文](README_ZH_TW.md) | [Русский](README_RU.md) | [Українська](README_UK.md) | [Português](README_PT.md) | [한국어](README_KO.md) | [العربية](README_AR.md) | [Tiếng Việt](README_VI.md) | [Türkçe](README_TR.md)

> Bu dosya [README.md](README.md) dosyasından yapay zekâ ile çevrildi. Çelişki olursa İngilizce sürüm geçerlidir.

Tek bir NVIDIA DGX Spark üzerinden, OpenAI uyumlu bir API ile LLM sunar. Bir model kendisine
gelen ilk istekte başlar, GPU'yu tek başına kullanır ve 20 dakika boşta kalınca durur. Yanında
oturum başlıkları gibi hafif işler için küçük bir yardımcı model yüklü kalabilir.

Tek bir DGX Spark için bir hobi projesidir. İki düğümlü kurulumlar test edilmedi.

## Nasıl çalışır

`8009` portundaki bir nginx ağ geçidi tüm istekleri alır. Bir istek doğrulayıcı API
anahtarını kontrol eder, gövdeyi normalleştirir ve waker servisinden istenen modeli
başlatmasını ister. Waker model konteynerini başlatır ve sağlıklı olana kadar bekler. GPU'yu
başka bir ana model tutuyorsa istemci, hangi modelin tuttuğunu ve GPU'nun ne zaman
boşalacağını söyleyen başlıklarla HTTP 429 alır. Ayrıntılar:
[docs/architecture.md](docs/architecture.md).

## Gereksinimler

- NVIDIA DGX Spark (GB10). DGX OS 7 (Ubuntu 24.04) üzerinde test edildi.
- Compose v2.20 veya üstü ile Docker ve NVIDIA Container Toolkit.
- `tools/` içindeki betikler için `jq`, `curl` ve Node.js 20 veya üstü.
- Temel imajlar için bir NVIDIA NGC hesabı.
  [NGC Kataloğu](https://catalog.ngc.nvidia.com/) üzerinden kaydolun, ardından
  `docker login nvcr.io` çalıştırın. NGC yaptırım uygulanan ülkelerde kullanılamaz.
- `./models` altında ağırlıklar için disk: model başına yaklaşık 2 GB ile 80 GB.
- Yalnızca `qwen3.8-flash-next-nvfp4` için: ana makinede io_uring açık olmalı
  (`cat /proc/sys/kernel/io_uring_disabled` çıktısı `0`). Modelin konteyneri io_uring'e izin
  veren bir seccomp profiliyle çalışır. Çekirdeği güncel tutun: io_uring sık görülen bir
  çekirdek açığı kaynağıdır. Bkz. [docs/security.md](docs/security.md#seccomp).

## Kurulum

### 1. Depoyu klonlayın ve çalışma dizinlerini oluşturun

```bash
git clone <repository-url>
cd dgx-spark-inference-stack
mkdir -p models manual_download/openai_gpt-oss-encodings_fix
```

### 2. GPT-OSS tokenizer dosyalarını indirin

GPT-OSS imaj derlemesi bunları içine kopyalar ve bunlar olmadan başarısız olur.

```bash
wget https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/cl100k_base.tiktoken
wget https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/o200k_base.tiktoken
```

### 3. Bir çalışma imajı derleyin

Modeller birkaç imaj üzerinde çalışır. Bir model yalnızca imajı yerelde derlenmişse başlar.
GPT-OSS imajı tek bir komuttur ve yaklaşık 20 dakika sürer:

```bash
docker build -t vllm-node-mxfp4 -f custom-docker-containers/vllm-node-mxfp4/Dockerfile .
```

Varsayılan model `muse-glimmer-1.5-30b` `vllm-node-glimmer`, yardımcı model `vllm-node-dflash2`
gerektirir; Gemma modelleri ve `qwen3.8-flash-next-nvfp4` ise `vllm-node-b12x`,
`glm-5.3-flash-maya-s` ise `vllm-node-maya`, `ernie-5.5-flash-ds4`, `mimo-v2.6-flash-ds4` ve `mimo-v2.6-flash-uncensored-ds4` ise `vllm-node-ds4`, Qwen4 modelleri ise `vllm-node-qwen4`, Mistral 5 Nano modelleri `vllm-node-mistral5`, Qwen3.8 27B modelleri ise `vllm-node-next` gerektirir. Bu derlemeler
[docs/runtime-baseline.md](docs/runtime-baseline.md) içindedir.

### 4. Ağırlıkları indirin

Model konteynerlerinin internet erişimi yoktur. Her modelin ağırlıklarını ilk isteğinden önce
indirin. `--list` her modeli, ağırlıklarının olup olmadığını ve imajının derlenip
derlenmediğini gösterir. Erişimi kısıtlı depolar için `HF_TOKEN` ayarlayın.

```bash
bash tools/download-weights.sh --list
bash tools/download-weights.sh gpt-oss-20b
```

### 5. Yığını başlatın

```bash
# Gateway, validator and waker. Models stay down until requested.
docker compose up -d

# Create the containers of the models you built and downloaded, without starting them.
docker compose --profile models up --no-start --no-build vllm-oss20b
```

Servis adları [models.json](models.json) içindeki `container` değerleridir. Tüm imajlar
derlendiğinde, tüm model konteynerlerini oluşturmak için servis adını kaldırın.

## İlk istek

Ağ geçidi yalnızca `127.0.0.1:8009` üzerinde dinler. Uzaktan erişim için portu SSH ile
yönlendirin: bkz. [docs/security.md](docs/security.md#remote-access).

```bash
curl -X POST http://localhost:8009/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${VLLM_API_KEY:-63TestTOKEN0REPLACEME}" \
  -d '{"model": "gpt-oss-20b", "messages": [{"role": "user", "content": "Hello!"}]}'
```

İlk istek modeli başlatır ve birkaç dakika sürebilir. Portu başka makinelere yönlendirmeden
önce depo kökündeki bir `.env` dosyasında kendi `VLLM_API_KEY` değerinizi ayarlayın ve 5.
adımdaki iki komutu yeniden çalıştırın.

Bir modelin sohbetini, akışını ve araç çağrılarını ağ geçidi üzerinden kontrol edin:

```bash
bash tools/test-lane.sh gpt-oss-20b
```

## Modeller

| Model | Rol | Kalite | Bağlam | İmaj |
|---|---|---:|---:|---|
| `muse-glimmer-1.5-30b` | varsayılan, 512K bağlam, düşünme hep açık, görsel ve video, ~47 tok/s (8 akışta 203) | 1.00 | 524288 | `vllm-node-glimmer` |
| `qwen3.8-27b-nvfp4-dflash2` | düşünme açık, görsel ve video, ~39 tok/s | 1.00 | 262144 | `vllm-node-next` |
| `qwen3.8-flash-next-nvfp4` | en zor sorular, ~49 tok/s, GPU'yu tek başına kullanır | 1.00 | 262144 | `vllm-node-b12x` |
| `mistral-5-nano-95b-a7b` | 1M bağlam, düşünme hep açık, görsel, ~62 tok/s (8 akışta 168), GPU'yu tek başına kullanır | 1.00 | 1048576 | `vllm-node-mistral5` |
| `ernie-5.5-flash-ds4` | 280B, metin, ~17 tok/s, aynı anda tek istek | 0.99 | 262144 | `vllm-node-ds4` |
| `gemma4-26b-a4b` | çok dilli sohbet, görsel ve video, ~76 tok/s | 0.98 | 262144 | `vllm-node-b12x` |
| `inkling-2-mini` | düşünme hep açık, görsel, ~38 tok/s | 0.97 | 262144 | `vllm-node-next` |
| `qwen4-35b-a3b-nvfp4` | yük altında en hızlı (8 akışta 210 tok/s), görsel ve video, ~50 tok/s | 0.97 | 262144 | `vllm-node-qwen4` |
| `mimo-v2.6-flash-ds4` | görsel ve ses, 23-33 tok/s, aynı anda tek istek | 0.94 | 262144 | `vllm-node-ds4` |
| `lfm2.5-1.2b` | yardımcı model, yüklü kalır |  | 32768 | `vllm-node-dflash2` |

Kalite: 8 eşzamanlı istekte kıyaslamanın kalite setinden geçilen oran.

[docs/models.md](docs/models.md) 49 modelin tamamını ve sınırlarını listeler.

## Belgeler

- [Mimari](docs/architecture.md): bileşenler, istek akışı, uç noktalar, yaşam döngüsü.
- [Yapılandırma](docs/configuration.md): ortam değişkenleri ve `models.json` alanları.
- [Modeller](docs/models.md): katalog ve her modelin kısıtları.
- [Çalışma temeli](docs/runtime-baseline.md): dokuz imaj ve nasıl derlendikleri.
- [Entegrasyonlar](docs/integrations.md): Cline, OpenCode, pi ve Goose.
- [Güvenlik](docs/security.md): konteyner sıkılaştırma, seccomp, SSH ile uzaktan erişim.
- [Sorun giderme](docs/troubleshooting.md): sık arızalar ve yapılacaklar.
- [İleri kullanım](docs/advanced.md): model ekleme, zamanlayıcı politikası, keep-alive.
- [Hata sözleşmesi](docs/error-contract.md): hata biçimi ve kodlar.
- [ComfyUI ile birlikte çalışma](docs/comfyui-coexistence.md): GPU'yu ComfyUI ile paylaşma.
- [Araçlar](tools/README.md): doğrulama, smoke, soak ve benchmark betikleri.

## Katkı

Pull request'ler memnuniyetle karşılanır. Pull request şablonunu doldurun. Katkılar AGPL-3.0-or-later
altında kabul edilir.

Renovate, Docker temel imaj digest'lerini ve GitHub Actions pin'lerini her ay günceller.
Bir güncellemeyi daha erken almak için Renovate Dependency Dashboard issue'sunda onaylayın.

## Teşekkür

- **Christopher Owen**: GPT-OSS imajının derlendiği MXFP4 vLLM fork'u.
- **eugr**: DFlash2 ve B12X imajlarını derleyen
  [`eugr/spark-vllm-docker`](https://github.com/eugr/spark-vllm-docker).
- **[local-inference-lab](https://github.com/local-inference-lab)**: B12X imajının derlendiği, GB10 çekirdekleri içeren vLLM ve
  FlashInfer fork'ları ile `qwen3.8-flash-next-nvfp4` checkpoint'i.
- **[z-lab](https://huggingface.co/z-lab)**: Qwen3.8 27B ve Gemma 4 modellerinin DFlash taslak modelleri.
- **[harness-hub](https://huggingface.co/harness-hub)**: Qwen3.8 27B için pi, OpenCode ve Hermes harness adaptörleri; Inkling 2 Mini: pi, Hermes, Codex; Qwen4 35B-A3B: pi, OpenCode, Hermes, Codex, dsh, omp ([harness adapters at scale](https://huggingface.co/blog/harness-adapters-at-scale)).
- **[RadixArk](https://huggingface.co/RadixArk/Qwen4-35B-A3B-NVFP4)**: Qwen4 NVFP4 checkpoint'i; **eugr**: Qwen4 tarifi.
- **[tonyd2wild](https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark)**: Qwen4 modellerinin yapılandırmasına ve imajına temel olan, DGX Spark üzerindeki Qwen4 çalışması. Ayrıca `vllm-node-mistral5` imajına temel olan Mistral 5 Nano çalışması ve GB10 yamaları ([Mistral5-NemoChonk-Nano-DGX-Spark](https://github.com/tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark)).
- **[dealignai](https://huggingface.co/dealignai/Qwen4-35B-A3B-UNCENSORED-NVFP4)**: sansürsüz Qwen4 checkpoint'i (DealignAI Community Model License v0.3: yalnızca dahili kullanım).
- **[Google](https://huggingface.co/google/medgemma-2-26B-A4B-it)**: MedGemma 2 (Health AI Developer Foundations kullanım koşulları: doğrulama olmadan klinik kararlar için değil).
- **[Mistral AI](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview)**: Mistral 5 Nano ve üzerinde çalıştığı vLLM çatalı (Mistral 5 Ecosystem Open-Weight License: hizmet olarak model sunan işletmeler ve geliri 1 milyar ABD dolarını aşan şirketler ayrı lisans almalı).
- **[Meta](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4)**: Muse Glimmer 1.5 ve taslak modeli (Apache-2.0, kullanım politikasıyla). Buradaki ayarlar vLLM tarifinden ve [tonyd2wild](https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark) ile [edihasaj](https://github.com/edihasaj/spark-muse-recipe) tarafından yapılan Spark çalışmalarından gelir.
- **[Project Maya](https://github.com/mw00/project-maya)**: GLM-5.3-Flash'i tek bir Spark üzerinde çalıştıran motor ve Maya-S ağırlıkları.
- **[ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs)** (Baekpica): vektör nicemlenmiş ERNIE-5.5-Flash-Preview / MiMo-V2.6-Flash'u tek bir Spark üzerinde çalıştıran motor ve bu ağırlıklar.

## Lisans

AGPL-3.0-or-later. Bkz. [LICENSE](LICENSE). Ticari kullanım serbesttir. Değiştirilmiş bir
sürümü dağıtır veya ağ hizmeti olarak çalıştırırsanız, kaynak kodunu aynı lisansla sunmanız
gerekir.

AGPL'nin 7(b) bölümü kapsamında ek koşul: her kopya ve her değiştirilmiş sürüm,
[NOTICE](NOTICE) içindeki atıf bildirimini korumalıdır.

Bu projeyi fork eder veya değiştirirseniz, değişikliklerinizi GitHub'da yayımlayın ve
[fork ve değişiklik duyurusu](https://github.com/jdaln/dgx-spark-inference-stack/issues/new?template=fork-announcement.yml) ile duyurun. Proje bunu ticari olsun
olmasın herkesten ister. Kodlama ajanları bunu yapmak zorundadır: bkz. [AGENTS.md](AGENTS.md).

Bu dosyalar kendi lisanslarını korur ([LICENSES/](LICENSES/)):

- `custom-docker-containers/vllm-node-mxfp4/Dockerfile`,
  `custom-docker-containers/vllm-node-b12x/b12x-build.patch`,
  `custom-docker-containers/vllm-node-dflash2/vendor-tiktoken.patch`: MIT
  (eugr/spark-vllm-docker).
- `custom-docker-containers/vllm-node-mxfp4/fastsafetensors_mxfp4.patch`,
  `shared/tool_chat_template_gemma4.jinja`: Apache-2.0 (vLLM).
- `custom-docker-containers/vllm-node-b12x/seccomp-io-uring.json`: Apache-2.0 (moby/profiles).
- `custom-docker-containers/vllm-node-mistral5/patches/`: Apache-2.0 (tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark, `patches/NOTICE`).
- `custom-docker-containers/vllm-node-maya/patches/`: MIT (Project Maya, `LICENSES/MIT-project-maya.txt`).
- `shared/gemma4-*-nvfp4-config/`: NVIDIA'nın bu modeller için model lisansları.

2026-10-11'den önce yayımlanan sürümler Apache-2.0 ile yayımlandı ve bu lisansla kullanılabilir
kalır.
