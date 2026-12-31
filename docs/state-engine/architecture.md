# Arquitetura — motor de estados client-server

Motor de estados declarativo do liveplay, isolado em `packages/state-engine/` e
extraível como biblioteca independente. A spec é `spec/56-state-engine.md`; o
contrato JSON v1 vive em `packages/state-engine/contract/`.

## Escopo

- Duas implementações sem dependências externas: JavaScript ESM (núcleo +
  runtime cliente + strategies) e Python stdlib (núcleo + ponte servidor).
- O contrato (`contract/charts/*.json`, `contract/vectors/*.json` e os schemas
  em `contract/*.schema.json`) é a fonte única de estados, eventos, canais,
  guardas e transições para os dois lados.
- O módulo não conhece `app/`, `packages/player-ui/`, HTTP, DOM, ffmpeg,
  relógio real nem `random` global. I/O pertence ao runtime/bridge.
- Integração no liveplay existe nas ondas 5 (servidor: `StateEngineAdapter` +
  `StreamEngine`, flag `LIVEPLAY_STATE_ENGINE`) e 6 (player:
  `state-engine-adapter.js` + `engine.js`, opção `stateEngine`), ambas com
  default desligado; o módulo em si permanece autocontido/extraível.
- Estado atual da implementação: ondas 0–6 concluídas até a revisão final
  (fundação/contrato, núcleo puro, runtime/bridge, strategies, protocolo,
  jornadas J1–J11, loopback, extração/API/stress, gate módulo+liveplay),
  adapters servidor/player atrás de flags, paridade flag off × on, E2E real
  servidor (ffmpeg/HTTP) e player (Chromium+ffmpeg), docs/contrato e revisão
  whole-branch com fixes de concorrência/limpeza. O rollout (SE6.5) permanece
  bloqueado aguardando ok explícito do operador (flags default off).

## Camadas

| # | Camada | Responsabilidade | Onde vive | Nunca faz |
|---|---|---|---|---|
| 1 | Definição declarativa | Chart em dados: estados/subestados, `initial`, eventos, canais, guardas declarativas, `entry`/`exit`, transições com `startsEpoch` e efeitos | `contract/statechart.schema.json`, `contract/charts/*.json`, validação em `js/src/definition.js` e `python/state_engine/definition.py` | I/O, lógica imperativa, `eval`, decisão fora do chart |
| 2 | Núcleo puro | Reducer síncrono `(state, event) => { state, effects, rejected? }` com `epochId`, guardas e ordenação de efeitos | `js/src/reducer.js`, `js/src/epoch.js`; `python/state_engine/reducer.py`, `epoch.py` | I/O, timer, mutação da entrada, exceção silenciosa, efeito sem `channel`/`key` |
| 3 | Ponte cliente | Runtime + observer + cancelamento ativo por canal; traduz eventos/efeitos em transporte e reentrada assíncrona | `js/src/runtime.js`, `cancellation.js`, `observer.js` | Decidir transição por conta própria, aplicar resposta sem passar pelo reducer |
| 4 | Ponte servidor | Single-flight por `key` + cancelamento de trabalho por waiter/key; emite respostas só se o pedido ainda é atual | `python/state_engine/server_bridge.py`, `single_flight.py`, `cancellation.py` | Duplicar worker para a mesma `key`, emitir resultado tardio de pedido cancelado |
| 5 | Consumo | Strategy indexada por caminho de estado (exato, depois pai); devolve visão e intenções puras | `js/src/strategies.js`, `python/state_engine/strategies.py` | Decidir transição, chamar o reducer, esconder estado desconhecido |

### 1. Definição declarativa

- Chart v1: `{ id, version, initial, events, channels, guards?, states, transitions }`,
  com `version` fixa em `1`. Estado: `{ initial?, history?, entry?, exit?, substates? }`;
  subestados exigem `initial`. Transição: `{ from, event, guard?, target, startsEpoch?, effects? }`.
- Efeito declarativo: `{ op, channel, key?, args? }`. `key` pode ser omitida quando
  o canal declara `keyFrom` (`payload.<campo>`), que deriva a chave do payload do
  evento que originou o efeito.
- Guardas v1 são apenas dados: `eq`, `ne`, `exists` e `in`, sem `eval`. Nome da
  guarda é referenciado pela transição.
- Caminhos de estado usam notação pontuada (`ready.playing`,
  `producing.throttled`); subestados aparecem como folhas do caminho.
- Validação retorna códigos estáveis (`UNKNOWN_TARGET`, `INVALID_GUARD`, ...)
  com `path` idênticos em JS e Python; o lint completo do contrato é
  `node packages/state-engine/scripts/check-contract.mjs`.
- `createDefinition({ charts, guards })` (JS) e
  `create_definition(charts, guards=None)`/`load_definition(contract_dir)`
  (Python) validam os charts e produzem a `Definition` imutável indexada por
  `id`; `statePath`/`state_path` resolve um caminho pontuado com metadados de
  pai, inicial e filhos. Fixtures inválidos compartilhados vivem em
  `contract/vectors/fixtures/*.json`.

### 2. Núcleo puro

- Assinatura única nos dois lados: `(state, event) => decision`.
- `State = { value, context, epochId }`; o estado inicial do chart tem
  `epochId = 0`. `Decision = { state, effects, rejected? }`.
- O reducer não acessa relógio, `random`, rede, arquivo, timer nem DOM; não muta
  `state`/`event` e sempre devolve uma cópia do estado.
- Transições de subestado para pai e regras de entrada/saída seguem a hierarquia
  do chart; um caminho exato tem precedência sobre o pai.
- Efeitos preservam a ordem declarada (`exit`, `entry`, transição).
- Rejeição explícita nunca altera o estado de origem:
  - estado malformado (não-objeto ou campos inválidos) → `rejected.code = "INVALID_STATE"`,
    devolvendo o state de entrada inalterado (mesmo valor/shape);
  - transição proibida ou evento inválido → `rejected.code = "INVALID_TRANSITION"`;
  - resposta assíncrona com `epochId` diferente do estado → `rejected.code = "STALE_EPOCH"`,
    sem mudar estado nem gerar efeitos.

### 3. Ponte cliente

- `createRuntime({ definition, chartId, transport, clock, id, observer })` exige
  `chartId` explícito (sem inferência por estado) e devolve
  `{ dispatch, getState, subscribe, activeChannels, dispose }`; `getState`
  devolve cópia profunda e `dispatch` retorna o estado corrente após drenar a
  fila.
- O runtime executa o reducer de forma síncrona e serializada (evento
  reentrante despachado pelo observer entra na fila e só roda depois do evento
  atual); efeitos são despachados ao transporte injetado
  (`transport.send(effect, { signal, epochId, key, channel })`).
- Efeito com `op: "cancel"` é tratado pelo próprio runtime (cancela o canal via
  registry, sem chamada ao transporte); os demais efeitos abrem um token ativo
  no canal e o cancelamento ativo aborta o token anterior antes de iniciar outro
  no mesmo `channel`.
- Toda resposta assíncrona reentra na fila como evento via microtarefas; nunca
  altera estado diretamente. Resposta de epoch antigo é descartada pelo reducer
  (`STALE_EPOCH`) e eventos rejeitados não notificam observer nem geram
  efeitos; o observer recebe `{ previousState, state, event, effects }` apenas
  em transições aceitas.
- `CancellationRegistry`: no máximo um pedido ativo por `channel`. Novo efeito no
  mesmo canal aborta o token anterior (`AbortSignal`) antes de iniciar o novo.
  `exit` cancela somente o canal correspondente; `dispose` chama `cancelAll`.
- `Observer`: notifica `{ state, previousState, event, effects }`; falha de um
  assinante é isolada e reportada (`onError` opcional e retorno de `emit`) sem
  derrubar o motor nem os demais assinantes. `createObserver().size` é o número
  de assinaturas ativas.
- `ENDED` aceito que leva o estado a `ended` cancela todos os canais ativos e
  limpa entradas/assinaturas do observer depois de notificar o evento; o
  runtime continua utilizável (novo `LOAD` + nova assinatura).
- `dispose` cancela primeiro os canais pré-existentes (`cancelAll`) e só então
  despacha o evento `DISPOSE` quando não está em drain; os efeitos gerados pelo
  `DISPOSE` (ex.: `stop-session`) executam com um signal novo, não rastreado e
  não abortado, para que o request de cleanup possa completar. Mesmo que o
  reducer rejeite `DISPOSE` (ex.: `seeking` sem `payload.position`, onde o exit
  usa `keyFrom`), o teardown limpa a fila, limpa observadores/assinaturas e
  ignora promises/eventos tardios. É idempotente; `dispatch` reentrante durante
  o dispose é rejeitado (guard `disposing`), `dispatch` após dispose é ignorado
  e `subscribe` após dispose falha explicitamente. O runtime atual não agenda
  timers próprios (o `clock` injetado é aceito/validado para efeitos temporizados
  futuros), então não deixa timer pendente.
- Chamadas reentrantes do observer respeitam a fila; `dispose` chamado durante o
  drain não chama o reducer reentrantemente e cancela/limpa imediatamente.

### 4. Ponte servidor

- `SingleFlight.submit(key, waiter, factory)` executa o worker uma única vez por
  `key`; pedidos simultâneos da mesma chave compartilham o resultado.
- Cancelar um waiter não mata o trabalho enquanto houver outro waiter; o último
  cancelamento sinaliza/aborta o worker e nenhum resultado tardio é emitido.
- `ServerBridge` usa o chart `serverDelivery` por `key`/canal; efeitos chaveados
  passam pelo single-flight e respostas (`SEGMENT_READY`/falha) só são emitidas
  se o pedido associado ainda é atual.
- Cancelamento por novo epoch no mesmo canal cancela tickets antigos;
  desconexão do cliente cancela o waiter; `close()` cancela tudo e limpa mapas.
- `stats()` expõe `{ active_keys, active_work, waiters, cancelled }` e volta a
  zero após conclusão, cancelamento ou `close()`.

### 5. Consumo por strategy

- `createStrategies(table)`/`create_strategies(table)` validam a tabela
  (entradas só com `view` e `intents`), congelam strategies e devolvem um
  registry imutável com `resolve(statePath)` e `render(state)`. `resolve` busca
  o caminho exato e depois o ancestral mais próximo (ex.: `ready.playing` →
  `ready`; filha sobrescreve o pai); caminho sem strategy na cadeia lança
  `StrategyNotFound { code: "STRATEGY_NOT_FOUND", path }`.
- Strategy expõe apenas `view` e `intents`: `view(state)` descreve a visão e
  `intents.<nome>(payload?)` devolve um evento novo `{ type, payload }` clonado;
  nenhuma função decide transição. `render(state)` valida `state.value`, resolve
  a strategy e entrega à `view` uma cópia do estado, sem mutar a entrada, sem
  chamar intents e sem tocar o reducer; a view é fresca a cada chamada.
- Mapas de referência `playerStrategies`/`player_strategies` (13 estados de
  `clientPlayer`) e `serverStrategies`/`server_strategies` (8 estados de
  `serverDelivery`) cobrem todos os estados/subestados diretamente; estado
  desconhecido é erro explícito, nunca fallback silencioso.

## Fluxo de dados

Cliente:

```
intenção (ex.: SEEK)
  -> reducer(state, event)
  -> decision { state, effects, rejected? }
  -> runtime executa efeitos por canal (AbortSignal + epochId)
  -> resposta assíncrona { type, epochId, payload }
  -> runtime enfileira como evento
  -> reducer: epoch atual aplica; epoch antigo rejeita STALE_EPOCH
  -> observer notifica; strategy renderiza a visão do novo estado
```

Servidor:

```
REQUEST(channel, key, payload)
  -> reducer(serverDelivery) -> efeitos (check/produce/serve)
  -> ServerBridge -> SingleFlight por key
  -> worker executa (signal de cancelamento)
  -> resultado vira evento de resposta
  -> emit() somente se o pedido ainda é atual
  -> CANCEL/último waiter/close cancela worker e limpa stats
```

## Canais e epoch

- **Canais cliente (`clientPlayer`)**: `manifest`, `seek` (`keyFrom:
  payload.position`), `playback`, `prefetch` (`keyFrom: payload.segment`) e
  `session`.
- **Canais servidor (`serverDelivery`)**: `check`, `produce` e `serve`, todos com
  `keyFrom: payload.segment`.
- **Chave de efeito**: todo efeito é nomeado por `channel` + `key`. A `key` vem
  explícita do chart ou é derivada do payload do evento via `keyFrom`; ausência
  ou payload inválido gera `MISSING_EFFECT_KEY`.
- **Epoch**: eventos de nova intenção marcados com `startsEpoch: true` no chart
  (ex.: `LOAD` e `SEEK` no cliente; `REQUEST` no servidor) incrementam `epochId`.
  Respostas assíncronas carregam o `epochId` do efeito que as originou.
- **Dupla barreira**: cancelamento ativo (aborta transporte/worker) + epoch no
  reducer (descarta resposta que ainda chegue depois). Nenhuma resposta velha
  pode mudar estado, disparar efeito ou atualizar a UI.

## Fronteiras e extração

- Permitido no núcleo (`js/src/`, `python/state_engine/`): apenas stdlib
  Python/Node builtins; `packages/state-engine/` não importa `app.*`,
  `packages/player-ui/*`, `test/*`, DOM, HTTP nem ffmpeg.
- Proibido no núcleo: `time`/`random`/`datetime`/`uuid`/`secrets`, `Math.random`,
  `Date.now`, `new Date`, `performance.now`, `process.hrtime`, `setTimeout`,
  `setInterval`, `setImmediate`, `threading.Timer`, `asyncio.sleep`.
- O harness de teste (`test-harness/`) fornece relógio virtual, deferred,
  transporte e observer falsos; não é importado pelo código de produção.
- Prova de extração: `verify-isolation.sh` varre imports/paths/relógio/timers
  proibidos, valida metadados sem dependências externas (`forbidden
  dependency`) e copia `packages/state-engine/` para um diretório temporário,
  rodando `test-all.sh` com cwd e `PYTHONPATH`/`NODE_PATH` fora do liveplay e
  reprovando escrita no repositório (`forbidden repo write`). O contrato viaja
  junto com o módulo (`contract/`); o passo a passo está em
  `docs/state-engine/extraction.md`.
- Sem dependências externas novas no módulo; `contract`/`VERSION` do liveplay
  não mudam antes da integração.

## Documentos relacionados

- `docs/state-engine/api.md` — superfície pública congelada, assinaturas, erros,
  garantias e fronteiras por camada.
- `docs/state-engine/decisions.md` — duas linguagens + contrato JSON, opções
  descartadas e decisões de empacotamento/extração.
- `docs/state-engine/protocol.md` — formato do chart, evento, efeito, decisão,
  envelopes de transporte, rejeições e serialização JSON.
- `docs/state-engine/runtime-and-bridge.md` — fluxo cliente↔servidor, protocolo
  estrito, cancelamento, single-flight, invariantes e fake server.
- `docs/state-engine/testing.md` — pirâmide de testes, antes/durante/depois,
  matriz e jornadas determinísticas.
- `docs/state-engine/extraction.md` — inventário, harness, nomes/versões,
  `contractVersion` e validação da cópia extraída.
- `packages/state-engine/README.md` — comandos do módulo e estrutura atual.
