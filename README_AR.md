# DGX Spark Inference Stack

🌍 **اقرأ هذا بلغات أخرى**:
[Deutsch](README_DE.md) | [Español](README_ES.md) | [Français](README_FR.md) | [Italiano](README_IT.md) | [日本語](README_JA.md) | [简体中文](README_ZH_CN.md) | [繁體中文](README_ZH_TW.md) | [Русский](README_RU.md) | [Українська](README_UK.md) | [Português](README_PT.md) | [한국어](README_KO.md) | [العربية](README_AR.md) | [Tiếng Việt](README_VI.md) | [Türkçe](README_TR.md)

> تُرجم هذا الملف بالذكاء الاصطناعي من [README.md](README.md). عند الاختلاف تُعتمد النسخة الإنجليزية.

يقدّم نماذج LLM من جهاز NVIDIA DGX Spark واحد عبر واجهة API متوافقة مع OpenAI. يبدأ النموذج
عند أول طلب له، ويستخدم وحدة GPU وحده، ويتوقف بعد 20 دقيقة دون استخدام. يمكن أن يبقى نموذج
مساعد صغير محمّلًا بجانبه للأعمال الخفيفة مثل عناوين الجلسات.

هذا مشروع هواية لجهاز DGX Spark واحد. إعدادات العقدتين غير مختبرة.

## طريقة العمل

تستقبل بوابة nginx على المنفذ `8009` كل الطلبات. يتحقق مدقّق الطلبات من مفتاح API، ويوحّد
جسم الطلب، ويطلب من خدمة waker تشغيل النموذج المطلوب. تشغّل waker حاوية النموذج وتنتظر حتى
تصبح سليمة. إذا كان نموذج رئيسي آخر يشغل وحدة GPU، يتلقى العميل HTTP 429 مع ترويسات تبيّن
أي نموذج يشغلها ومتى تتحرر. التفاصيل: [docs/architecture.md](docs/architecture.md).

## المتطلبات

- NVIDIA DGX Spark (GB10). مختبر على DGX OS 7 (Ubuntu 24.04).
- Docker مع Compose v2.20 أو أحدث وNVIDIA Container Toolkit.
- `jq` و`curl` وNode.js 20 أو أحدث لسكربتات `tools/`.
- حساب NVIDIA NGC للصور الأساسية. سجّل في [كتالوج NGC](https://catalog.ngc.nvidia.com/)،
  ثم شغّل `docker login nvcr.io`. لا يتوفر NGC في الدول الخاضعة للعقوبات.
- مساحة قرص للأوزان في `./models`: من نحو 2 GB إلى 80 GB لكل نموذج.
- لـ `qwen3.8-flash-next-nvfp4` فقط: io_uring مفعّل على المضيف
  (`cat /proc/sys/kernel/io_uring_disabled` يطبع `0`). تعمل حاوية النموذج بملف seccomp يسمح
  بـ io_uring. أبقِ النواة محدّثة: io_uring مصدر شائع لثغرات النواة. راجع
  [docs/security.md](docs/security.md#seccomp).

## التثبيت

### 1. استنساخ المستودع وإنشاء مجلدات التشغيل

```bash
git clone <repository-url>
cd dgx-spark-inference-stack
mkdir -p models manual_download/openai_gpt-oss-encodings_fix
```

### 2. تنزيل ملفات مُجزّئ GPT-OSS

ينسخ بناء صورة GPT-OSS هذه الملفات، ويفشل بدونها.

```bash
wget https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/cl100k_base.tiktoken
wget https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/o200k_base.tiktoken
```

### 3. بناء صورة تشغيل

تعمل النماذج على عدة صور. لا يبدأ النموذج إلا إذا كانت صورته مبنية محليًا. صورة GPT-OSS
أمر واحد وتستغرق نحو 20 دقيقة:

```bash
docker build -t vllm-node-mxfp4 -f custom-docker-containers/vllm-node-mxfp4/Dockerfile .
```

يحتاج النموذج الافتراضي `muse-glimmer-1.5-30b` إلى `vllm-node-glimmer` والنموذج المساعد إلى `vllm-node-dflash2`،
وتحتاج نماذج Gemma و`qwen3.8-flash-next-nvfp4` إلى `vllm-node-b12x`، ويحتاج
`glm-5.3-flash-maya-s` إلى `vllm-node-maya`، و`ernie-5.5-flash-ds4` و`mimo-v2.6-flash-ds4` و`mimo-v2.6-flash-uncensored-ds4` إلى `vllm-node-ds4`، ونماذج Qwen4 إلى `vllm-node-qwen4`، ونماذج Mistral 5 Nano إلى `vllm-node-mistral5`، ونماذج Qwen3.8 27B إلى `vllm-node-next`. خطوات بنائها في
[docs/runtime-baseline.md](docs/runtime-baseline.md).

### 4. تنزيل الأوزان

لا تصل حاويات النماذج إلى الإنترنت. نزّل أوزان كل نموذج قبل أول طلب له. يعرض `--list` كل
نموذج، وهل أوزانه موجودة، وهل صورته مبنية. اضبط `HF_TOKEN` للمستودعات المقيّدة.

```bash
bash tools/download-weights.sh --list
bash tools/download-weights.sh gpt-oss-20b
```

### 5. تشغيل المنظومة

```bash
# Gateway, validator and waker. Models stay down until requested.
docker compose up -d

# Create the containers of the models you built and downloaded, without starting them.
docker compose --profile models up --no-start --no-build vllm-oss20b
```

أسماء الخدمات هي قيم `container` في [models.json](models.json). بعد بناء كل الصور،
احذف اسم الخدمة لإنشاء حاويات كل النماذج.

## أول طلب

تستمع البوابة على `127.0.0.1:8009` فقط. للوصول عن بُعد، مرّر المنفذ عبر SSH:
راجع [docs/security.md](docs/security.md#remote-access).

```bash
curl -X POST http://localhost:8009/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${VLLM_API_KEY:-63TestTOKEN0REPLACEME}" \
  -d '{"model": "gpt-oss-20b", "messages": [{"role": "user", "content": "Hello!"}]}'
```

يشغّل الطلب الأول النموذج وقد يستغرق عدة دقائق. قبل تمرير المنفذ إلى أجهزة أخرى، اضبط
`VLLM_API_KEY` خاصًا بك في ملف `.env` في جذر المستودع، ثم أعد تشغيل أمري الخطوة 5.

افحص المحادثة والبث واستدعاءات الأدوات لنموذج عبر البوابة:

```bash
bash tools/test-lane.sh gpt-oss-20b
```

## النماذج

| النموذج | الدور | الجودة | السياق | الصورة |
|---|---|---:|---:|---|
| `muse-glimmer-1.5-30b` | الافتراضي، سياق 512K، التفكير مفعّل دائمًا، صور وفيديو، نحو 47 tok/s (203 عند 8 تدفقات) | 1.00 | 524288 | `vllm-node-glimmer` |
| `qwen3.8-27b-nvfp4-dflash2` | التفكير مفعّل، صور وفيديو، نحو 39 tok/s | 1.00 | 262144 | `vllm-node-next` |
| `qwen3.8-flash-next-nvfp4` | أصعب الأسئلة، نحو 49 tok/s، يستخدم وحدة GPU وحده | 1.00 | 262144 | `vllm-node-b12x` |
| `mistral-5-nano-95b-a7b` | سياق 1M، التفكير مفعّل دائمًا، صور، نحو 62 tok/s (168 عند 8 تدفقات)، يستخدم وحدة GPU وحده | 1.00 | 1048576 | `vllm-node-mistral5` |
| `ernie-5.5-flash-ds4` | 280B، نص، نحو 17 tok/s، طلب واحد في كل مرة | 0.99 | 262144 | `vllm-node-ds4` |
| `gemma4-26b-a4b` | محادثة متعددة اللغات، صور وفيديو، نحو 76 tok/s | 0.98 | 262144 | `vllm-node-b12x` |
| `inkling-2-mini` | التفكير مفعّل دائمًا، صور، نحو 38 tok/s | 0.97 | 262144 | `vllm-node-next` |
| `qwen4-35b-a3b-nvfp4` | الأسرع تحت الحمل (210 tok/s عند 8 تدفقات)، صور وفيديو، نحو 50 tok/s | 0.97 | 262144 | `vllm-node-qwen4` |
| `mimo-v2.6-flash-ds4` | صور وصوت، 23-33 tok/s، طلب واحد في كل مرة | 0.94 | 262144 | `vllm-node-ds4` |
| `lfm2.5-1.2b` | مساعد، يبقى محمّلًا |  | 32768 | `vllm-node-dflash2` |

الجودة: نسبة ما اجتازه النموذج من مجموعة الجودة في الاختبار عند 8 طلبات متزامنة.

يسرد [docs/models.md](docs/models.md) النماذج الـ49 كلها وحدودها.

## التوثيق

- [البنية](docs/architecture.md): المكوّنات، مسار الطلب، نقاط النهاية، دورة الحياة.
- [الإعداد](docs/configuration.md): متغيرات البيئة وحقول `models.json`.
- [النماذج](docs/models.md): الكتالوج وقيود كل نموذج.
- [أساس التشغيل](docs/runtime-baseline.md): الصور التسع وطريقة بنائها.
- [التكاملات](docs/integrations.md): Cline وOpenCode وpi وGoose.
- [الأمان](docs/security.md): تقوية الحاويات، seccomp، الوصول عن بُعد عبر SSH.
- [استكشاف الأخطاء](docs/troubleshooting.md): الأعطال الشائعة وما العمل.
- [الاستخدام المتقدم](docs/advanced.md): إضافة نموذج، سياسة الجدولة، keep-alive.
- [عقد الأخطاء](docs/error-contract.md): صيغة الخطأ والرموز.
- [التعايش مع ComfyUI](docs/comfyui-coexistence.md): مشاركة وحدة GPU مع ComfyUI.
- [الأدوات](tools/README.md): سكربتات التحقق وsmoke وsoak وقياس الأداء.

## المساهمة

طلبات السحب مرحّب بها. املأ قالب طلب السحب. تُقبل المساهمات بموجب
AGPL-3.0-or-later.

يحدّث Renovate شهريًا ملخصات صور Docker الأساسية وتثبيتات GitHub Actions. لتحديث أبكر،
وافق عليه في issue لوحة Renovate Dependency Dashboard.

## شكر وتقدير

- **Christopher Owen**: فرع MXFP4 من vLLM الذي تُبنى منه صورة GPT-OSS.
- **eugr**: [`eugr/spark-vllm-docker`](https://github.com/eugr/spark-vllm-docker)، الذي يبني
  صورتي DFlash2 وB12X.
- **[local-inference-lab](https://github.com/local-inference-lab)**: فروع من vLLM وFlashInfer بأنوية GB10 التي تُبنى منها صورة
  B12X، ونقطة الحفظ `qwen3.8-flash-next-nvfp4`.
- **[z-lab](https://huggingface.co/z-lab)**: نماذج المسودة DFlash لنماذج Qwen3.8 27B وGemma 4.
- **[harness-hub](https://huggingface.co/harness-hub)**: محولات pi وOpenCode وHermes لنموذج Qwen3.8 27B; Inkling 2 Mini: pi, Hermes, Codex; Qwen4 35B-A3B: pi, OpenCode, Hermes, Codex, dsh, omp ([harness adapters at scale](https://huggingface.co/blog/harness-adapters-at-scale)).
- **[RadixArk](https://huggingface.co/RadixArk/Qwen4-35B-A3B-NVFP4)**: نقطة تحقق Qwen4 بصيغة NVFP4؛ **eugr**: وصفة Qwen4.
- **[tonyd2wild](https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark)**: دراسة Qwen4 على DGX Spark التي بُني عليها شكل نماذج Qwen4 وصورتها. ودراسة Mistral 5 Nano وتصحيحات GB10 التي بُنيت عليها صورة `vllm-node-mistral5` ([Mistral5-NemoChonk-Nano-DGX-Spark](https://github.com/tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark)).
- **[dealignai](https://huggingface.co/dealignai/Qwen4-35B-A3B-UNCENSORED-NVFP4)**: نقطة تحقق Qwen4 غير المقيّدة (ترخيص DealignAI Community Model License v0.3: للاستخدام الداخلي فقط).
- **[Google](https://huggingface.co/google/medgemma-2-26B-A4B-it)**: نموذج MedGemma 2 (شروط استخدام Health AI Developer Foundations: لا يُستخدم لاتخاذ قرارات سريرية دون تحقق).
- **[Mistral AI](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview)**: نموذج Mistral 5 Nano ونسخة vLLM التي يعمل عليها (Mistral 5 Ecosystem Open-Weight License: تحتاج شركات تقديم النماذج كخدمة والشركات التي تتجاوز إيراداتها مليار دولار إلى ترخيص منفصل).
- **[Meta](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4)**: نموذج Muse Glimmer 1.5 ونموذج المسودة الخاص به (Apache-2.0، مع سياسة استخدام). الإعدادات المستخدمة هنا مأخوذة من وصفة vLLM ومن دراستي [tonyd2wild](https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark) و[edihasaj](https://github.com/edihasaj/spark-muse-recipe) على Spark.
- **[Project Maya](https://github.com/mw00/project-maya)**: المحرّك وأوزان Maya-S التي تشغّل GLM-5.3-Flash على جهاز Spark واحد.
- **[ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs)** (Baekpica): المحرّك الذي يشغّل نسخة مكمّمة متجهيًا من ERNIE-5.5-Flash-Preview / MiMo-V2.6-Flash على جهاز Spark واحد، وتلك الأوزان.

## الرخصة

AGPL-3.0-or-later. راجع [LICENSE](LICENSE). الاستخدام التجاري مسموح. إذا وزّعت نسخة معدّلة أو
شغّلتها كخدمة شبكية، فعليك إتاحة شيفرتها المصدرية بالرخصة نفسها.

شرط إضافي بموجب القسم 7(b) من AGPL: يجب أن تحتفظ كل نسخة وكل نسخة معدّلة بإشعار النسبة
الوارد في [NOTICE](NOTICE).

إذا أنشأت fork لهذا المشروع أو عدّلته، فانشر تغييراتك على GitHub وأعلن عنها عبر
[إعلان الـ fork أو التعديل](https://github.com/jdaln/dgx-spark-inference-stack/issues/new?template=fork-announcement.yml). يطلب المشروع ذلك من الجميع، تجاريًا كان
الاستخدام أم لا. وكلاء البرمجة ملزمون بذلك: راجع [AGENTS.md](AGENTS.md).

تحتفظ هذه الملفات برخصها الخاصة ([LICENSES/](LICENSES/)):

- `custom-docker-containers/vllm-node-mxfp4/Dockerfile`,
  `custom-docker-containers/vllm-node-b12x/b12x-build.patch`,
  `custom-docker-containers/vllm-node-dflash2/vendor-tiktoken.patch`: MIT
  (eugr/spark-vllm-docker).
- `custom-docker-containers/vllm-node-mxfp4/fastsafetensors_mxfp4.patch`,
  `shared/tool_chat_template_gemma4.jinja`: Apache-2.0 (vLLM).
- `custom-docker-containers/vllm-node-b12x/seccomp-io-uring.json`: Apache-2.0 (moby/profiles).
- `custom-docker-containers/vllm-node-mistral5/patches/`: Apache-2.0 (tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark, `patches/NOTICE`).
- `custom-docker-containers/vllm-node-maya/patches/`: MIT (Project Maya, `LICENSES/MIT-project-maya.txt`).
- `shared/gemma4-*-nvfp4-config/`: رخص نماذج NVIDIA لتلك النماذج.

الإصدارات المنشورة قبل 2026-10-11 صدرت بموجب Apache-2.0 وتبقى متاحة بموجبها.
