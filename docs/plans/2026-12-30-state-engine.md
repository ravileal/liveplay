# Motor de Estados Client-Server (liveplay) — Plano de Implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan phase by phase. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** implementar no `liveplay`, num módulo isolado e extraível (`packages/state-engine/`), a estratégia de motor de estados em 5 camadas (definição declarativa, reducer puro com epoch, ponte cliente com cancelamento/observer, ponte servidor com single-flight/cancelamento, consumo por strategy), com pirâmide completa de testes (unitários, integração, contrato cruzado, jornadas), e só depois integrá-lo ao servidor e ao player com testes equivalentes e E2E real.

**Architecture:** o contrato vive em JSON (`contract/charts/*.json`, `contract/vectors/*.json`) e é a fonte única para duas implementações sem dependências: Python (núcleo + ponte servidor) e JS ESM (núcleo + runtime cliente + strategies). O reducer é puro e síncrono; todo I/O fica no runtime/bridge, entra de volta como evento e é filtrado por `epochId`; efeitos são sempre nomeados por `channel`/`key`; cancelamento ativo atua por canal no cliente e por waiter/key no servidor.

**Tech Stack:** Python 3.12 stdlib, Node.js >=18 ESM (test runner `node --test`), JSON contract/vectors, esbuild apenas no build do player (integração). Sem dependências externas novas no módulo.

**Spec:** `spec/56-state-engine.md`. Docs de apoio a criar/atualizar: `docs/state-engine/architecture.md`, `protocol.md`, `testing.md`, `runtime-and-bridge.md`, `journeys.md`, `api.md`, `extraction.md`, `decisions.md`, `integration-liveplay.md`.

## Global Constraints
- Módulo em `packages/state-engine/**` não importa `app.*`, `packages/player-ui/*`, `test/*`, DOM, HTTP, ffmpeg nem usa relógio/random global.
- Reducer 100% puro e síncrono: assinatura `(state, event) => { state, effects, rejected? }`; sem I/O, timers, mutação de entrada ou exceção silenciosa.
- `epochId` incrementa em eventos de nova intenção; resposta com epoch antigo é rejeitada (`STALE_EPOCH`) sem mudar estado nem gerar efeito.
- Todo efeito tem `channel` e `key` (ou `key` derivada do payload definida no chart); cancelamento ativo por canal no cliente e por waiter/key no servidor.
- `strategy` só descreve visão/intenções; nunca decide transição.
- Testes: antes/durante/depois, asserção positiva + negativa, transição proibida testada, matriz estado × evento 100%, jornadas determinísticas (repetição N) sem vazamento de tokens/observers/timers/workers.
- Nenhuma integração com runtime do liveplay antes da Onda 4 verde; integração atrás de flag default off nas ondas 5/6.
- Docs em português; identificadores, eventos, efeitos, flags e testes em inglês.
- Commits com paths explícitos, sem `git add -A`; sem push/merge/deploy/tag sem ok explícito; release/deploy somente pela pipeline do hub.
- Cada fase: RED (teste falha pelo motivo esperado) → GREEN mínimo → regressão → docs/TODO → reviewer separado read-only → commit.

## Review Focus
1. Resposta assíncrona chegando depois de novo intent/epoch não pode alterar estado, disparar efeito nem mudar a UI (dupla barreira: cancelamento + epoch).
2. Novo pedido no mesmo canal precisa abortar o anterior; cancelar um de vários waiters de single-flight não pode matar o trabalho compartilhado; último cancelamento mata o worker e resultado tardio não é emitido.
3. Evento/transição proibida, evento malformado ou strategy ausente devem ser rejeitados explicitamente, sem crash, deadlock ou deriva silenciosa de estado.
4. `ENDED`/`DISPOSE`/desconexão cancelam todos os canais e limpam timers, observers, tokens e entradas de single-flight; execuções repetidas são determinísticas e sem vazamento.
5. Subestados herdam transições e strategies do pai na ordem correta; path exato não é sombreado; fallback de strategy não mascara estado desconhecido.

---

## Ondas (mapa)

| Onda | Fases | Escopo | Gate de saída |
|---|---|---|---|
| 0 | 0.1–0.3 | fundação, contrato, harness, docs base | skeleton + contract lint + harness determinístico + isolation check |
| 1 | 1.1–1.3 | definição, reducer puro, epoch, charts v1 | unit + contrato JS/Python + matriz estado×evento 100% |
| 2 | 2.1–2.4 | runtime cliente, server bridge, single-flight, strategies, protocolo | unit + integração de componentes + concorrência + contrato |
| 3 | 3.1–3.5 | harness de jornadas, jornadas cliente/servidor/loopback, cobertura | jornadas + matriz transições×jornadas 100% |
| 4 | 4.1–4.4 | API congelada, extração, stress/leak, gate/review | `verify-isolation.sh` + `GATE: PASS` com módulo + reviewer PASS |
| 5 | 5.1–5.4 | integração servidor (`app/stream.py`) atrás de flag | paridade + suíte Python + E2E servidor real |
| 6 | 6.1–6.5 | integração cliente (`player-ui`) atrás de flag, E2E real, rollout gated | paridade + suíte node + `GATE: PASS` + E2E Chromium real + reviewer PASS |

---

## Onda 0 — Fundação, contrato e harness

### Task 0.1 — Esqueleto extraível, runners e sinal de isolamento
**Arquivos (criar):**
- `packages/state-engine/README.md`, `packages/state-engine/contract/`, `packages/state-engine/js/package.json`, `packages/state-engine/python/pyproject.toml`
- `packages/state-engine/js/src/index.js`, `packages/state-engine/python/state_engine/__init__.py`
- `packages/state-engine/test-harness/{js,python}/`, `packages/state-engine/scripts/{test-all.sh,verify-isolation.sh}`
- `packages/state-engine/js/tests/`, `packages/state-engine/python/tests/conftest.py`

**Interfaces:**
- `js/package.json`: `name: "@ravileal/state-engine"`, `type: "module"`, `exports: {".": "./src/index.js"}`, sem dependências runtime.
- `python/pyproject.toml`: projeto `state-engine`, pacote `state_engine`, sem dependências.
- `scripts/test-all.sh`: roda pytest do módulo (`python3 -m pytest packages/state-engine/python/tests -q`) e `node --test packages/state-engine/js/tests/*.test.mjs`; sai 0 somente com os dois verdes e imprime na última linha `STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)` (contagens lidas dos reporters, nunca assumidas).
- `scripts/verify-isolation.sh`: falha se qualquer arquivo de `js/src` ou `python/state_engine` importar/citar `app.`, `packages/player-ui`, `test/`, `/home/`, `liveplay` ou usar `time.random`/`Math.random`/timers no núcleo; copia o módulo para diretório temporário e roda `test-all.sh` de lá.

- [ ] **Step 1 (RED):** criar `js/tests/unit-harness.test.mjs` e `python/tests/test_unit_harness.py` provando que relógio virtual determinístico entrega os mesmos timestamps em duas execuções; criar `verify-isolation` negativo com fixture temporária que importa `app.stream` e esperar falha nomeada `forbidden import`.
- [ ] **Step 2 (GREEN):** criar layout, metadados, harness mínimo (`FakeClock`, `Deferred`, `RecordingObserver`, `FakeTransport`) e scripts; fazer `verify-isolation.sh` passar no módulo limpo e falhar no fixture sujo.
- [ ] **Step 3:** commit local `chore(state-engine): scaffold isolated module and test harness` com paths explícitos.

**Prova de saída:** `bash packages/state-engine/scripts/test-all.sh` verde; `verify-isolation.sh` verde no módulo e vermelho no fixture proibido.

### Task 0.2 — Contrato v1: schemas, charts de referência e lint
**Arquivos (criar):**
- `contract/statechart.schema.json`, `contract/protocol.schema.json`
- `contract/charts/client-player.json`, `contract/charts/server-delivery.json`
- `contract/vectors/` (diretório + README de formato)
- `scripts/check-contract.mjs` (lint determinístico do próprio contrato)

**Interfaces:**
- Chart: `{ id, version, initial, events, channels, states, transitions }`; estado: `{ initial?, history?, entry?, exit?, substates? }`; transição: `{ from, event, guard?, target, startsEpoch?, effects? }`; efeito declarativo: `{ op, channel, key?, args? }`.
- Protocolo: `Event { type, epochId?, payload? }`, `Effect { op, channel, key?, args, epochId }`, `Decision { state: { value, context, epochId }, effects, rejected? }`, `Rejected { code, from, event }`.
- Charts v1: `clientPlayer` (`idle/loading/ready/seeking/stalled/ended/error` com subestados do spec 56) e `serverDelivery` (`idle/checking/producing/serving/cancelled/failed`, `producing` com `running/throttled`).
- Guards referenciadas por nome no chart; na v1 aceitar apenas guardas declarativas de igualdade/existência (`eq`, `ne`, `exists`, `in`), sem `eval`.

- [ ] **Step 1 (RED):** `js/tests/unit-contract.test.mjs` e `python/tests/test_unit_contract.py` com casos: chart válido aceita; `target` inexistente, `event` não declarado, `channel` não declarado, estado inicial ausente e efeito sem `op` rejeitados com códigos estáveis (`UNKNOWN_TARGET`, `UNKNOWN_EVENT`, `UNKNOWN_CHANNEL`, `MISSING_INITIAL`, `MISSING_EFFECT_OP`); chart JS e Python produzem os mesmos códigos.
- [ ] **Step 2 (GREEN):** escrever charts v1, schema/protocolo e lint mínimo compartilhado; rodar `test-all.sh`.
- [ ] **Step 3:** commit `feat(state-engine): define contract, reference charts and protocol vectors skeleton`.

**Prova de saída:** lint e testes de contrato verdes nos dois lados; charts v1 carregam sem erro.

### Task 0.3 — Docs base, spec e TODO
**Arquivos (criar/atualizar):**
- `docs/state-engine/architecture.md` (5 camadas, fronteiras, canais/epoch, extração)
- `docs/state-engine/protocol.md` (formato de chart/evento/efeito/decisão, rejeições, serialização JSON)
- `docs/state-engine/testing.md` (pirâmide, antes/durante/depois, positive/negative, matriz, jornadas, determinismo)
- `TODO.md` (bloco `## SE — motor de estados client-server`)
- `AGENTS.md` (referência aos docs de state-engine)

- [ ] **Step 1:** revisar `spec/56-state-engine.md` + docs contra o contrato v1; corrigir divergências de nomes.
- [ ] **Step 2:** adicionar em `TODO.md` um item pendente por fase (0.1–6.5) com a prova exigida; status inicial `pending`.
- [ ] **Step 3:** commit local de docs.

**Prova de saída:** docs sem contradição com schemas/charts; `TODO.md` lista todas as fases com prova; `AGENTS.md` aponta os docs.

**Gate da Onda 0:** `test-all.sh` verde, `verify-isolation.sh` verde, contract lint verde, docs/TODO atualizados, reviewer read-only PASS nos itens 0.1–0.3.

---

## Onda 1 — Núcleo puro: definição, reducer e epoch

### Task 1.1 — Loader/validador de definição (JS + Python)
**Arquivos:** `js/src/definition.js`, `python/state_engine/definition.py`, `js/tests/unit-definition.test.mjs`, `python/tests/test_unit_definition.py`.
**Interfaces:**
- JS: `validateStatechart(chart) -> throws StatechartError(code, path)`; `createDefinition({ charts, guards }) -> Definition` (congelado); `statePath(def, chartId, path)`.
- Python: `validate_statechart(chart) -> None (raises StatechartError)`; `load_definition(contract_dir) -> Definition`; `state_path(definition, chart_id, path)`.
- Erros sempre com `code` + `path` estáveis e idênticos entre linguagens.

- [ ] **Step 1 (RED):** testes de chart válido e inválidos (referência quebrada, subestado órfão, inicial duplicado, guard desconhecida, ciclo de hierarquia, JSON malformado) nos dois lados; fixture compartilhada em `contract/vectors/fixtures/*.json`.
- [ ] **Step 2 (GREEN):** implementar validação sem I/O além de leitura do arquivo no loader; `validate` não muta o input; definir `StatechartError` com `message` legível e `code/path`.
- [ ] **Step 3:** commit `feat(state-engine): validate declarative statecharts in js and python`.

**Prova:** testes unitários de definição verdes nos dois lados com os mesmos `code/path` para os mesmos fixtures.

### Task 1.2 — Reducer puro + epoch + rejeições explícitas
**Arquivos:** `js/src/reducer.js`, `js/src/epoch.js`, `python/state_engine/reducer.py`, `python/state_engine/epoch.py`, testes `unit-reducer`, `unit-epoch`, `contract-vectors` (base).
**Interfaces:**
- JS: `createReducer(definition) -> (state, event) => Decision`; `createInitialState(definition, chartId) -> State`; `isCurrentEpoch(state, event) -> bool`; `bumpEpoch(state) -> State`.
- Python: `create_reducer(definition) -> Callable[[State, Event], Decision]`; `initial_state(definition, chart_id) -> State`; `is_current_epoch(state, event) -> bool`; `bump_epoch(state) -> State`.
- `State = { value, context, epochId }`; `Decision = { state, effects }` + `rejected: { code, from, event }` opcional; `STATE_UNCHANGED` invariante em rejeição.
- Efeitos de `entry`/`exit`/transição preservam ordem declarada; `startsEpoch: true` incrementa epoch antes de montar efeitos; resposta com `event.epochId != state.epochId` gera `STALE_EPOCH` before de qualquer efeito.

- [ ] **Step 1 (RED):** matriz JSON em `contract/vectors/reducer-matrix.json` com todas as combinações estado × evento dos dois charts (esperado: transição válida com estado/efeitos, ou rejeição com código); testes JS/Python percorrem a matriz inteira. Casos dedicados: epoch incrementa em `SEEK`; resposta com epoch antigo rejeitada; transição proibida `INVALID_TRANSITION`; `entry`/`exit` efeitos na ordem; estado/contexto de entrada não são mutados; reducer não acessa `Date`, `Math.random`, `setTimeout`, `threading`, `socket`, arquivo.
- [ ] **Step 2 (GREEN):** implementar reducer/epoch mínimos; `Decision.state` é sempre cópia; `rejected` traz `from`, `event.type`, `code`.
- [ ] **Step 3:** commit `feat(state-engine): pure reducer with epoch guard and explicit rejections`.

**Prova:** matriz estado × evento 100% executada nos dois lados; testes de pureza verdes; nenhum teste só de caminho feliz.

### Task 1.3 — Conformidade cruzada JS ↔ Python e relatório de cobertura
**Arquivos:** `js/tests/contract-vectors.test.mjs`, `python/tests/test_contract_vectors.py`, `scripts/check-coverage.mjs`, docs `docs/state-engine/protocol.md` atualizado.
**Interfaces:** `contract/vectors/*.json` com campos `id`, `chart`, `state`, `event`, `expect` (estado/efeitos/rejeição); ambos os lados carregam os mesmos vetores e comparam saída normalizada.

- [ ] **Step 1 (RED):** teste que falha se algum par estado × evento do chart não tiver vetor; teste que compara a serialização canônica da `Decision` JS e Python (mesmo JSON após ordenação de chaves).
- [ ] **Step 2 (GREEN):** gerar/validar matriz completa; `check-coverage` imprime `coverage: states=<n> transitions=<n> forbidden=<n> covered=<n> missing=0`.
- [ ] **Step 3:** docs de charts/semântica em `docs/state-engine/protocol.md`; commit `test(state-engine): cross-language contract vectors and transition coverage`.

**Prova:** `coverage` com `missing=0`; vetores cruzados verdes; contagens registradas no TODO.

**Gate da Onda 1:** unit + contract + coverage verdes; `test-all.sh`; reviewer PASS.

---

## Onda 2 — Pontes de entrega e consumo (ainda sem liveplay)

### Task 2.1 — Runtime cliente: cancellation registry, observer, fila de eventos
**Arquivos:** `js/src/cancellation.js`, `observer.js`, `runtime.js`; `js/tests/unit-cancellation.test.mjs`, `unit-observer.test.mjs`, `integration-runtime.test.mjs`.
**Interfaces:**
- `createCancellationRegistry() -> { start(channel, run), cancel(channel), cancelAll(), activeChannels() }`; `run({ signal })` recebe `AbortSignal`; iniciar no mesmo canal aborta o token anterior antes de iniciar o novo.
- `createObserver() -> { subscribe(fn), emit(entry), clear(), size }`; falha de assinante é capturada e reportada sem interromper os demais.
- `createRuntime({ definition, chartId, transport, clock, id, observer }) -> { dispatch(event), getState(), subscribe(fn), dispose() }`; `transport.send(effect, { signal, epochId, key, channel }) -> Promise<Event>`.
- Runtime: reducer síncrono; efeitos executados apenas pelo runtime; respostas assíncronas sempre re-entram na fila como evento; `dispatch` serializa (sem intercalar dois reducers); `dispose` cancela canais, ignora respostas tardias, limpa observer/timers.

- [ ] **Step 1 (RED):** testes com fake transport/clock: efeito inicia ao entrar no estado (ANTES: nenhum token; DURANTE: 1 token ativo com signal não abortado; DEPOIS: resposta aplicada e token inativo); novo `SEEK` no mesmo canal aborta signal anterior e só 1 canal ativo; resposta do pedido abortado que resolve depois entra como evento e não muda estado/observer; observer recebe `{previousState,state,event,effects}` e unsubscribe para notificações; listener que lança não derruba fila; disposição zera `activeChannels`/timers/assinaturas e ignora promise pendente; dispatch reentrante do observer não reordena estado.
- [ ] **Step 2 (GREEN):** implementar runtime/cancellation/observer; commits `feat(state-engine): client runtime with per-channel cancellation and observer`.
- [ ] **Step 3:** rodar `node --test packages/state-engine/js/tests/*.test.mjs`; sem importar DOM/rede.

**Prova:** testes de integração do runtime com fake transport/clock, antes/durante/depois e positivo/negativo verdes; zero token/timer ativo após dispose.

### Task 2.2 — Server bridge: single-flight + cancelamento por waiter/key
**Arquivos:** `python/state_engine/cancellation.py`, `single_flight.py`, `server_bridge.py`; `python/tests/test_unit_cancellation.py`, `test_integration_single_flight.py`, `test_integration_server_bridge.py`.
**Interfaces:**
- `SingleFlight.submit(key, waiter, factory) -> Ticket`; `factory(signal)` executa worker uma vez por `key`; `cancel(ticket) -> bool`; `stats() -> {active_keys, active_work, waiters, cancelled}`; quando o último waiter sai, seta `signal`/cancel event e não entrega resultado.
- `ServerBridge(definition, workers, emit, clock=None) -> { submit(event), cancel(channel, epoch_id=None), close(), stats() }`; `workers[op](effect, signal) -> Event`; bridge usa chart `serverDelivery` por `key`/canal, aplica single-flight em efeitos chaveados e emite eventos de resposta (`SEGMENT_READY`/`SEGMENT_FAILED`) somente se o pedido ainda é atual.
- Cancelamento por novo epoch no mesmo canal cancela tickets antigos; desconexão = `cancel` do waiter; `close()` cancela tudo e limpa mapas.

- [ ] **Step 1 (RED):** testes com workers bloqueados em `threading.Event`/barreiras: 5 pedidos mesma key → 1 worker, 5 respostas iguais; key diferente → 2 workers paralelos; cancela 1 waiter → trabalho continua e os 4 restantes recebem; cancela último → `signal` setado, worker encerra, `emit` não recebe resultado tardio; erro do worker é compartilhado por todos os waiters e limpa entrada; pedido novo depois de cancelamento/erro executa worker novo; `stats()` retorna zero após conclusão/close; timeout/quebra de worker não trava.
- [ ] **Step 2 (GREEN):** implementar `SingleFlight` com lock/condição (sem busy-wait) e `ServerBridge` integrando reducer/worker/cancelamento; commits `feat(state-engine): server bridge with single-flight and cancellation`.
- [ ] **Step 3:** regressão dos testes unitários; checar `stats()` e exceções propagadas.

**Prova:** integração concorrente determinística com barreiras; worker único por key; cancelamento do último waiter comprovado por signal + ausência de emissão.

### Task 2.3 — Consumo por Strategy (JS + Python)
**Arquivos:** `js/src/strategies.js`, `python/state_engine/strategies.py`; `unit-strategies.test.mjs`, `test_unit_strategies.py`.
**Interfaces:**
- `createStrategies(table) -> { resolve(statePath) -> Strategy, render(state) -> View }`; resolução por path exato e fallback para pai (`ready.playing` → `ready`); caminho ausente lança `StrategyNotFound` com path; `Strategy` só expõe `view` e `intents` (funções puras que devolvem eventos; sem acesso ao reducer/estado mutável).
- Mapas de referência: `playerStrategies` (todos os estados/subestados de `clientPlayer`) e `serverStrategies` (todos de `serverDelivery`).

- [ ] **Step 1 (RED):** teste itera todos os estados declarados nos charts e exige strategy direta ou herdada; estratégia filha sobrescreve pai; estado desconhecido falha explicitamente; render não altera estado nem chama reducer (spy negativo); intents devolvem somente `{type,payload}` esperados; positivo/negativo por estado (o que aparece e o que não aparece na view).
- [ ] **Step 2 (GREEN):** implementar registry e mapas de referência; commit `feat(state-engine): state-indexed strategies for client and server`.

**Prova:** 100% dos estados com strategy resolvida; nenhum `if/else` por estado; testes de cada variante e ausência.

### Task 2.4 — Protocolo/serialização e integração fakes cliente↔servidor
**Arquivos:** `contract/vectors/protocol.json`, testes `contract-protocol.test.mjs`, `test_contract_protocol.py`, `js/tests/integration-client-server.test.mjs`, `docs/state-engine/runtime-and-bridge.md`.
**Interfaces:** envelope JSON estrito para request (`{channel, key, epochId, event}`), cancel (`{channel, epochId?}`), response (`{event}`); validação rejeita campos faltantes/extras/tipos errados com códigos estáveis; fake server em JS (`test-harness/js/scripted-server.js`) simula single-flight/latência/out-of-order usando o protocolo.

- [ ] **Step 1 (RED):** vetores de protocolo válidos/inválidos nos dois lados; jornada mínima no runtime cliente contra fake server: `SEEK` → request → pending → ready; resposta de epoch antigo descartada; cancelamento de canal não afeta outro canal; roundtrip JSON preserva campos.
- [ ] **Step 2 (GREEN):** implementar validação/serialização e fake server; ajustar contrato; commit `test(state-engine): protocol conformance and client-server fake integration`.
- [ ] **Step 3:** escrever `docs/state-engine/runtime-and-bridge.md` (fluxo, cancelamento, single-flight, invariantes).

**Prova:** vetores de protocolo JS/Python idênticos; integração cliente↔server fake com lag/out-of-order verde.

**Gate da Onda 2:** unit + integrações + protocolo verdes; `test-all.sh`; `check-coverage` ainda 100% para reducer; reviewer PASS.

---

## Onda 3 — Jornadas de domínio e validação de cenários reais

### Task 3.1 — Harness de jornadas e catálogo de cenários
**Arquivos:** `test-harness/js/{scripted-server,fake-clock}.js`, `test-harness/python/{fake_worker,recording_client}.py`, `test-harness/scenarios/catalog.json`, docs `docs/state-engine/journeys.md` (inicial).
**Interfaces:** cenário JSON `{id, side, domain, steps:[{action, at, args}], expect:{before, during, after, positive, negative}}`; runner determinístico com snapshot de estado/efeitos/observer/tokens/workers; relógio virtual e barreiras; `catalog.json` mapeia jornadas J1–J11 e transições cobertas.

- [ ] **Step 1 (RED):** teste do harness roda o mesmo cenário duas vezes e exige snapshots idênticos (determinismo); cenário com efeito atrasado prova avanço de relógio sem sleeps reais.
- [ ] **Step 2 (GREEN):** implementar harness e catálogo vazio/parcial; commit `test(state-engine): deterministic journey harness and scenario catalog`.

**Prova:** harness determinístico, sem `sleep` real; snapshots antes/durante/depois disponíveis.

### Task 3.2 — Jornadas cliente (módulo isolado)
**Arquivos:** `js/tests/journey-client.test.mjs`, `test-harness/scenarios/client-*.json`, `docs/state-engine/journeys.md`.
**Cenários obrigatórios:** J1 cold start → load → manifest → playing; J2 seek dentro do buffer pousa direto; J3 seek além da fronteira → waiting → ready; J4 seek para trás em gap (regressão do bug) pede segmento alvo, não mantém pedidos antigos, pousa no alvo; J5 rajada/arraste de seek (40 movimentos → 1 commit) último alvo vence; J6 resposta atrasada de epoch antigo não muda estado/UI; J7 pausa/retoma e throttle sem estado inconsistente; J8 falha transitória → retry → ready e falha terminal → error; J9 cancelamento/desconexão libera canal; J10 `ENDED`/`DISPOSE` cancela tudo e zera tokens/timers/observers; J11 prefetch em canal separado é cancelado/preemptado por seek atual (sem fila de prioridade ainda).

- [ ] **Step 1 (RED):** escrever cenários com asserções antes/durante/depois e positivo/negativo; falhar onde o runtime ainda não implementa contrato (ex.: J4/J5/J6/J10).
- [ ] **Step 2 (GREEN):** corrigir runtime/strategies até todas as jornadas passarem; sem criar caminho especial de teste no código de produção.
- [ ] **Step 3:** repetir cada cenário N=5 vezes no mesmo processo e comparar snapshots; commit `test(state-engine): client journey scenarios`.

**Prova:** todas as jornadas cliente verdes, repetição determinística, zero vazamentos após dispose.

### Task 3.3 — Jornadas servidor (módulo isolado)
**Arquivos:** `python/tests/test_journey_server.py`, `test-harness/scenarios/server-*.json`, docs `journeys.md`.
**Cenários obrigatórios (lado servidor):** J2/J3/J4 (checking → producing → serving; gap/restart; single-flight no mesmo trecho); J5 (rajada: um worker por key, pedidos antigos cancelados por epoch/channel); J6 (resposta de epoch antigo não emitida); J7 (throttle pausa/retoma por demanda, histerese como estados `running`/`throttled`); J8 (falha do worker → failed, retry novo); J9 (desconexão/último waiter cancela worker e limpa single-flight); J10 (close/ENDED cancela tudo e zera stats); J11 (prefetch worker cancelado por seek atual).

- [ ] **Step 1 (RED):** cenários com worker fake bloqueado/atrasado e snapshots antes/durante/depois; asserção negativa de que pedido cancelado não gera `emit`.
- [ ] **Step 2 (GREEN):** ajustar `ServerBridge`/`SingleFlight` até cumprir; registrar contagens/estado de workers.
- [ ] **Step 3:** commit `test(state-engine): server journey scenarios`.

**Prova:** jornadas servidor verdes com single-flight/cancelamento/throttle observados; `stats()` zera ao final.

### Task 3.4 — Loopback cruzado JS ↔ Python (stdio determinístico)
**Arquivos:** `test-harness/python/server_stdio.py`, `test-harness/js/stdio-transport.js`, `js/tests/journey-loopback.test.mjs`, `test-harness/scenarios/loopback-*.json`.
**Interfaces:** `server_stdio.py` lê comandos JSON-lines (`submit`, `cancel`, `advance`, `close`, `snapshot`) e responde eventos/snapshots; `StdioTransport` no lado JS envia comandos e controla o relógio virtual dos dois lados por `advance` com ack; nenhum sleep real.

- [ ] **Step 1 (RED):** subir `server_stdio.py` pelo teste Node e rodar J1, J4 (seek para trás em gap), J5, J6, J10; exigir snapshots dos dois lados coerentes (mesmo alvo, resposta velha descartada, worker cancelado, zero stats/tokens no fim).
- [ ] **Step 2 (GREEN):** implementar harness stdio e loopback; corrigir divergências de protocolo sem duplicar semântica no lado JS.
- [ ] **Step 3:** commit `test(state-engine): cross-language loopback journeys`.

**Prova:** loopback Node→Python verde e determinístico; logs de sidecar ausentes; processo filho encerrado ao final.

### Task 3.5 — Cobertura de jornadas e docs finais da onda
**Arquivos:** `scripts/check-coverage.mjs` (estende), `docs/state-engine/journeys.md`, `js/tests/contract-coverage.test.mjs`, `python/tests/test_coverage.py`.
**Interfaces:** relatório `journeys: scenarios=<n> transitions_required=<m> transitions_covered=<k> missing=0`; falha se algum estado/transição crítico ou jornada obrigatória não tiver cenário/asserção.

- [ ] **Step 1 (RED):** teste que remove uma transição/cenário de um fixture e espera `missing>0` com ID nomeado.
- [ ] **Step 2 (GREEN):** fechar matriz estados × transições × jornadas; documentar cada J1–J11 com antes/durante/depois e negativo.
- [ ] **Step 3:** commit `test(state-engine): journey coverage matrix and docs`.

**Prova:** `missing=0` para transições e jornadas; docs `journeys.md` completos; contagens no TODO.

**Gate da Onda 3:** unit + integração + contrato + jornadas cliente/servidor/loopback + cobertura 100%; reviewer PASS.

---

## Onda 4 — Endurecimento, extração e gate do módulo

### Task 4.1 — API congelada e packaging extraível
**Arquivos:** `packages/state-engine/README.md`, `js/package.json`, `python/pyproject.toml`, `js/src/index.js`, `python/state_engine/__init__.py`, `js/tests/unit-public-api.test.mjs`, `python/tests/test_unit_public_api.py`, `docs/state-engine/api.md`, `docs/state-engine/decisions.md`.
**Interfaces:** APIs públicas congeladas (exports explícitos, sem barrels internos): JS `validateStatechart`, `createDefinition`, `createInitialState`, `createReducer`, `bumpEpoch`, `isCurrentEpoch`, `createCancellationRegistry`, `createObserver`, `createRuntime`, `createStrategies`; Python equivalentes; versão do contrato `contractVersion: 1`, versão do pacote `0.1.0`; nenhuma API promete DOM/HTTP/ffmpeg.
- [ ] **Step 1 (RED):** teste de API pública lista exports permitidos e falha em export acidental/símbolo não documentado; teste de importação em processo limpo (`PYTHONPATH` do pacote; `node -e import`).
- [ ] **Step 2 (GREEN):** organizar exports/pacote; escrever `api.md` (assinaturas/erros/garantias) e `decisions.md` (duas linguagens + contrato JSON, por que não lib única; opções descartadas).
- [ ] **Step 3:** commit `chore(state-engine): freeze public api and packaging metadata`.

### Task 4.2 — Prova de isolamento/extração
**Arquivos:** `scripts/verify-isolation.sh` (inclui a cópia para fora do repo), `docs/state-engine/extraction.md`, `packages/state-engine/README.md`.
**Interfaces/Passos:**
- [ ] **Step 1 (RED):** `verify-isolation.sh` deve detectar import proibido, path absoluto/home, dependência externa em package.json/pyproject e uso de clock/random no reducer; copiar `packages/state-engine` para `/tmp` (diretório temporário) e rodar `test-all.sh` com `PYTHONPATH`/cwd fora do liveplay; falha se tocar arquivo do repo.
- [ ] **Step 2 (GREEN):** corrigir qualquer acoplamento; documentar em `extraction.md` o passo a passo (mover `contract/`, `js/`, `python/`, remover `test-harness` ou movê-lo para repo de testes, publicar/nomear pacotes, versionamento do contrato).
- [ ] **Step 3:** commit `test(state-engine): prove module isolation and extraction`.

### Task 4.3 — Estresse, vazamento e determinismo
**Arquivos:** `js/tests/integration-stress.test.mjs`, `python/tests/test_integration_stress.py`.
- [ ] **Step 1 (RED):** testes de 500–1000 seeks/rajadas no runtime e single-flight: após cada rajada, `activeChannels=0`, `observer.size` igual ao inicial, `SingleFlight.stats()` zero, nenhum timer pendente, nenhum worker vivo; repetir jornada J4/J5 20× e comparar hashes de snapshots; tempo limitado (sem sleep).
- [ ] **Step 2 (GREEN):** corrigir vazamentos/ordem; registrar contagens no TODO; commit `test(state-engine): stress, leak and determinism checks`.

### Task 4.4 — Gate do liveplay com o módulo + review de onda
**Arquivos:** `scripts/gate.sh` (novo passo `state-engine` rodando `bash packages/state-engine/scripts/test-all.sh` antes do pytest/node; linha final `GATE: PASS <total> tests (pytest <a>, node <b>, state-engine <c>)` com contagens lidas dos reporters), docs/TODO.
- [ ] **Step 1 (RED):** adicionar passo ao gate e provar que um teste do módulo falhando derruba a run com `GATE: FAIL state-engine` (falha injetada e revertida).
- [ ] **Step 2 (GREEN):** rodar `bash scripts/gate.sh` com `ESBUILD_BIN` disponível e confirmar `GATE: PASS` com contagens antigas + módulo; rodar `verify-isolation.sh` e `check-coverage`.
- [ ] **Step 3:** reviewer separado read-only revisa diffs de todas as ondas 0–4, cobertura, docs, ban-list; corrigir achados; commit final e atualizar TODO com provas medidas; worktree/branch conforme regra (merge/push só com ok explícito).

**Gate da Onda 4:** `GATE: PASS` incluindo módulo, `verify-isolation` verde, `coverage missing=0`, stress/leak verde, reviewer PASS, API/extração/ADRs documentados.

---

## Onda 5 — Integração no servidor do liveplay (`app/stream.py`)

> Só começar com a Onda 4 fechada. Flag `LIVEPLAY_STATE_ENGINE=1` (default `0`); com flag desligada o caminho e a suíte atuais são intocados.

### Task 5.1 — Adapter servidor e empacotamento na imagem
**Arquivos:** `app/state_engine_adapter.py` (criar), `app/stream.py` (pontos de delegação mínimos), `app/Dockerfile` (copiar `packages/state-engine/python/state_engine` e `packages/state-engine/contract` para a imagem), `test/test_state_engine_adapter.py`.
**Interfaces:**
- `StateEngineAdapter` traduz operações existentes para eventos/efeitos/estados do chart `serverDelivery`: `ensure_hls`, `hls_seek_demand` (o restart de seek roda dentro desse worker via `_restart_at_locked_impl`), `_update_throttle_locked` (observação), `_coalesce`/wait de segmento, `stop_session`/cancelamento, `hls_ready_file`/503; workers chamam as funções reais de `app/stream.py` (dono único das decisões de remux/HLS; adapter não reimplementa ffmpeg/playlist).
- `StreamEngine` mantém assinaturas públicas e rotas; com flag `1`, métodos delegam ao adapter; com `0`, o caminho legado permanece funcional (ressalva: o bugfix incondicional `_gap_duration` vale nos dois caminhos; ver notas de rulings).
- `GET /api/health` continua reportando `version`/`contract` sem mudança; `CONTRACT` não sobe por adição interna.

- [ ] **Step 1 (RED):** `test/test_state_engine_adapter.py` com cenários unitários do adapter (mapeamento evento→efeito, cancelamento, throttle, restart, erro) e um teste que força flag `1` e falha se adapter não estiver conectado; teste de imagem/Dockerfile confirma presença do módulo/contrato no contexto.
- [ ] **Step 2 (GREEN):** implementar adapter mínimo atrás da flag; copiar módulo/contrato na imagem; rodar `pytest test/test_state_engine_adapter.py -q`.
- [ ] **Step 3:** commit `feat(server): add state-engine adapter behind flag`.

### Task 5.2 — Paridade servidor: caminho antigo × engine
**Arquivos:** `test/test_state_engine_server_parity.py`, ajustes em testes existentes só para parametrizar flag se necessário, `docs/state-engine/integration-liveplay.md` (seção servidor).
- [ ] **Step 1 (RED):** paridade para: `hls_seek_demand` (alvo pronto, gap atrás, além da fronteira, inválido), throttle pause/resume/kill, espera/coalescing de segmento 503/200, stop/cancelamento de sessão, restart/backoff, erro de spawn; comparar estado observável (status HTTP, segmentos/playlists, `requested_segment`, run atual, workers vivos, sem efeitos duplicados) entre flag 0 e 1.
- [ ] **Step 2 (GREEN):** corrigir adapter/mapeamento até paridade; rodar suítes de HLS existentes com flag 0 e os cenários-chave com flag 1; registrar contagens.
- [ ] **Step 3:** commit `test(server): state-engine parity with existing remux/seek path`.

**Prova:** paridade verde nos dois modos; suíte Python completa sem regressão com flag 0; subconjunto crítico verde com flag 1.

### Task 5.3 — E2E servidor real (ffmpeg/arquivo real, sem UI)
**Arquivos:** `test/test_state_engine_server_e2e.py`, `docs/state-engine/integration-liveplay.md`.
- [ ] **Step 1 (RED):** subir `app/main.py` real com `LIVEPLAY_STATE_ENGINE=1`, mídia gerada por ffmpeg, e provar por HTTP/arquivos: play inicial, seek para frente no produzido, seek para frente além da fronteira (restart), seek para trás em gap (segmento alvo passa a responder 200, requests antigos não repetem), throttle pausa/retoma, desconexão/cancelamento para worker e limpa single-flight. Medir antes/durante/depois com asserção positiva e negativa.
- [ ] **Step 2 (GREEN):** corrigir adapter até E2E passar; provar `stats`/workers zerados após stop/close; registrar evidências.
- [ ] **Step 3:** commit `test(server): real ffmpeg state-engine e2e`.

**Prova:** E2E servidor real verde; requests/segmentos medidos; nenhum worker órfão.

### Task 5.4 — Docs/contrato servidor + review
**Arquivos:** `CONTRACT.md` (seção StreamEngine/flag/pontos de delegação), `README.md` (arquitetura/fluxo), `docs/hls-seek-and-remux.md` (cross-link), `docs/state-engine/integration-liveplay.md`, `TODO.md`.
- [ ] **Step 1:** documentar flag, rollback (desligar flag volta ao caminho legado do engine; `_gap_duration` é bugfix incondicional do legado, então o rollback não é byte-a-byte), mapeamento estado↔remux/HLS, limites (sem fila de prioridade/worker pool ainda).
- [ ] **Step 2:** rodar `bash scripts/gate.sh` verde (`GATE: PASS`), `pytest` completo; reviewer separado read-only por item; corrigir achados; commit `docs(server): document state-engine integration and rollback`.

**Gate da Onda 5:** paridade + E2E servidor + `GATE: PASS` + reviewer PASS; flag default off.

---

## Onda 6 — Integração no player UI + E2E real completo

> Só começar com a Onda 5 fechada. Flag `stateEngine` no `mount`/engine (`options.stateEngine`, default `false`; `?stateEngine=1` apenas dev/E2E). Com flag off o comportamento e a suíte atuais são a referência.

### Task 6.1 — Adapter cliente e strategies do player
**Arquivos:** `packages/player-ui/src/state-engine-adapter.js` (criar), `packages/player-ui/src/engine.js`/`index.js` (pontos de delegação mínimos), `packages/player-ui/dist/*` (rebuild), `test/state-engine-adapter.test.mjs`, `test/state-engine-journey.test.mjs`, `docs/state-engine/integration-liveplay.md` (seção cliente).
**Interfaces:**
- Adapter traduz eventos de hls.js/video/controles (`LOAD`, `MANIFEST_READY`, `PLAY`, `PAUSE`, `SEEK`, `BUFFER_EMPTY`, `BUFFER_READY`, `FAILED`, `ENDED`, `DISPOSE`) para o runtime; efeitos do chart `clientPlayer` chamam as funções existentes do player (`seekTo`, `hls.startLoad`, `hls.loadSource`, `sendSeekDemand`, `cancelSeek`, `refreshLoading`, `stopSession`) via transporte/executor; strategies fornecem view/intenções para chrome/loading/seekguard sem decidir transição.
- Cancelamento ativo aborta fetch/hls loads por canal (`seek`/`manifest`/`prefetch`) e `destroy()` faz `dispose` + `stopSession()`; `epochId` do reducer descarta respostas/events atrasados mesmo se o abort perder corrida.
- Nenhuma mudança visual pretendida; se houver, carregar `web-design-guidelines`, cobrir o checklist de 16 itens de componente de front (itens não aplicáveis declarados com motivo) e tirar prints Chromium (regra de front).

- [ ] **Step 1 (RED):** testes com `dom-stub`/fake fetch/hls: adapter mapeia cada evento/efeito; seek dispara 1 POST de demanda + `startLoad`; resposta antiga não muda estado; drag 40 movimentos = 1 commit; dispose cancela canais e chama stop; `stateEngine=false` mantém comportamento antigo. Jornadas de cliente no player UI espelhando J1–J11 do módulo (unit adapter, integração, jornada), com antes/durante/depois e positivo/negativo.
- [ ] **Step 2 (GREEN):** implementar adapter/estratégias atrás da flag; rebuild `dist/`; rodar `node --test test/state-engine-adapter.test.mjs test/state-engine-journey.test.mjs` e regressão dos testes existentes.
- [ ] **Step 3:** commit `feat(player): integrate state-engine behind flag`.

### Task 6.2 — Paridade/regressão do player (flag off × on)
**Arquivos:** `test/test_state_engine_player_parity.test.mjs`/`test/state-engine-journey.test.mjs`, suítes existentes.
- [ ] **Step 1 (RED):** rodar os cenários críticos existentes (`seekguard`, `seek-demand`, `spinner-playing`, `player-chrome`, `skip-intro`, `player-ui`) nos dois modos, comparando estado observável: seeks/requests, `video.currentTime` final, `seekPending`/spinner/hold, loading/ready, sem requests duplicados, estado final de controles.
- [ ] **Step 2 (GREEN):** corrigir divergências; manter 100% dos testes existentes verdes com flag off e cenários-chave verdes com flag on.
- [ ] **Step 3:** commit `test(player): parity and regression for state-engine adapter`.

**Prova:** suíte node completa verde com flag off; paridade/regressão verde com flag on; dist reconstruído e determinístico (mesmo sha em rebuild).

### Task 6.3 — E2E real Chromium + servidor + ffmpeg
**Arquivos:** `test/browser/state_engine_e2e.js` (harness seguindo `test/browser/README.md` / skill de repro), `docs/state-engine/integration-liveplay.md` (evidências).
- [ ] **Step 1 (RED/medir antes):** harness sobe servidor real (flag on) + ffmpeg real + Chromium, player com `?stateEngine=1`; medir no modo flag off e on: 1) play inicial; 2) seek para frente dentro do produzido; 3) seek para trás em gap (caso do bug: alvo ~4:22, requests ao segmento alvo e pouso no alvo, não retorno ao avançado); 4) seek além da fronteira; 5) arraste 40 passos → 1 POST/commit; 6) pausa/retomada com throttle; 7) rajada/seek storm; 8) destroy cancela sessão/worker. Cada um com snapshot antes/durante/depois, positivo/negativo, requests de segmento e posição final; prints se UI mudar.
- [ ] **Step 2 (GREEN):** corrigir até todos os cenários passarem com flag on e sem regressão flag off; salvar evidências/results no relatório e `TODO.md`.
- [ ] **Step 3:** commit `test(player): real chromium e2e for state-engine integration`.

**Prova:** E2E real com números medidos (posição, segmentos, requests, spinner/loading, cancelamentos); `GATE: PASS`; nenhuma regressão flag off.

### Task 6.4 — Docs/contrato, gate e reviewer
**Arquivos:** `CONTRACT.md` (player/stream engine/flag/rollback), `README.md`, `docs/hls-seek-and-remux.md`, `docs/state-engine/integration-liveplay.md`, `AGENTS.md` (referência), `TODO.md`.
- [ ] **Step 1:** documentar flag, mapa de estados/eventos/efeitos do player, rollback, decisão de default (manter off até decisão explícita), e como rodar E2E.
- [ ] **Step 2:** `bash scripts/gate.sh` (`GATE: PASS`) + `verify-isolation.sh` + cobertura; reviewer separado read-only por item; corrigir achados; commit final `docs: document state-engine integration`.

**Gate da Onda 6:** paridade + E2E Chromium real + `GATE: PASS` + reviewer PASS; flag default off; sem deploy.

### Task 6.5 — Rollout (somente com ok explícito do operador)
- [ ] **Step 1:** com ok explícito, decidir default da flag e preparar commit/release; release/deploy **somente** pela pipeline `liveplay-release` do hub (nunca build/compose manual), com acompanhamento até todos os estágios verdes.
- [ ] **Step 2:** após deploy autorizado, provar no host com repro real (seek para trás em gap e cenários críticos) e `/api/health` na versão nova; registrar evidências; rollback documentado = flag off + release anterior via pipeline.
- [ ] **Step 3:** limpar worktrees/branches temporárias; registrar status/provas no TODO.

**Critério final:** ondas 0–4 entregues como módulo isolado testado/extraível; ondas 5–6 integradas com paridade e E2E real; qualquer release/deploy só com ok explícito e pipeline do hub.

---

## Notas de rulings (revisão final whole-branch)

- **Falha HLS transitória em `loading`**: o chart `clientPlayer` agora tem transições guardadas
  `loading + FAILED` (transitório → `loading.buffering` com efeito `start-load`/`scheduleRetry`;
  terminal → `error`), em paridade com o auto-retry legado; a matriz/vetores/cobertura e os testes
  JS↔Python foram regenerados.
- **`_gap_duration`**: absorção do drift (segmento real curto no GAP seguinte) é bugfix de
  corretude aplicado incondicionalmente nos dois caminhos (flag on/off); rollback = flag off volta
  ao comportamento do engine legado, exceto esse bugfix. Não é gateada pela flag.
- **Restart de seek**: `_restart_at_locked` não é ponto de delegação do adapter; o caminho morto
  (`restart_at_locked`/`kind: "restart"`/deferred branch) foi removido. Restarts rodam dentro do
  worker de `hls_seek_demand` via `_restart_at_locked_impl` (dono único, sob `StreamEngine._lock`),
  com checagem de cancelamento antes de `_spawn_locked`.
- **Limpeza/bridge**: `ServerBridge.forget(key)` faz cancelamento dos tickets + `RESET` + remoção
  de `_states`; operações são esquecidas no `finally`, timeout cancela worker/ticket antes do
  cleanup, `stop_session` incrementa geração de sessão (followers não tomam posse/re-submetem) e
  `StreamEngine.close()` é o teardown de produção.
- **J11/prefetch**: permanece capacidade genérica do módulo com charts mínimos de teste
  (`clientPrefetch`/`serverPrefetch`); a produção v1 não tem path de prefetch e não há alegação de
  prefetch em produção.
- **`chrome.setLoading(false)`**: limpa `is-unknown` do anel oculto também com a flag desligada;
  correção de paridade/determinismo no DOM observável, sem mudança visual/layout.
- **`_worker_check`**: captura `Exception` (não `BaseException`).
