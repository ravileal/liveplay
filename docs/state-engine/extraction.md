# Extração do módulo state-engine

Passo a passo para levar `packages/state-engine/` para outro repositório ou
publicá-lo como biblioteca independente sem arrastar o runtime do liveplay.
O contrato de isolamento é verificado por
`packages/state-engine/scripts/verify-isolation.sh`; este documento descreve o
que mover, o que decidir sobre o harness e como validar a cópia extraída.

## Inventário

| Caminho | Papel | Vai para a extração? |
|---|---|---|
| `contract/` | schemas, charts v1, vetores e fixtures compartilhados | **Sim**, junto com o código (é a fonte única de comportamento) |
| `js/` | pacote ESM `@ravileal/state-engine` (`src/`, `tests/`, `package.json`) | **Sim**; `js/src/` é produção, `js/tests/` é teste |
| `python/` | pacote Python `state-engine` (`state_engine/`, `tests/`, `pyproject.toml`) | **Sim**; `state_engine/` é produção, `tests/` é teste |
| `test-harness/` | relógio virtual, fakes, journey runner, cenários J1–J11 | Decisão explícita (ver abaixo) |
| `scripts/` | `test-all.sh`, `verify-isolation.sh`, lint/cobertura/vetores | Decisão explícita (ver abaixo) |
| `README.md` | visão do módulo, API e comandos | Sim, se o novo repo tiver docs próprios |
| `docs/state-engine/*` (repo atual) | arquitetura, protocolo, API, testes, decisões, extração | Copiar para `docs/` do novo repo se quiser manter o contrato documental |

O código de produção é somente `js/src/` e `python/state_engine/`. Nenhum dos
dois importa `test-harness/`, `scripts/` ou qualquer caminho do liveplay.

## Decisão sobre o harness de testes

- **Recomendado (paridade completa):** mover `test-harness/` e `scripts/` junto
  com `contract/`, `js/` e `python/`. Assim `test-all.sh`,
  `verify-isolation.sh`, `check-contract.mjs`, `check-coverage.mjs` e
  `generate-vectors.mjs --check` continuam funcionando sem ajustes; os testes
  JS/Python importam o harness por caminho relativo (`../../test-harness/...`)
  e o layout relativo se mantém.
- **Só produção:** mover apenas `contract/`, `js/` e `python/` (e opcionalmente
  `js/tests`, `python/tests`). O harness e os scripts ficam no repo de origem
  ou vão para um repo de testes; nesse caso os testes que dependem de
  `test-harness/` e os scripts de verificação precisam ser movidos/adaptados
  juntos, e o consumidor roda apenas `pytest`/`node --test` do pacote.
- O harness nunca é empacotado como dependência runtime: `js/package.json` não
  declara `dependencies`/`devDependencies`/`peerDependencies` e
  `python/pyproject.toml` declara `dependencies = []`.

## Nome, versão e `contractVersion`

- **JS:** pacote `@ravileal/state-engine`, versão `0.1.0`, ESM (`"type":
  "module"`), entrada única `exports: {".": "./src/index.js"}`. Consumidores
  importam só a entrada pública; submódulos de `js/src/` são internos.
- **Python:** distribuição `state-engine`, módulo `state_engine`, versão
  `0.1.0`, `requires-python = ">=3.12"`, stdlib apenas. O `build-system` usa
  `setuptools>=61`/`setuptools.build_meta` **somente para build**; não há
  dependência runtime. A entrada pública é `state_engine/__init__.py` (`__all__`
  congelado).
- **`contractVersion`:** vale `1` em `js/package.json`, em
  `python/pyproject.toml` (`[tool.state-engine]`) e em `Definition`
  (`contractVersion`/`contract_version`). `contract/` é a fonte única de
  estados, eventos, canais, guardas e transições; mudança de comportamento do
  contrato exige atualizar charts/vetores, os dois lados, os testes de contrato
  e incrementar `contractVersion` (mudança incompatível de API pública também
  exige nova versão do pacote).
- **Publicação:** o módulo não tem workflow de publish, tag ou release. Release
  é decisão explícita do operador e, no ecossistema liveplay, passa pela
  pipeline do hub; o novo repo deve seguir a mesma política.

## Passo a passo

1. **Criar a árvore no destino** preservando o layout relativo:
   `contract/`, `js/`, `python/` (e `test-harness/`, `scripts/`, `README.md` se
   a decisão for paridade completa).
2. **Mover o contrato** `contract/` inteiro (`*.schema.json`, `charts/`,
   `vectors/` incluindo `vectors/fixtures/`). Os loaders recebem o diretório do
   contrato por parâmetro; os testes do módulo o localizam como irmão de `js/`
   e `python/`. Não copiar `VERSION`/`CONTRACT` do liveplay.
3. **Mover o pacote JS** `js/` (`src/`, `tests/`, `package.json`) sem alterar o
   nome `@ravileal/state-engine` nem `contractVersion` sem decisão de versão.
4. **Mover o pacote Python** `python/` (`state_engine/`, `tests/`,
   `pyproject.toml`). Manter `dependencies = []` e o comentário de que
   `setuptools` é build-only.
5. **Resolver o harness** conforme a decisão acima: mover `test-harness/` e
   `scripts/` para o novo repo (paridade) ou removê-los da árvore de produção
   (só produção) e manter os testes no repo de testes.
6. **Remover resíduos locais:** `__pycache__/`, `*.pyc`, `.pytest_cache/`,
   `node_modules/` e artefatos temporários não fazem parte do módulo.
7. **Rodar a suíte na cópia extraída** (ver comandos abaixo) e confirmar que
   `verify-isolation.sh` passa sem referências ao liveplay.
8. **Publicar/nomear** somente depois do aceite: o novo repo pode manter o
   escopo `@ravileal` ou renomear o pacote em `package.json`/`pyproject.toml`
   junto com docs e testes de API; `contractVersion: 1` permanece até uma
   mudança de contrato.

## Validação da extração

Na raiz do módulo extraído (com Node >= 18, Python >= 3.12 e `pytest`):

```bash
bash scripts/test-all.sh
# STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)

bash scripts/verify-isolation.sh
# verify-isolation: PASS extracted test-all

node scripts/check-contract.mjs
# contract: ok charts=2 schemas=2 vectors=12

node scripts/check-coverage.mjs
# coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0
# journeys: scenarios=33 transitions_required=34 transitions_covered=34 missing=0

node scripts/generate-vectors.mjs --check
# vectors: ok count=228
```

O que `verify-isolation.sh` prova:

- **Imports e caminhos proibidos:** `js/src/` e `python/state_engine/` não
  citam `app.*`, `packages/player-ui`, `test/`, `/home/`, `liveplay` nem
  caminhos relativos que escapam do módulo (`../../`). Falhas saem nomeadas como
  `forbidden import` ou `forbidden reference`.
- **Relógio, random e timers:** sem `time`/`random`/`datetime`/`uuid`/`secrets`,
  `Math.random`, `Date`, `performance.now`, `process.hrtime`, `setTimeout`,
  `setInterval`, `setImmediate`, `threading.Timer` ou `asyncio.sleep` no
  núcleo; categorias `forbidden clock/random` e `forbidden timer`.
- **Metadados sem dependências externas:** `js/package.json` não declara
  dependências não vazias (`dependencies`, `devDependencies`,
  `peerDependencies`, `optionalDependencies`, `bundledDependencies`) e
  `python/pyproject.toml` mantém `project.dependencies` vazio/ausente, grupos
  opcionais vazios e `build-system.requires` apenas com `setuptools` build-only;
  falha nomeada como `forbidden dependency`.
- **Cópia fora do repositório:** copia `packages/state-engine/` para um
  diretório temporário e roda `test-all.sh` com cwd temporário e
  `PYTHONPATH`/`PYTHONHOME`/`NODE_PATH`/`NODE_OPTIONS` removidos; o log termina
  em `verify-isolation: PASS extracted test-all`.
- **Sem escrita no repositório:** compara a impressão digital (arquivos,
  tamanhos e mtimes) do repositório/módulo antes e depois da execução extraída;
  qualquer criação, remoção ou alteração falha como `forbidden repo write`.

No repositório do liveplay, o mesmo script também é executado pelo gate da
Onda 4; os testes negativos do próprio script ficam em
`js/tests/unit-harness.test.mjs` (fixtures nas duas linguagens para import,
referência, relógio/random, timer, dependência e escrita no repo, além de um
caso positivo com `test-all.sh` stub que verifica cwd/ambiente).
