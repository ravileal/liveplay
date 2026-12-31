# API pública — state-engine

Superfície pública congelada do módulo isolado `packages/state-engine/`. A
fonte de comportamento é `spec/56-state-engine.md` + `contract/`; este documento
descreve assinaturas, erros, garantias e fronteiras entre as camadas.

## Versão e empacotamento

| Item | JS | Python |
|---|---|---|
| Pacote | `@ravileal/state-engine` | `state-engine` (import `state_engine`) |
| Versão do pacote | `0.1.0` | `0.1.0` |
| `contractVersion` | `1` (`package.json` e `Definition`) | `1` (`pyproject.toml` e `Definition.contract_version`) |
| Entrada pública | `js/src/index.js` (`exports["."]`) | `python/state_engine/__init__.py` (`__all__`) |
| Runtime deps | nenhuma (`dependencies` ausente) | nenhuma (`dependencies = []`, stdlib only) |
| Build | ESM nativo, Node `>= 18` | `requires-python >= 3.12`; `setuptools>=61` é **build-only** |

A lista de exports é explícita e fechada: `js/tests/unit-public-api.test.mjs` e
`python/tests/test_unit_public_api.py` falham com `UNDOCUMENTED_EXPORT` para
símbolo acidental e `MISSING_EXPORT` para símbolo documentado ausente. Os
módulos internos (`definition`, `reducer`, `epoch`, `transition`, `protocol`,
`strategies`, `cancellation`, `observer`, `runtime`, `single_flight`,
`server_bridge`) não são superfície congelada e não há barrels internos.

**Ratificação (`contractVersion: 1`).** A revisão da Task 4.1 ratificou esta
superfície expandida — 26 exports JS e 36 símbolos Python, incluindo
protocolo, loader/erros, strategies de referência e a ponte servidor Python —
em vez de podar para os 10 nomes JS listados como representativos no brief. A
lista completa, agrupada por camada, o motivo (APIs públicas necessárias às
ondas 5/6; deep imports devem permanecer internos) e a consequência de contrato
(allowlists exatas; adição exige atualizar `api.md`/`README.md`/testes e
remoção/renome exige novo `contractVersion`) estão registrados em
`docs/state-engine/decisions.md` (ADR-5, seção "API pública congelada
ratificada"). As seções por camada abaixo são a lista autoritativa em
detalhe.

Nenhuma API promete DOM, HTTP, rede, ffmpeg, relógio real ou `random` global.
I/O de contrato fica no loader (`loadDefinition`/`load_definition`, somente
leitura de arquivos JSON) e I/O de execução fica no transporte/worker injetados
pelo consumidor.

## Convenções de contrato

Os tipos canônicos estão em `contract/protocol.schema.json` e os estados/eventos
de referência em `contract/charts/*.json` (formato em `docs/state-engine/protocol.md`).

- **State:** `{ value: string, context: object, epochId: int >= 0 }`.
- **Event:** `{ type: string, epochId?: int >= 0, payload?: object }`.
- **Effect:** `{ op: string, channel: string, key: string, args: object, epochId: int }`.
- **Decision:** `{ state, effects, rejected? }`; quando `rejected` existe,
  `{ code, from, event }` e o estado de entrada é devolvido sem alteração.
- **Rejeições (dados, não exceções):**
  - `INVALID_STATE` — estado malformado; `state` devolvido é o de entrada.
  - `INVALID_TRANSITION` — evento inválido, estado desconhecido no chart ou
    transição sem match/guarda; sem efeitos.
  - `STALE_EPOCH` — `event.epochId` presente e diferente do `state.epochId`
    normalizado; sem mudança de estado nem efeitos.
  - `BRIDGE_CLOSED` — `ServerBridge.submit` após `close()`.
- **Erros de argumento:** `TypeError` para tipo inválido nos dois idiomas; no
  Python, `ValueError` para valor fora do domínio (canal vazio, `epochId`
  negativo etc.) quando a API valida o domínio.

### Erros públicos

| Erro | Onde | Campos | Quando |
|---|---|---|---|
| `StatechartError` | JS e Python | `code`, `path`, `message` | validação de chart/definição (`INVALID_CHART`, `DUPLICATE_CHART_ID`, `UNKNOWN_CHART`, `UNKNOWN_STATE`, `MISSING_INITIAL`, `INVALID_GUARD`, `UNKNOWN_TARGET`, `MISSING_EFFECT_KEY`, `MISSING_EFFECT_OP`, `MISSING_CONTRACT_FILE`, ...) |
| `StrategyNotFound` | JS e Python | `path`, `code = "STRATEGY_NOT_FOUND"` | `resolve`/`render` sem strategy no caminho exato nem nos ancestrais |
| `ProtocolError` | JS e Python | `code`, `path`, `message` | envelopes/JSON inválidos (`INVALID_ENVELOPE`, `MISSING_FIELD`, `UNKNOWN_FIELD`, `INVALID_FIELD`, `INVALID_JSON`, `DUPLICATE_KEY`) |
| `SingleFlightCancelled` | Python | `key`, `waiter` | `Ticket.wait()` de ticket cancelado |
| `SingleFlightClosed` | Python | — | `SingleFlight.submit()` após `close()` |
| `TimeoutError` | Python | — | `Ticket.wait(timeout=...)` sem conclusão |

Os códigos e `path` de `StatechartError` e `ProtocolError` são estáveis e
idênticos entre JS e Python (vetores em `contract/vectors/`).

## JavaScript (`@ravileal/state-engine`)

### Camada 1 — definição declarativa

- `validateStatechart(chart) -> undefined`: valida o chart sem mutar a entrada;
  lança `StatechartError` no primeiro problema (código/path estáveis).
- `createDefinition({ charts, guards } = {}) -> Definition`: aceita lista ou
  mapa de charts, valida, mescla `guards`, rejeita `id` duplicado e devolve
  objeto congelado em profundidade `{ contractVersion: 1, charts, guards }`
  (cópias profundas da entrada). Erros: `StatechartError`.
- `loadDefinition(contractDir) -> Definition`: lê somente
  `<contractDir>/charts/*.json` em ordem de nome, faz parse estrito e delega a
  `createDefinition`; única API com leitura de arquivo. Erros:
  `StatechartError` (`MISSING_CONTRACT_FILE`, JSON inválido, validação).
- `statePath(definition, chartId, statePathValue) -> { chartId, path, state, parent, initial, children }`
  (objeto congelado; `parent`/`initial` podem ser `null`, `children` é lista
  congelada). Erros: `StatechartError` `UNKNOWN_CHART`/`UNKNOWN_STATE`.
- `StatechartError`: classe `extends Error` com `name = "StatechartError"`,
  `code`, `path`, `message`.

### Camada 2 — núcleo puro

- `createInitialState(definition, chartId) -> State`: estado inicial folha do
  chart com `{ value, context: {}, epochId: 0 }`. Erros: `StatechartError`
  `UNKNOWN_CHART`/`MISSING_INITIAL`/`UNKNOWN_STATE`.
- `createReducer(definition, chartId = null) -> (state, event) => Decision`:
  função pura e síncrona. Com `chartId = null` aceita qualquer chart da
  definição (seleção determinística entre charts); com `chartId` explícito
  restringe ao chart (erro `UNKNOWN_CHART`). Nunca muta `state` ou `event`,
  nunca lança em entrada malformada (rejeita com código), devolve cópia nova do
  estado e efeitos na ordem declarada (`exit`, `entry`, transição) com `op`,
  `channel`, `key` resolvida, `args` copiados e `epochId` novo.
- `bumpEpoch(state) -> State`: devolve cópia com `epochId + 1` e `context`
  clonado; não muta a entrada. Erros: `TypeError` para estado/epoch inválido.
- `isCurrentEpoch(state, event) -> boolean`: `true` quando `event` não é
  objeto ou não carrega `epochId`; quando carrega, exige `event.epochId` igual
  ao `state.epochId` normalizado (inteiro `>= 0`). `state.epochId`
  ausente/inválido ou `event.epochId` diferente/inválido devolve `false` e o
  reducer rejeita `STALE_EPOCH`.

### Camada 3 — ponte cliente

- `createCancellationRegistry() -> { start, cancel, cancelAll, activeChannels }`:
  - `start(channel, run)`: exige string não vazia e `run` função; aborta o
    token anterior do mesmo canal **antes** de chamar `run({ signal })`;
    devolve o retorno de `run`; promise libera o canal ao assentar; erro
    síncrono de `run` libera o canal e propaga.
  - `cancel(channel) -> boolean`; `cancelAll() -> number`;
    `activeChannels() -> string[]` (ordenado).
- `createObserver(options = {}) -> { subscribe, emit, clear, size }`:
  - `options` aceita função `onError` ou `{ onError? }`.
  - `subscribe(fn) -> unsubscribe()`; `emit(entry) -> Error[]` notifica em
    ordem de inscrição, isola exceção de assinante (chama `onError` opcional) e
    devolve os erros coletados; `clear()` remove assinaturas; `size` é o número
    de assinaturas ativas. Erros de argumento: `TypeError`.
- `createRuntime({ definition, chartId, transport, clock, id, observer } = {}) -> Runtime`:
  - Exige `chartId` explícito (`StatechartError UNKNOWN_CHART`), `transport.send(effect, { signal, epochId, key, channel })`
    (senão `TypeError`); `clock` opcional é validado mas o runtime não agenda
    timers; `observer` opcional pode expor `subscribe`/`emit` ou `record`.
  - Devolve `{ dispatch(event), getState(), subscribe(fn), activeChannels(), dispose() }`.
  - Fila serializada: `dispatch` reduz de forma síncrona, executa efeitos,
    notifica observer (`{ previousState, state, event, effects }`, somente em
    transição aceita) e devolve `getState()` (cópia profunda). Dispatch
    reentrante do observer entra na fila e não reordena o evento atual.
  - Efeito `op: "cancel"` é atendido pelo próprio runtime
    (`cancellation.cancel(channel)`) e nunca vai ao transporte; demais efeitos
    abrem token no canal (novo efeito no mesmo canal aborta o anterior).
  - Resposta do transporte reentra como evento via microtarefas; nunca altera
    estado diretamente; epoch antigo é rejeitado `STALE_EPOCH` sem efeito nem
    observer.
  - `ENDED` aceito que chega a `ended` cancela todos os canais, notifica e
    limpa observers/assinaturas; novo `LOAD` continua possível.
  - `dispose(event?)` é idempotente: cancela canais pré-existentes, aplica o
    evento `DISPOSE` (ou o evento explícito passado em `dispose(event)`, ex.:
    `{type:'DISPOSE', payload:{position}}` para satisfazer o exit de `seeking`)
    com signal novo não rastreado para efeitos de teardown, ignora respostas
    tardias, limpa fila/observers; `subscribe` após dispose lança `Error`;
    `dispatch` após dispose é ignorado.

### Protocolo de transporte (JS)

- `ProtocolError`: classe `extends Error` com `code`, `path`, `message`.
- `validateRequest`: `validateRequest(value) -> { channel, key, epochId, event }`.
- `validateCancel`: `validateCancel(value) -> { channel, epochId? }`.
- `validateResponse`: `validateResponse(value) -> { event }`.
  Os três validam envelopes estritos sem mutar a entrada, normalizando
  `epochId` integral e clonando `payload`. Erros: `ProtocolError` com códigos da
  tabela acima.
- `parseRequest`, `parseCancel`, `parseResponse`: `parseX(text)` faz parse JSON
  estrito (rejeita chave duplicada, conteúdo extra, JSON inválido) + validate;
  mesma tabela estável de códigos.
- `serializeRequest`, `serializeCancel`, `serializeResponse`:
  `serializeX(value)` devolve JSON compacto canônico (chaves ordenadas
  recursivamente, UTF-8 sem escape ASCII, números no formato
  `Number::toString` ECMAScript), idêntico byte a byte ao Python;
  `parse(serialize(x))` preserva o envelope normalizado.

### Camada 5 — consumo por strategy

- `createStrategies(table) -> { resolve(statePath), render(state) }` (objeto
  congelado): tabela `{ [statePath]: { view, intents } }`; cada entrada aceita
  somente `view` (função) e `intents` (mapa de funções); `resolve` busca o
  caminho exato e depois o ancestral mais próximo; `render` clona o estado
  antes de passar à view, não chama intents nem reducer e não muta a entrada.
  Caminho ausente lança `StrategyNotFound`; argumentos inválidos lançam
  `TypeError`.
- `StrategyNotFound`: classe `extends Error` com `code = "STRATEGY_NOT_FOUND"`
  e `path`.
- `playerStrategies`: mapa congelado de referência com strategies dos 13
  estados/subestados de `clientPlayer`.
- `serverStrategies`: mapa congelado de referência com strategies dos 8
  estados/subestados de `serverDelivery`.

## Python (`state_engine`)

### Camada 1 — definição declarativa

- `StatechartError(Exception)`: atributos `code`, `path`, `message`.
- `Definition`: dataclass congelado com `charts`, `guards`,
  `contract_version = 1`; devolvido por `create_definition`/`load_definition`.
- `validate_statechart(chart) -> None`: valida sem mutar a entrada; lança
  `StatechartError` no primeiro problema.
- `create_definition(charts, guards=None) -> Definition`: aceita `dict`, `list`
  ou `tuple` de charts, mescla `guards`, rejeita `id` duplicado, clona a entrada
  e devolve `Definition` (cópias profundas). Erros: `StatechartError`.
- `load_definition(contract_dir) -> Definition`: lê `<contract_dir>/charts/*.json`
  em ordem de nome e delega a `create_definition`; única leitura de arquivo.
  Erros: `StatechartError` (`MISSING_CONTRACT_FILE`, JSON inválido, validação).
- `state_path(definition, chart_id, path) -> dict`: chaves `chart_id`, `path`,
  `state`, `parent`, `initial`, `children`. Erros: `StatechartError`
  `UNKNOWN_CHART`/`UNKNOWN_STATE`.

### Camada 2 — núcleo puro

- `initial_state(definition, chart_id) -> dict`: `{ "value", "context": {}, "epochId": 0 }`
  com a folha inicial do chart. Erros: `StatechartError`
  `UNKNOWN_CHART`/`MISSING_INITIAL`/`UNKNOWN_STATE`.
- `create_reducer(definition, chart_id=None) -> callable(state, event) -> decision`:
  pura e síncrona; mesma semântica e códigos de rejeição do JS
  (`INVALID_STATE`, `INVALID_TRANSITION`, `STALE_EPOCH`); não muta entradas,
  não lança para estado/evento malformado e devolve efeitos com `op`, `channel`,
  `key`, `args` copiados e `epochId`.
- `bump_epoch(state) -> dict`: cópia com `epochId + 1` e `context` clonado;
  entrada não é mutada. Erros: `TypeError` (`bool` não é epoch válido).
- `is_current_epoch(state, event) -> bool`: mesma guarda do JS (`event` não-dict
  ou sem `epochId` é atual; com `epochId`, exige inteiro `>= 0` igual ao
  `state.epochId` normalizado — state epoch ausente/inválido ou evento com
  epoch diferente/inválido devolve `False`).

### Camadas 3–4 — cancelamento, single-flight e ponte servidor

- `CancellationToken`: handle de um escopo ativo com `channel`, `key`,
  `epoch_id`, `op`, `signal` (`threading.Event`), propriedade `cancelled`,
  `is_set()`, `wait(timeout=None) -> bool` e `cancel() -> bool`.
- `CancellationRegistry`: registro thread-safe por escopo opcional
  `channel`/`key`/`op`/`epoch_id`. Métodos: `register(...) -> CancellationToken`,
  `start(channel, run=None, *, key=None, epoch_id=None, op=None)` (registra e,
  com `run`, chama `run({"signal", "token", "channel", "op", "key", "epoch_id"})`
  liberando o token no `finally`), `release(token) -> bool`,
  `cancel_token(token) -> bool`, `cancel(channel, epoch_id=None, *, key=None, op=None) -> bool`,
  `cancel_all() -> int`, `active_channels() -> list[str]`,
  `active_tokens(channel=None) -> list[CancellationToken]`.
- `create_cancellation_registry() -> CancellationRegistry`: factory.
- `SingleFlight`: single-flight por `key` hashable com um worker por chave.
  - `submit(key, waiter, factory) -> Ticket`: `factory(signal_event)` roda em
    thread única por key; waiters simultâneos compartilham resultado/erro;
    chave inválida/não-hashable ou `factory` não-callable lança
    `ValueError`/`TypeError`; após `close()` lança `SingleFlightClosed`.
  - `cancel(ticket) -> bool`: remove só aquele waiter; último waiter sinaliza
    o worker e suprime resultado tardio.
  - `stats() -> { active_keys, active_work, waiters, cancelled }` e
    `close(timeout=1.0) -> None` (cancela tudo, limpa mapas e faz join dos
    workers fora do lock).
- `Ticket`: handle de waiter com `id`, `key`, `waiter`, `result`, `error`,
  `cancelled`, `done`; `cancel() -> bool`, `add_done_callback(fn)`,
  `wait(timeout=None) -> result` (lança `SingleFlightCancelled`, erro do worker
  ou `TimeoutError`).
- `SingleFlightCancelled(Exception)`: atributos `key`, `waiter`.
- `SingleFlightClosed(RuntimeError)`: lançado em `submit` após `close()`.
- `create_single_flight() -> SingleFlight`: factory.
- `ServerBridge(definition, workers, emit, clock=None, chart_id="serverDelivery")`:
  ponte servidor por `key` derivada do payload (`segment`) usando o chart
  escolhido; `workers` é mapa `op -> callable(event, signal_event)` e `emit`
  recebe eventos de resposta.
  - `submit(event) -> Decision`: reduz por key, despacha efeitos para
    single-flight e devolve cópia da decision; evento inválido devolve rejeição
    `INVALID_TRANSITION`; após `close()` devolve `BRIDGE_CLOSED`.
  - `get_state(key) -> State`: cópia do estado corrente (inicial se ausente).
  - `cancel(channel, epoch_id=None) -> int`: cancela waiters ativos do canal
    (e epoch opcional), levando a key a `CANCEL`; retorna número de cancelados.
  - `close() -> None`: idempotente; cancela waiters, limpa mapas e faz join.
  - `stats() -> { active_keys, active_work, waiters, cancelled }`: zero após
    conclusão/cancelamento/`close()`.
  - Emissão só ocorre enquanto key/epoch do registro ainda é atual; resultado
    tardio de pedido cancelado/substituído não é emitido.
- `create_server_bridge(definition, workers, emit, clock=None, chart_id="serverDelivery") -> ServerBridge`:
  factory equivalente ao construtor.

### Protocolo de transporte (Python)

- `ProtocolError(Exception)`: atributos `code`, `path`, `message`.
- `validate_request`: `validate_request(value) -> dict`.
- `validate_cancel`: `validate_cancel(value) -> dict`.
- `validate_response`: `validate_response(value) -> dict`.
  Os três usam os mesmos envelopes/regras/códigos do JS, sem mutar a entrada;
  normalizam `epochId` integral e clonam `payload`.
- `parse_request`, `parse_cancel`, `parse_response`: `parse_x(text)` faz parse
  JSON estrito (chave duplicada, conteúdo extra, JSON inválido) + validate.
- `serialize_request`, `serialize_cancel`, `serialize_response`:
  `serialize_x(value)` devolve JSON compacto canônico idêntico byte a byte ao
  JS, incluindo formatação de números compatível com `Number::toString` do
  ECMAScript.

### Camada 5 — consumo por strategy

- `Strategy`: dataclass congelado com `view` (callable) e `intents` (mapeamento
  somente leitura de callables).
- `Strategies`: registry imutável com `resolve(state_path) -> Strategy` e
  `render(state) -> dict` (clona o estado antes da view, não chama intents nem
  reducer, não muta a entrada).
- `StrategyNotFound(Exception)`: atributos `path`, `code = "STRATEGY_NOT_FOUND"`.
- `create_strategies(table) -> Strategies`: valida tabela
  `{ state_path: { "view": callable, "intents": dict } }` ou `Strategy`;
  caminho exato tem precedência sobre ancestral; ausente lança
  `StrategyNotFound`; argumentos inválidos lançam `TypeError`.
- `player_strategies`: mapeamento somente leitura dos 13 estados/subestados de
  `clientPlayer`.
- `server_strategies`: mapeamento somente leitura dos 8 estados/subestados de
  `serverDelivery`.

## Fronteiras entre camadas

| Camada | Responsabilidade | APIs públicas | Nunca faz |
|---|---|---|---|
| 1. Definição | chart declarativo, validação e loader | `validateStatechart`, `createDefinition`, `loadDefinition`, `statePath`, `StatechartError`; `validate_statechart`, `create_definition`, `load_definition`, `state_path`, `Definition`, `StatechartError` | lógica imperativa, `eval`, mutar entrada |
| 2. Núcleo puro | reducer/epoch/guardas/transições | `createInitialState`, `createReducer`, `bumpEpoch`, `isCurrentEpoch`; `initial_state`, `create_reducer`, `bump_epoch`, `is_current_epoch` | I/O, timer, relógio, random, mutação, exceção silenciosa, efeito sem `channel`/`key` |
| 3. Ponte cliente | fila, observer, cancelamento ativo | `createCancellationRegistry`, `createObserver`, `createRuntime`; (protocolo abaixo) | decidir transição, aplicar resposta fora do reducer, usar relógio global |
| 3b. Protocolo | envelopes estritos e JSON canônico | `ProtocolError`, `validate*`, `parse*`, `serialize*` (JS e Python) | I/O, relógio, random, mutar entrada |
| 4. Ponte servidor | single-flight, waiters, cancelamento de worker, emissão por epoch | Python: `CancellationRegistry`, `CancellationToken`, `create_cancellation_registry`, `SingleFlight`, `Ticket`, `SingleFlightCancelled`, `SingleFlightClosed`, `create_single_flight`, `ServerBridge`, `create_server_bridge` | duplicar worker por key, emitir resultado tardio, reimplementar decisão do chart |
| 5. Consumo | visão/intenções indexadas por estado | `createStrategies`, `StrategyNotFound`, `playerStrategies`, `serverStrategies`; `create_strategies`, `Strategy`, `Strategies`, `StrategyNotFound`, `player_strategies`, `server_strategies` | decidir transição, chamar reducer, esconder estado desconhecido |

Garantias transversais (detalhes em `architecture.md`,
`runtime-and-bridge.md` e `testing.md`):

- **Pureza e determinismo:** mesma entrada → mesma `Decision`; sem relógio,
  random, timer ou DOM no núcleo; I/O entra como evento e é filtrado por
  `epochId` (barreira dupla: cancelamento ativo + `STALE_EPOCH`).
- **Efeitos nomeados:** todo efeito tem `channel` e `key` (explícita ou derivada
  por `keyFrom`); ausência gera rejeição explícita `MISSING_EFFECT_KEY`.
- **Cancelamento:** no cliente, novo efeito no mesmo canal aborta o anterior;
  no servidor, cancelar um waiter não mata o trabalho compartilhado, o último
  cancela o worker e suprime resultado tardio; `ENDED`/`dispose`/`close`
  cancelam todos os canais e limpam tokens/observers/workers/mapas.
- **Strategy não decide transição:** só devolve `view`/`intents`; estado sem
  strategy falha explicitamente.
- **Fronteira de extração:** `contract/`, `js/` e `python/` são autocontidos;
  `test-harness/` é só de teste e não é importado pela produção. Ver
  `decisions.md` e o passo a passo em `docs/state-engine/extraction.md`.
