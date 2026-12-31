# State Engine (isolado)

Motor de estados client-server do player, extraível como biblioteca independente.
Implementa a arquitetura em 5 camadas (definição declarativa, núcleo puro com
epoch, ponte cliente, ponte servidor com single-flight e strategies) antes de
qualquer integração com o runtime do liveplay.

- Spec: `spec/56-state-engine.md`
- Plano: `docs/plans/2026-12-30-state-engine.md`
- Contrato: `packages/state-engine/contract/` (v1)
- API congelada: `docs/state-engine/api.md`
- Decisões: `docs/state-engine/decisions.md`

Versão do pacote: **0.1.0**. Versão do contrato: **1** (`contractVersion`).
Nenhuma API promete DOM, HTTP, ffmpeg, rede ou relógio real.

## Estrutura

- `contract/` — schemas, charts de referência, vetores e fixtures compartilhados (`vectors/fixtures/*.json`).
- `js/` — pacote `@ravileal/state-engine` (ESM, sem dependências runtime; entrada em `src/index.js`).
- `python/` — pacote `state-engine` / `state_engine` (stdlib apenas; entrada em `state_engine/__init__.py`).
- `test-harness/` — relógio virtual, deferred, observer/transporte falsos, fake server protocolado, fake worker/recording client Python, runner de jornadas JS/Python (`journey-harness.js`/`journey_harness.py`), loopback stdio (`js/stdio-transport.js` + `python/server_stdio.py`), `scenarios/catalog.json` e cenários cliente `client-*.json` (J1–J11), servidor `server-*.json` (J2–J11) e loopback `loopback-*.json` (J1/J4/J5/J6/J10; formato em `docs/state-engine/journeys.md`).
- `scripts/test-all.sh` — roda pytest e `node --test` do módulo e imprime a linha final com contagens reais.
- `scripts/verify-isolation.sh` — varre o núcleo por imports/paths/relógio/timers proibidos, valida metadados sem dependências externas, roda `test-all.sh` numa cópia temporária fora do repo com ambiente limpo e reprova escrita no repositório.

## API pública congelada

A entrada do pacote é o único ponto público; módulos internos (`js/src/*.js`,
`python/state_engine/*.py`) não são superfície congelada e não há barrels
internos. A expansão da superfície por camada (26 exports JS e 36 símbolos
Python) está ratificada sob `contractVersion: 1` em
`docs/state-engine/decisions.md` (ADR-5). Qualquer símbolo novo precisa ser
documentado em `docs/state-engine/api.md`, listado aqui e coberto pelo teste de
API pública.

Exports JS (`@ravileal/state-engine`):

`ProtocolError`, `StatechartError`, `StrategyNotFound`, `bumpEpoch`,
`createCancellationRegistry`, `createDefinition`, `createInitialState`,
`createObserver`, `createReducer`, `createRuntime`, `createStrategies`,
`isCurrentEpoch`, `loadDefinition`, `parseCancel`, `parseRequest`,
`parseResponse`, `playerStrategies`, `serializeCancel`, `serializeRequest`,
`serializeResponse`, `serverStrategies`, `statePath`, `validateCancel`,
`validateRequest`, `validateResponse`, `validateStatechart`.

Exports Python (`state_engine`):

`CancellationRegistry`, `CancellationToken`, `Definition`, `ProtocolError`,
`ServerBridge`, `SingleFlight`, `SingleFlightCancelled`, `SingleFlightClosed`,
`StatechartError`, `Strategies`, `Strategy`, `StrategyNotFound`, `Ticket`,
`bump_epoch`, `create_cancellation_registry`, `create_definition`,
`create_reducer`, `create_server_bridge`, `create_single_flight`,
`create_strategies`, `initial_state`, `is_current_epoch`, `load_definition`,
`parse_cancel`, `parse_request`, `parse_response`, `player_strategies`,
`serialize_cancel`, `serialize_request`, `serialize_response`,
`server_strategies`, `state_path`, `validate_cancel`, `validate_request`,
`validate_response`, `validate_statechart`.

## Instalação e uso

O módulo ainda não é publicado em registry algum (sem release/tag). Use cópia
local/path ou `PYTHONPATH`; o `build-system` setuptools é apenas de build.

JS (ESM, Node >= 18, sem dependências):

```js
import {
  createDefinition,
  createInitialState,
  createReducer,
} from "@ravileal/state-engine";

const definition = createDefinition({ charts });
const state = createInitialState(definition, "clientPlayer");
const reduce = createReducer(definition, "clientPlayer");
const decision = reduce(state, { type: "LOAD" });
```

Python (>= 3.12, stdlib apenas; `PYTHONPATH=packages/state-engine/python` ou
instalação local via build setuptools):

```python
from state_engine import create_definition, create_reducer, initial_state

definition = create_definition([chart])
state = initial_state(definition, "clientPlayer")
reducer = create_reducer(definition, "clientPlayer")
decision = reducer(state, {"type": "LOAD"})
```

Assinaturas, erros, códigos de rejeição e garantias por camada estão em
`docs/state-engine/api.md`. As decisões de arquitetura, portabilidade e
empacotamento estão em `docs/state-engine/decisions.md`.

## Testes e contrato

```bash
bash packages/state-engine/scripts/test-all.sh
bash packages/state-engine/scripts/verify-isolation.sh
node packages/state-engine/scripts/check-contract.mjs
node packages/state-engine/scripts/check-coverage.mjs
node packages/state-engine/scripts/generate-vectors.mjs --check
```

`test-all.sh` sai 0 somente com as duas suítes verdes e termina com
`STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)`. No liveplay ele roda
como passo `state-engine` de `scripts/gate.sh`, antes do pytest/node; falha ou
linha final ausente/inconsistente aborta o gate como `GATE: FAIL state-engine`,
e o sucesso imprime `GATE: PASS <total> tests (pytest <a>, node <b>, state-engine <c>)`.
`check-coverage.mjs`
imprime `coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0`
e `journeys: scenarios=33 transitions_required=35 transitions_covered=35 missing=0`
(valida catálogo, cenários reais, J1–J11, critério crítico derivado dos charts e evidência de steps/expect por transição);
`generate-vectors.mjs --check` confirma que a matriz commitada é reproduzível
a partir dos charts.
`verify-isolation.sh` falha nomeando `forbidden import`, `forbidden reference`,
`forbidden clock/random`, `forbidden timer`, `forbidden dependency` ou
`forbidden repo write` quando o núcleo cita `app.`, `packages/player-ui`,
`test/`, `/home/`, `liveplay`, `time`/`random`/`Math.random`, timers, adiciona
dependência externa nos metadados ou a cópia extraída escreve no repositório.

## Extração

O diretório `packages/state-engine/` é autocontido: `contract/`, `js/` e
`python/` podem ser movidos juntos para outro repositório sem referências ao
liveplay. Passo a passo completo (inventário, decisão sobre `test-harness/` e
`scripts/`, nomes/versões, `contractVersion` e validação da cópia) em
`docs/state-engine/extraction.md`. Resumo:

1. Copie `contract/`, `js/` e `python/` preservando o layout relativo; decida se
   `test-harness/` e `scripts/` vão junto (paridade de testes) ou ficam no repo
   de testes.
2. Mantenha `js/package.json` (`@ravileal/state-engine`, `exports: {".": "./src/index.js"}`,
   sem dependências runtime) e `python/pyproject.toml` (`state-engine` /
   `state_engine`, `dependencies = []`, setuptools só no build).
3. Mantenha `contractVersion: 1` em ambos os metadados e em `Definition` até uma
   mudança de contrato; aponte consumidores só para a entrada do pacote.
4. Rode `bash scripts/test-all.sh` e `bash scripts/verify-isolation.sh` na cópia
   e valide `check-contract.mjs`/`check-coverage.mjs` com o contrato junto.
5. Publicação/tag/release só com decisão explícita do operador; nenhum
   workflow de publicação vive neste módulo.

## Fronteiras

O código em `js/src/` e `python/state_engine/` não importa `app.*`,
`packages/player-ui/*`, `test/*`, DOM, HTTP nem ffmpeg, e não usa relógio ou
random global. O reducer é puro e síncrono; I/O e timers ficam no runtime/bridge
e chegam de volta como eventos filtrados por `epochId`. O `test-harness/` não é
importado pelo código de produção.

## Docs relacionados

- `docs/state-engine/architecture.md` — camadas, fluxo de dados, canais e epoch.
- `docs/state-engine/protocol.md` — chart, evento, efeito, decisão e envelopes JSON.
- `docs/state-engine/runtime-and-bridge.md` — runtime cliente, server bridge, single-flight e cancelamento.
- `docs/state-engine/testing.md` — pirâmide de testes e determinismo.
- `docs/state-engine/journeys.md` — J1–J11 e critério crítico.
- `docs/state-engine/extraction.md` — passo a passo de extração, harness, nomes, versões e validação.
