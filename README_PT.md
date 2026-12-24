# DGX Spark Inference Stack

🌍 **Leia isto em outros idiomas**:
[Deutsch](README_DE.md) | [Español](README_ES.md) | [Français](README_FR.md) | [Italiano](README_IT.md) | [日本語](README_JA.md) | [简体中文](README_ZH_CN.md) | [繁體中文](README_ZH_TW.md) | [Русский](README_RU.md) | [Українська](README_UK.md) | [Português](README_PT.md) | [한국어](README_KO.md) | [العربية](README_AR.md) | [Tiếng Việt](README_VI.md) | [Türkçe](README_TR.md)

> Este ficheiro foi traduzido por uma IA a partir de [README.md](README.md). Em caso de dúvida, vale a versão em inglês.

Serve LLMs a partir de um NVIDIA DGX Spark através de uma API compatível com OpenAI. Um
modelo arranca no primeiro pedido, ocupa a GPU sozinho e para após 20 minutos sem uso. Um
pequeno modelo utilitário pode ficar carregado ao lado para tarefas leves, como títulos de
sessão.

É um projeto pessoal para um único DGX Spark. Configurações com dois nós não foram
testadas.

## Como funciona

Um gateway nginx na porta `8009` recebe todos os pedidos. Um validador de pedidos verifica
a chave de API, normaliza o corpo e pede ao serviço waker que arranque o modelo pedido. O
waker arranca o contentor do modelo e espera até estar saudável. Se outro modelo principal
ocupar a GPU, o cliente recebe HTTP 429 com cabeçalhos que dizem qual é o modelo e quando a
GPU fica livre. Detalhes: [docs/architecture.md](docs/architecture.md).

## Requisitos

- NVIDIA DGX Spark (GB10). Testado em DGX OS 7 (Ubuntu 24.04).
- Docker com Compose v2.20 ou posterior e o NVIDIA Container Toolkit.
- `jq`, `curl` e Node.js 20 ou posterior para os scripts em `tools/`.
- Uma conta NVIDIA NGC para as imagens base. Registe-se no
  [catálogo NGC](https://catalog.ngc.nvidia.com/) e execute `docker login nvcr.io`.
  O NGC não está disponível em países sob sanções.
- Espaço em disco para os pesos em `./models`: de 2 GB a 80 GB por modelo.
- Apenas para `qwen3.8-flash-next-nvfp4`: io_uring ativo no host
  (`cat /proc/sys/kernel/io_uring_disabled` mostra `0`). O contentor do modelo usa um perfil
  seccomp que permite io_uring. Mantenha o kernel atualizado: o io_uring é uma fonte comum de
  exploits do kernel. Veja [docs/security.md](docs/security.md#seccomp).

## Instalação

### 1. Clonar o repositório e criar as diretorias de execução

```bash
git clone <repository-url>
cd dgx-spark-inference-stack
mkdir -p models manual_download/openai_gpt-oss-encodings_fix
```

### 2. Descarregar os ficheiros do tokenizer GPT-OSS

A construção da imagem GPT-OSS copia-os e falha sem eles.

```bash
wget https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/cl100k_base.tiktoken
wget https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken \
  -O manual_download/openai_gpt-oss-encodings_fix/o200k_base.tiktoken
```

### 3. Construir uma imagem de execução

Os modelos correm em várias imagens. Um modelo só arranca se a sua imagem estiver construída
localmente. A imagem GPT-OSS é um único comando e demora cerca de 20 minutos:

```bash
docker build -t vllm-node-mxfp4 -f custom-docker-containers/vllm-node-mxfp4/Dockerfile .
```

O modelo predefinido `muse-glimmer-1.5-30b` precisa de `vllm-node-glimmer`, e o utilitário de
`vllm-node-dflash2`; os modelos Gemma e `qwen3.8-flash-next-nvfp4` precisam de
`vllm-node-b12x`; `glm-5.3-flash-maya-s` precisa de `vllm-node-maya`; `ernie-5.5-flash-ds4`, `mimo-v2.6-flash-ds4` e `mimo-v2.6-flash-uncensored-ds4` precisam de `vllm-node-ds4`; os modelos Qwen4 precisam de `vllm-node-qwen4`; os modelos Mistral 5 Nano precisam de `vllm-node-mistral5`; os modelos Qwen3.8 27B precisam de `vllm-node-next`. Estas construções
estão em [docs/runtime-baseline.md](docs/runtime-baseline.md).

### 4. Descarregar os pesos

Os contentores dos modelos não têm acesso à internet. Descarregue os pesos de cada modelo
antes do primeiro pedido. `--list` mostra cada modelo, se os pesos estão presentes e se a
imagem está construída. Defina `HF_TOKEN` para repositórios de acesso restrito.

```bash
bash tools/download-weights.sh --list
bash tools/download-weights.sh gpt-oss-20b
```

### 5. Arrancar o stack

```bash
# Gateway, validator and waker. Models stay down until requested.
docker compose up -d

# Create the containers of the models you built and downloaded, without starting them.
docker compose --profile models up --no-start --no-build vllm-oss20b
```

Os nomes dos serviços são os valores `container` em [models.json](models.json). Com todas as
imagens construídas, omita o nome do serviço para criar todos os contentores de modelo.

## Primeiro pedido

O gateway escuta apenas em `127.0.0.1:8009`. Para acesso remoto, reencaminhe a porta por SSH:
veja [docs/security.md](docs/security.md#remote-access).

```bash
curl -X POST http://localhost:8009/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${VLLM_API_KEY:-63TestTOKEN0REPLACEME}" \
  -d '{"model": "gpt-oss-20b", "messages": [{"role": "user", "content": "Hello!"}]}'
```

O primeiro pedido arranca o modelo e pode demorar vários minutos. Antes de reencaminhar a
porta para outras máquinas, defina a sua própria `VLLM_API_KEY` num ficheiro `.env` na raiz
do repositório e execute de novo os dois comandos do passo 5.

Verifique o chat, o streaming e as chamadas de ferramentas de um modelo através do gateway:

```bash
bash tools/test-lane.sh gpt-oss-20b
```

## Modelos

| Modelo | Função | Qualidade | Contexto | Imagem |
|---|---|---:|---:|---|
| `muse-glimmer-1.5-30b` | padrão, contexto de 512K, raciocínio sempre ativado, imagens e vídeo, ~47 tok/s (203 com 8 fluxos) | 1.00 | 524288 | `vllm-node-glimmer` |
| `qwen3.8-27b-nvfp4-dflash2` | raciocínio ativado, imagens e vídeo, ~39 tok/s | 1.00 | 262144 | `vllm-node-next` |
| `qwen3.8-flash-next-nvfp4` | perguntas mais difíceis, ~49 tok/s, ocupa a GPU sozinho | 1.00 | 262144 | `vllm-node-b12x` |
| `mistral-5-nano-95b-a7b` | contexto de 1M, raciocínio sempre ativado, imagens, ~62 tok/s (168 com 8 fluxos), ocupa a GPU sozinho | 1.00 | 1048576 | `vllm-node-mistral5` |
| `ernie-5.5-flash-ds4` | 280B, texto, ~17 tok/s, um pedido de cada vez | 0.99 | 262144 | `vllm-node-ds4` |
| `gemma4-26b-a4b` | chat multilíngue, imagens e vídeo, ~76 tok/s | 0.98 | 262144 | `vllm-node-b12x` |
| `inkling-2-mini` | raciocínio sempre ativado, imagens, ~38 tok/s | 0.97 | 262144 | `vllm-node-next` |
| `qwen4-35b-a3b-nvfp4` | o mais rápido sob carga (210 tok/s com 8 fluxos), imagens e vídeo, ~50 tok/s | 0.97 | 262144 | `vllm-node-qwen4` |
| `mimo-v2.6-flash-ds4` | imagens e áudio, 23-33 tok/s, um pedido de cada vez | 0.94 | 262144 | `vllm-node-ds4` |
| `lfm2.5-1.2b` | modelo utilitário, fica carregado |  | 32768 | `vllm-node-dflash2` |

Qualidade: a parte do conjunto de qualidade do benchmark aprovada com 8 pedidos simultâneos.

[docs/models.md](docs/models.md) lista os 49 modelos e os seus limites.

## Documentação

- [Arquitetura](docs/architecture.md): componentes, fluxo dos pedidos, endpoints, ciclo de vida.
- [Configuração](docs/configuration.md): variáveis de ambiente e campos de `models.json`.
- [Modelos](docs/models.md): o catálogo e as restrições de cada modelo.
- [Base de execução](docs/runtime-baseline.md): as nove imagens e como construí-las.
- [Integrações](docs/integrations.md): Cline, OpenCode, pi e Goose.
- [Segurança](docs/security.md): endurecimento dos contentores, seccomp, acesso remoto por SSH.
- [Resolução de problemas](docs/troubleshooting.md): falhas comuns e o que fazer.
- [Uso avançado](docs/advanced.md): adicionar um modelo, política do escalonador, keep-alive.
- [Contrato de erros](docs/error-contract.md): formato de erro e códigos.
- [Convivência com ComfyUI](docs/comfyui-coexistence.md): partilhar a GPU com o ComfyUI.
- [Ferramentas](tools/README.md): scripts de validação, smoke, soak e benchmark.

## Contribuir

Pull requests são bem-vindos. Preencha o modelo de pull request. As contribuições são aceites sob
AGPL-3.0-or-later.

O Renovate atualiza todos os meses os digests das imagens base Docker e os pins das GitHub
Actions. Para antecipar uma atualização, aprove-a na issue Renovate Dependency Dashboard.

## Créditos

- **Christopher Owen**: o fork MXFP4 do vLLM a partir do qual a imagem GPT-OSS é construída.
- **eugr**: [`eugr/spark-vllm-docker`](https://github.com/eugr/spark-vllm-docker), que
  constrói as imagens DFlash2 e B12X.
- **[local-inference-lab](https://github.com/local-inference-lab)**: os forks do vLLM e do FlashInfer com kernels para GB10 a partir
  dos quais a imagem B12X é construída, e o checkpoint `qwen3.8-flash-next-nvfp4`.
- **[z-lab](https://huggingface.co/z-lab)**: os modelos de rascunho DFlash dos modelos Qwen3.8 27B e Gemma 4.
- **[harness-hub](https://huggingface.co/harness-hub)**: os adaptadores de harness para pi, OpenCode e Hermes do Qwen3.8 27B; Inkling 2 Mini: pi, Hermes, Codex; Qwen4 35B-A3B: pi, OpenCode, Hermes, Codex, dsh, omp ([harness adapters at scale](https://huggingface.co/blog/harness-adapters-at-scale)).
- **[RadixArk](https://huggingface.co/RadixArk/Qwen4-35B-A3B-NVFP4)**: o checkpoint NVFP4 do Qwen4; **eugr**: a receita do Qwen4.
- **[tonyd2wild](https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark)**: o estudo do Qwen4 num DGX Spark em que assentam a forma e a imagem dos modelos Qwen4. E o estudo do Mistral 5 Nano e os seus patches para GB10, em que assenta `vllm-node-mistral5` ([Mistral5-NemoChonk-Nano-DGX-Spark](https://github.com/tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark)).
- **[dealignai](https://huggingface.co/dealignai/Qwen4-35B-A3B-UNCENSORED-NVFP4)**: o checkpoint do Qwen4 sem censura (DealignAI Community Model License v0.3: apenas uso interno).
- **[Google](https://huggingface.co/google/medgemma-2-26B-A4B-it)**: MedGemma 2 (termos de uso da Health AI Developer Foundations: não usar em decisões clínicas sem validação).
- **[Mistral AI](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview)**: o Mistral 5 Nano e o fork do vLLM em que corre (Mistral 5 Ecosystem Open-Weight License: negócios de modelo como serviço e empresas com mais de mil milhões de dólares de receita precisam de uma licença à parte).
- **[Meta](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4)**: o Muse Glimmer 1.5 e o seu modelo de rascunho (Apache-2.0, com uma política de utilização). As definições usadas aqui vêm da receita do vLLM e dos estudos em Spark de [tonyd2wild](https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark) e [edihasaj](https://github.com/edihasaj/spark-muse-recipe).
- **[Project Maya](https://github.com/mw00/project-maya)**: o motor e os pesos Maya-S que executam o GLM-5.3-Flash num único Spark.
- **[ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs)** (Baekpica): o motor que executa um ERNIE-5.5-Flash-Preview / MiMo-V2.6-Flash com quantização vetorial num único Spark, e esses pesos.

## Licença

AGPL-3.0-or-later. Veja [LICENSE](LICENSE). O uso comercial é permitido. Se distribuir uma
versão modificada ou a disponibilizar como serviço de rede, tem de oferecer o código-fonte
sob a mesma licença.

Condição adicional ao abrigo da secção 7(b) da AGPL: todas as cópias e versões modificadas
têm de manter o aviso de atribuição de [NOTICE](NOTICE).

Se fizer um fork ou modificar este projeto, publique as alterações no GitHub e anuncie-as com
o [anúncio de fork ou modificação](https://github.com/jdaln/dgx-spark-inference-stack/issues/new?template=fork-announcement.yml). O projeto pede isto a todos, com ou sem uso
comercial. Os agentes de programação têm de o fazer: veja [AGENTS.md](AGENTS.md).

Estes ficheiros mantêm as suas próprias licenças ([LICENSES/](LICENSES/)):

- `custom-docker-containers/vllm-node-mxfp4/Dockerfile`,
  `custom-docker-containers/vllm-node-b12x/b12x-build.patch`,
  `custom-docker-containers/vllm-node-dflash2/vendor-tiktoken.patch`: MIT
  (eugr/spark-vllm-docker).
- `custom-docker-containers/vllm-node-mxfp4/fastsafetensors_mxfp4.patch`,
  `shared/tool_chat_template_gemma4.jinja`: Apache-2.0 (vLLM).
- `custom-docker-containers/vllm-node-b12x/seccomp-io-uring.json`: Apache-2.0 (moby/profiles).
- `custom-docker-containers/vllm-node-mistral5/patches/`: Apache-2.0 (tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark, `patches/NOTICE`).
- `custom-docker-containers/vllm-node-maya/patches/`: MIT (Project Maya, `LICENSES/MIT-project-maya.txt`).
- `shared/gemma4-*-nvfp4-config/`: as licenças de modelo da NVIDIA para esses checkpoints.

As versões publicadas antes de 2026-10-11 saíram sob Apache-2.0 e continuam disponíveis sob
ela.
