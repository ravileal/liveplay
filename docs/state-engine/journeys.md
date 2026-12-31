# Jornadas de domínio — catálogo, formato de cenário e harness determinístico

Documento da Onda 3 (concluída). O harness e o catálogo vivem em
`packages/state-engine/test-harness/`; os cenários J1–J11 foram preenchidos nas
tasks 3.2 (cliente), 3.3 (servidor), 3.4 (loopback) e 3.5 (cobertura/docs).

## Catálogo J1–J11

Fonte única: `packages/state-engine/test-harness/scenarios/catalog.json`
(`version: 1`). O topo tem `version`, `journeys` e `required_transitions`
(matriz canônica das transições críticas dos charts de produção). Cada jornada
tem `id`, `title`, `sides` (superfícies onde precisa ser coberta), `scenarios`
(ids de cenários reais que a cobrem), `transitions` (transições cobertas, no
formato `{ chart, from, event, target }`) e, opcionalmente, `test_charts`
(charts mínimos de teste usados por cenários que não são charts de produção).
`scenarios` lista os cenários cliente (`client-*.json`), servidor
(`server-*.json`) e loopback (`loopback-*.json`).

| ID | Cenário | Lados obrigatórios | Cliente (3.2) | Servidor (3.3) | Loopback (3.4) |
|---|---|---|---|---|---|
| J1 | Cold start → load → manifest → playing | cliente, loopback | `client-j1-cold-start.json` | — | `loopback-j1-cold-start.json` |
| J2 | Seek dentro do buffer pousa direto | cliente, servidor | `client-j2-seek-in-buffer.json` | `server-j2-cached-check-ready.json` | — |
| J3 | Seek além da fronteira → waiting → ready | cliente, servidor | `client-j3-seek-beyond-frontier.json` | `server-j3-missing-produce-serve.json` | — |
| J4 | Seek para trás em gap (regressão): pede segmento alvo, não mantém pedido antigo, pousa no alvo | cliente, servidor, loopback | `client-j4-backward-seek-gap.json` | `server-j4-gap-restart-single-flight.json` | `loopback-j4-backward-seek-gap.json` |
| J5 | Rajada/arraste de seek (40 movimentos → 1 commit); último alvo vence | cliente, servidor, loopback | `client-j5-drag-seek-storm.json` | `server-j5-storm-one-worker-per-key.json` | `loopback-j5-drag-seek-storm.json` |
| J6 | Resposta atrasada de epoch antigo não muda estado/UI | cliente, servidor, loopback | `client-j6-stale-epoch-response.json` | `server-j6-stale-epoch-not-emitted.json` | `loopback-j6-stale-epoch-response.json` |
| J7 | Pausa/retoma e throttle (`running`/`throttled`) sem estado inconsistente | cliente, servidor | `client-j7-pause-resume.json`, `client-j7-buffer-stall.json` | `server-j7-throttle-pause-resume.json` | — |
| J8 | Falha transitória → retry → ready; falha terminal → error | cliente, servidor | `client-j8-transient-retry.json`, `client-j8-terminal-error.json`, `client-j8-loading-failure-recovery.json`, `client-j8-stalled-failure-ends.json` | `server-j8-worker-failure-retry.json`, `server-j8-produce-failure.json`, `server-j8-serve-failure.json` | — |
| J9 | Cancelamento/desconexão libera canal e cancela worker/waiter | cliente, servidor | `client-j9-cancel-disconnect.json` | `server-j9-last-waiter-cancel.json`, `server-j9-cancel-produce-serve-retry.json` | — |
| J10 | `ENDED`/`DISPOSE`/`close` cancela tudo e zera tokens/timers/observers/stats | cliente, servidor, loopback | `client-j10-ended-dispose.json` | `server-j10-close-cancels-all.json` | `loopback-j10-ended-dispose.json` |
| J11 | Prefetch em canal separado é cancelado/preemptado por seek atual | cliente, servidor | `client-j11-prefetch-preempted.json` | `server-j11-prefetch-preempted.json` | — |

Transições no catálogo usam o objeto `{ "chart", "from", "event", "target" }`
(mesmos nomes do statechart). `validateCatalog`/`validate_catalog` no harness
(validação adiada da task 3.1) validam a forma do catálogo; `check-coverage.mjs`
cruza o catálogo com os charts de produção e os arquivos de cenário reais e
imprime `journeys: scenarios=<n> transitions_required=<m> transitions_covered=<k> missing=0`.
J11 declara `test_charts: ["clientPrefetch", "serverPrefetch"]` e
`transitions: []`: os charts mínimos de prefetch não são charts de produção
(a produção v1 não tem path de prefetch; J11 é capacidade genérica do módulo) e
ficam explicitamente fora da cobertura de transições de produção (limitação
registrada no TODO: produção v1 sem path de prefetch; decisão futura de
incluir prefetch/canal no contrato).

## Formato de cenário JSON

Arquivos de cenário ficam em `test-harness/scenarios/`, com nomes
`client-*.json`, `server-*.json` ou `loopback-*.json`. `catalog.json` é o
catálogo e é ignorado pelo loader. Um cenário é um objeto JSON com:

| Campo | Obrigatório | Regra |
|---|---|---|
| `id` | sim | string não vazia, única entre os arquivos carregados |
| `side` | sim | `"client"`, `"server"` ou `"loopback"` |
| `domain` | sim | string não vazia do domínio (ex.: `playback`, `seek`, `lifecycle`, `harness`) |
| `steps` | sim | lista de passos; `at` não pode diminuir |
| `expect` | sim | objeto com `before`/`during`/`after` e `positive`/`negative` (todos opcionais dentro dele) + expectativas extras para checkpoints nomeados (`expect.<label>`, exigindo um passo `checkpoint`/`snapshot` com esse label) |
| `title` | não | string não vazia |
| `description` | não | string |
| `journey` | não | `"J1"`..`"J11"` |
| `tags` | não | lista de strings não vazias |

Passo (`steps[]`):

```json
{ "action": "dispatch", "at": 0, "args": { "event": { "type": "LOAD" } } }
```

- `action`: nome da ação; os nomes `advance`, `checkpoint` e `snapshot` são
  reservados pelo harness (ações do adaptador não podem sobrescrevê-los).
- `at`: inteiro `>= 0`, tempo virtual absoluto em ms; a sequência de `at` é
  não decrescente. O runner cria um `FakeClock(0)` novo por execução e avança
  o relógio virtual até `at` antes de executar a ação (nunca dorme de verdade).
- `args`: objeto opcional (default `{}`), interpretado pela ação.

Ações embutidas:

- `advance` — `{ "ms": <inteiro >= 0> }`: avança o relógio virtual `ms` e
  devolve `clock.now()`. Avançar além do próximo `at` é erro explícito
  (`step ... is in the past`).
- `checkpoint` (alias `snapshot`) — `{ "label": "during" }` (também aceita
  `name`/`phase` como sinônimos): captura o snapshot atual sob o rótulo.
  `before` e `after` são automáticos e reservados; `during` (default) é o ponto
  intermediário comparado por `expect.during`. Outros rótulos ficam
  disponíveis em `result.snapshots` para inspeção do teste.

Ações específicas de cada lado (ex.: `dispatch`, `respond`, `submit`,
`release_worker`, `wait_worker`, `wait_emitted`) são registradas pelo `build`
do teste/adaptador. A ação recebe `(ctx, args)` em JS e `(ctx, args)` em
Python, onde `ctx` expõe `scenario`, `clock`, `env`, `snapshots`, `step`,
`index`, `steps` (resultados anteriores) e `capture(name)`. O retorno da ação
deve ser JSON-safe e determinístico; é gravado em `result.steps[].result`
(`undefined`/`None` vira `null`). Erro em ação desconhecida ou exceção da ação
vira `JourneyExecutionError` com o passo no texto.

Exemplo mínimo (adaptador ilustrativo; ações reais vêm do teste da jornada):

```json
{
  "id": "client-j1-cold-start",
  "side": "client",
  "domain": "playback",
  "journey": "J1",
  "title": "Cold start até playing",
  "steps": [
    { "action": "dispatch", "at": 0, "args": { "event": { "type": "LOAD" } } },
    { "action": "checkpoint", "at": 0, "args": { "label": "during" } },
    { "action": "respond", "at": 0, "args": { "index": 0, "event": { "type": "MANIFEST_READY", "epochId": 1 } } }
  ],
  "expect": {
    "before": { "state": { "value": "idle" }, "tokens": [] },
    "during": { "state": { "value": "loading.manifest" } },
    "after": { "state": { "value": "ready.playing" }, "clock": { "now": 0, "pending": 0 } },
    "positive": [
      { "phase": "during", "path": "tokens", "contains": "manifest" },
      { "phase": "after", "path": "observer", "length": 2 }
    ],
    "negative": [
      { "phase": "after", "path": "tokens", "contains": "manifest" }
    ]
  }
}
```

## Expectativas (`expect`)

- `before`, `during`, `after`: **subconjunto** do snapshot daquela fase
  (comparação parcial). Objetos esperados precisam existir no snapshot com os
  mesmos campos/valores (campos extras no snapshot são permitidos); arrays
  precisam ter o mesmo tamanho e cada elemento é comparado parcialmente;
  primitivos comparam por igualdade (números `int`/`float` equivalentes em
  JSON; booleano não confunde com número). `during` exige que um passo
  `checkpoint`/`snapshot` com rótulo `during` tenha sido capturado; se faltar,
  o erro nomeia `missing snapshot during`.
- Checkpoints nomeados: qualquer chave extra de `expect` (fora
  `positive`/`negative` e `before`/`during`/`after`) precisa casar com o label
  de um passo `checkpoint`/`snapshot` do cenário e é comparada como subconjunto
  daquele snapshot (`during`, `ready`, `failed`, `producing`, `serving`, ...).
  Isso permite medir estados intermediários e amarrar transições às asserções
  do cenário; label sem passo correspondente é rejeitado com
  `Unknown field scenario.expect.<label>`.
- `positive` / `negative`: listas de regras declarativas. Cada regra tem:
  - `phase` (opcional, default `"after"`): `before`, `during` ou `after`;
  - `path`: caminho pontuado no snapshot (`state.value`, `observer.0.type`,
    `tokens`, `workers.counts.check-segment`);
  - exatamente um matcher:
    - `equals`: valor igual (estrutural) ao esperado;
    - `contains`: array contém item igual, ou string contém substring;
    - `length`: string/array/objeto tem o tamanho exato;
    - `exists`: booleano; `true` exige caminho presente, `false` exige ausente.
  - `positive`: a regra precisa ser **verdadeira**;
  - `negative`: a regra precisa ser **falsa** (negação da condição; ex.:
    `{"path":"tokens","contains":"seek"}` em `negative` exige que `tokens` não
    contenha `"seek"`).
- Qualquer falha gera `JourneyExpectationError` com a lista `failures`
  (`kind`, `path`, `message`) nomeando a fase, o caminho e o valor esperado.

## Snapshot padrão

Todo snapshot é um objeto JSON-safe, clonado com chaves ordenadas (sem
`undefined`, funções, `NaN`/`Infinity`, signals ou IDs de thread). Chaves
padrão:

- `state` — estado atual (cliente: contrato `{value, context, epochId}`;
  servidor: mapa `key -> estado`);
- `effects` — efeitos observados (cliente: chamadas do transporte com
  `op/channel/key/epochId/args/aborted/settled`; servidor: efeitos executados
  pelos workers);
- `observer` — cliente: entradas do observer; servidor: eventos emitidos
  registrados pelo `RecordingClient`;
- `tokens` — cliente: canais ativos (`runtime.activeChannels()`); servidor:
  `bridge.stats()` (`active_keys/active_work/waiters/cancelled`);
- `workers` — cliente: chamadas pendentes (transporte/fake server); servidor:
  snapshot do `FakeWorkerTable` (`calls`, `counts`, `gates` com
  `started/released/finished/signal_set`);
- `clock` (opcional, incluído pelos helpers) — `{now, pending}` do relógio
  virtual.

Helpers prontos: `createClientSnapshot({ runtime, transport, observer, clock, server })`
em JS e `create_server_snapshot(bridge, client, worker_table, keys, clock)` em
Python. `createClientSnapshot` exige conexões explícitas: `observer` com
`entries[]`, `transport` com `send()` mais `calls[]` e `pending()` (ou
`server` com `requests[]`, `pending()` e `stats()`), e `clock` com `now()` e
`pending()`. Qualquer peça ausente ou malformada lança `TypeError` em vez de
cair em observer/effects/workers vazios; `workers.pending` do transporte fake
conta apenas chamadas ativas (não liquidadas e não abortadas).

## Determinismo, tempo virtual e barreiras

- Nenhum teste usa `sleep`, relógio do sistema, rede ou `random`: o tempo
  avança só por `FakeClock` (`fake-clock.js` / `fake_clock.py`) via `at` ou
  `advance`; efeitos atrasados dispararam por `clock.setTimeout`/`set_timeout`.
- Barreiras: JS usa `Deferred`/`FakeTransport`/`ScriptedServer.release`; Python
  usa `threading.Event` (`FakeWorkerTable` gates, `RecordingClient.wait_for_count`
  / `wait_for_event`, `wait_event`) e workers bloqueados por gate, sem
  busy-wait.
- `runScenarioRepeated`/`run_scenario_repeated` executam o mesmo cenário `runs`
  vezes (default 2; jornadas da Onda 3 usam `N=5`), cada vez com ambiente e
  relógio novos, e comparam o resultado inteiro (snapshots + steps) por
  igualdade profunda. Divergência gera `JourneyDeterminismError` com o primeiro
  caminho divergente (ex.: `snapshots.after.state.value`).
- Snapshots idênticos significam estado, efeitos, observer, tokens e workers
  idênticos em todas as repetições — sem vazamento de timers/observers/workers.

## APIs e arquivos

- JS `test-harness/js/journey-harness.js`: `validateScenario`,
  `runScenario`, `runScenarioRepeated`, `checkScenarioExpectations`,
  `createClientSnapshot`, `loadScenarios`, erros `JourneyValidationError`,
  `JourneyExecutionError`, `JourneyExpectationError`,
  `JourneyDeterminismError`. Reusa `fake-clock.js`, `deferred.js`,
  `fake-transport.js`, `recording-observer.js` e `scripted-server.js`.
- Python `test-harness/python/journey_harness.py`: `validate_scenario`,
  `run_scenario`, `run_scenario_repeated`, `check_scenario_expectations`,
  `create_server_snapshot`, `load_scenarios` e os mesmos erros. Reusa
  `fake_clock.py`, `fake_worker.py` (`FakeWorkerTable`, `WorkerGate`,
  `wait_event`) e `recording_client.py` (`RecordingClient`).
- `loadScenarios`/`load_scenarios` carregam e validam todos os `*.json` do
  diretório de cenários, exceto `catalog.json`, com filtro opcional de prefixo
  (`prefix: "client-"` etc.), e rejeitam arquivo inválido ou `id` duplicado.
- Build do runner: JS `build({ scenario, clock })` retorna
  `{ actions?, snapshot(), dispose? }`; Python `build(scenario, clock)` retorna
  o mesmo (`dict` ou objeto). `snapshot` é obrigatório; `dispose` roda no
  `finally` mesmo quando uma ação ou expectativa falha.

## Jornadas cliente J1–J11 (task 3.2)

`js/tests/journey-client.test.mjs` carrega somente `client-*.json`
(`loadScenarios(..., { prefix: "client-" })`), exige os 13 cenários cobrindo
J1–J11, valida que cada cenário tem snapshots `before`/`during`/`after` e
listas `positive`/`negative` não vazias, e roda cada cenário com
`runScenarioRepeated(..., { runs: 5 })` no mesmo processo, comparando o
resultado inteiro (snapshots + steps) entre as 5 execuções.

O adaptador do teste usa `clientPlayer` do contrato para J1–J10 e o runtime
real com `FakeTransport` (índices explícitos de resposta/falha), `FakeClock`
(sem sleep real) e `RecordingObserver`. Ações do adaptador:

- `dispatch` — despacha `args.event` no runtime;
- `respond` — resolve a chamada `args.index` com `args.event`;
- `fail` — rejeita a chamada `args.index` simulando desconexão/falha de
  transporte;
- `disposeRuntime` — chama `runtime.dispose()` e devolve `activeChannels()`;
- `dragMove` / `dragCommit` — prévia local do arraste (não despacha nada);
  só o commit despacha um único `SEEK` com a última posição (J5).

Além das chaves padrão do snapshot, o adaptador expõe `events` (tipos do
observer), `view` (`strategies.render`), `drag` (`{moves, preview, commits}`),
`seek_requests`/`prefetch_requests` (`{index, op, key, epochId, aborted,
settled}`), `pending_effects` (`{channel, key, epochId, op}` ativos) e
`disposed`.

Cobertura cliente:

- **J1** — antes `idle`/sem tokens; durante `loading.manifest` com tokens
  `manifest`/`playback`, efeito `load-source`, spinner ligado; depois
  responder ao manifesto leva a `ready.playing`, cancela o `load-source`
  anterior, inicia `start-load`/`refresh-loading` visível=false e o observer
  tem 2 entradas. Negativos: sem `seek`, sem spinner/controles em `idle`,
  contagem errada de efeitos/observer falha.
- **J2** — seek dentro do buffer pede alvo `10` no canal `seek` (epoch 2);
  durante `seeking.requesting`; `SEGMENT_READY` leva direto a `ready.playing`
  sem `SEGMENT_PENDING`/`seeking.waiting`; token `seek` liberado.
- **J3** — seek além da fronteira pede `120`; `SEGMENT_PENDING` leva a
  `seeking.waiting` com spinner e sem token `seek` (resposta liberou o
  pedido); `SEGMENT_READY` empurrado depois (tempo virtual 1,5 s → 2,5 s) leva
  a `ready.playing`; zero timers pendentes.
- **J4 (regressão)** — seek para 120 e depois para 30: a chamada antiga fica
  `aborted=true`, só o alvo `30` fica ativo no canal `seek` (epoch 3),
  `SEGMENT_READY` tardio do epoch 2 é rejeitado sem observer/efeito/estado e o
  alvo `30` pousa em `ready.playing`; o observer termina com 5 entradas (sem
  duplicata).
- **J5** — 40 `dragMove` (10..400) só atualizam `drag.moves=40/preview=400`;
  durante: zero `seek_requests`, 4 efeitos, 2 entradas de observer; um
  `dragCommit` gera exatamente 1 `send-seek-demand` com chave `400` (epoch 2)
  e o último alvo pousa; negativos provam ausência de requests 10/390 e de
  mais de um commit.
- **J6** — dois SEEKs (10→epoch 2, 20→epoch 3) abortam o primeiro; resposta
  atrasada `SEGMENT_READY` epoch 2 não altera estado (`seeking.requesting`
  epoch 3), view/UI, observer (4 entradas), efeitos (8) nem tokens; somente o
  epoch 3 pousa e gera a 5ª entrada.
- **J7** — `client-j7-pause-resume`: `PAUSE` leva a `ready.paused`
  (`canPlay=true`, `canPause=false`, sem spinner); `PAUSE` duplicado e `PLAY`
  duplicado são rejeitados sem observer/efeito/estado; `PLAY` volta a
  `ready.playing`. `client-j7-buffer-stall`: `BUFFER_EMPTY` → `stalled` com
  spinner e `refresh-loading` visível=true; `BUFFER_READY` → `ready.playing`
  com dois `refresh-loading` visível=false (saída + transição) e um único token
  por canal. O estado `producing.throttled` do servidor é coberto na task 3.3.
- **J8** — `client-j8-transient-retry`: `FAILED(transient=true)` → `stalled`
  com `start-load`/`refresh-loading`; segundo `FAILED` transitório substitui o
  pedido de manifesto (anterior `aborted=true`) sem duplicar tokens;
  `BUFFER_READY` → `ready.playing`. `client-j8-terminal-error`:
  `FAILED(transient=false)` → `error` (`failed=true`, `canRetry=true`, spinner
  off) sem `start-load`; `SEEK` em `error` é rejeitado sem efeito/observer.
  `client-j8-loading-failure-recovery` cobre `loading` com transitório →
  `loading.buffering` + `start-load`, terminal → `error`, `loading`→`ended` e
  `LOAD` a partir de `error`/`ended`, e `client-j8-stalled-failure-ends` cobre
  `stalled`→`seek`, `ready`/`stalled`→`ended`, falhas transitória/terminal de
  `seeking`/`stalled` com checkpoints nomeados (`ready`, `error`, `stalled`,
  `seeking`, `ended` etc.) verificados pelo harness.
- **J9** — seek 50 (epoch 2) é abortado pelo seek 60 (epoch 3); rejeitar o
  transporte do seek 60 (desconexão) libera o token `seek` sem mudar estado,
  view ou observer; novo seek 70 (epoch 4) reabre o canal e pousa; negativos
  provam um único token `seek` durante o pedido e canal liberado na
  desconexão.
- **J10** — seek pendente + `ENDED` cancela todos os canais ativos
  (`activeChannels()` zera), aborta efeitos pendentes e limpa entradas e
  assinaturas do observer; `disposeRuntime` emite `stop-session` no canal
  `session` com signal novo não abortado, estado volta a `idle` e tokens,
  workers, `pending_effects` e timers (`clock.pending`) ficam zerados.
- **J11** — usa o chart mínimo de teste `clientPrefetch` (o `clientPlayer` v1
  declara o canal `prefetch` com `keyFrom: payload.segment`, mas ainda não tem
  evento/efeito de prefetch). `PREFETCH(segment=seg002)` abre o canal
  `prefetch`; `SEEK(position=30)` incrementa epoch, cancela/preempta o
  prefetch (`aborted=true`, token `prefetch` some) e abre `seek`; a resposta
  atrasada `PREFETCH_READY` epoch 0 é rejeitada (`STALE_EPOCH`) sem mudar
  estado/UI/observer; `SEGMENT_READY` epoch 1 pousa. Sem fila de prioridade:
  um pedido ativo por canal.

Também há um teste direto no mesmo arquivo provando que `ENDED` limpa canais e
assinaturas do observer sem descartar o runtime: um `LOAD` posterior não
notifica o assinante antigo, uma assinatura nova volta a receber eventos e o
`dispose()` continua idempotente. Cada cenário audita o snapshot pós-`dispose`
do harness: `tokens=[]`, `observer=[]`, `events=[]`, `clock.pending=0` e apenas
o pedido de limpeza `stop-session` pode ficar ativo como worker (nenhum em J10,
onde é respondido).

## Jornadas servidor J2–J11 (task 3.3)

`python/tests/test_journey_server.py` carrega somente `server-*.json`
(`load_scenarios(..., prefix="server-")`), exige 10 cenários cobrindo J2–J11,
valida que cada cenário tem snapshots `before`/`during`/`after` e listas
`positive`/`negative` não vazias, e roda cada cenário com
`run_scenario_repeated(..., { runs: 5 })` contra o `ServerBridge` real, com
`FakeWorkerTable` (gates/barreiras e workers `cancel_only`), `RecordingClient`
e `FakeClock` (sem sleep real).

O adaptador usa o chart `serverDelivery` por `key` e as ações:

- `submit` — envia `args.event` ao bridge (para `THROTTLE_PAUSE`/`THROTTLE_RESUME`
  libera antes o gate do worker de efeito colateral correspondente);
- `wait_worker` — espera a barreira `started` de `(op, key, index)`;
- `release_worker` — libera o gate e espera `finished`;
- `wait_finished` — espera `finished` de um worker cancelado (sem liberar);
- `wait_emitted` — espera `RecordingClient.wait_for_count(count)`;
- `cancel` — `bridge.cancel(channel, epochId)` e devolve `{cancelled, state}`;
- `close` — `bridge.close()` e devolve `stats()`;
- `wait_stats` — barreira determinística na condição do `SingleFlight` para a
  contagem esperada de `active_keys/active_work/waiters/cancelled`
  (substitui polling/sleep após cancelamento assíncrono).

Além do snapshot padrão (`state` mapa `key -> estado`, `effects` das chamadas
de worker, `observer` eventos emitidos, `tokens` do `bridge.stats()`, `workers`
com `calls/counts/gates`, `clock`), o teste audita o pós-`dispose` de cada
cenário: `tokens` zerado, todos os `workers.gates[].finished=true`, relógio sem
timers pendentes e qualquer estado limpo para `idle`/epoch 0.

Cobertura servidor:

- **J2** — `REQUEST` cached: `checking` (1 worker `check-segment`, signal
  limpo, sem emit) → `CHECK_READY` → `serving` (worker `serve-segment`) →
  emite `SEGMENT_READY` epoch 1; `stats()` zera.
- **J3** — `REQUEST` missing: `checking` → `CHECK_MISSING` →
  `producing.running` (worker `produce-segment` ativo, sem emit) →
  `SEGMENT_READY` → `serving` → `serve-segment` → emite `SEGMENT_READY`;
  contagens 1/1/1 e `stats()` zero.
- **J4 (regressão gap/restart)** — dois `REQUEST` na mesma key compartilham um
  único worker `check-segment` (single-flight) e cancelam o waiter antigo
  (`cancelled=1`); um terceiro `REQUEST` durante `producing` cancela o
  `produce-segment` antigo (signal setado, resultado tardio suprimido) e
  reinicia o checking; só o epoch 3 é produzido/servido/emitido (`check=2`,
  `produce=2`, `serve=1`).
- **J5 (rajada)** — cinco `REQUEST` para `seg5` avançam epoch 1..5 com um único
  worker e 4 waiters cancelados; `seg6` concorrente tem worker próprio
  (`check=2` total); somente epochs 5 e 1 emitem.
- **J6 (stale epoch)** — `serving` epoch 1 tem `serve-segment` cancelado por
  um novo `REQUEST` epoch 2; liberar o worker antigo não muda estado nem emite
  (`observer=[]` durante); só epoch 2 emite.
- **J7 (throttle)** — `producing.running` ↔ `producing.throttled` (dois ciclos
  `THROTTLE_PAUSE`/`THROTTLE_RESUME`) mantém o mesmo worker `produce-segment`
  (signal limpo, contagem 1) e só registra workers de efeito colateral
  (`pause-worker=2`, `resume-worker=2`); serve/emit só após o produce terminar.
- **J8 (falha/retry)** — primeira chamada `check-segment` lança `disk full`:
  `failed`, `SEGMENT_FAILED` epoch 1 emitido uma vez, `stats()` zero; novo
  `REQUEST` epoch 2 inicia worker novo (`check=2`) e pousa em `serving` com
  `SEGMENT_READY` epoch 2. `server-j8-produce-failure` e
  `server-j8-serve-failure` cobrem falha de worker em `producing.running` e
  `serving` (`failed`, `SEGMENT_FAILED` uma vez, `stats()` zero).
- **J9 (último waiter)** — `cancel("check", 1)` cancela o último waiter, seta
  o signal do worker `cancel_only`, leva a `cancelled` epoch 1 sem emitir;
  `wait_stats` prova `active_keys/work/waiters/cancelled=0`; `close` limpa o
  mapa para `idle`. `server-j9-cancel-produce-serve-retry` cobre `CANCEL` em
  `producing.running` e `serving`, `REQUEST` a partir de `cancelled` e
  `CHECK_READY` subsequente sem emitir o trabalho cancelado.
- **J10 (`close`)** — duas keys em `checking` com workers bloqueados; `close()`
  seta os dois signals, zera `stats()`, limpa os estados e um `REQUEST`
  posterior é rejeitado com `BRIDGE_CLOSED` sem criar worker/emit.
- **J11 (prefetch)** — `serverDelivery` não tem evento/efeito de prefetch; como
  no cliente J11, o teste usa o chart mínimo de teste `serverPrefetch`
  (`PREFETCH`/`SEEK`, canais `prefetch`/`serve` keyed por `payload.segment`) via
  `ServerBridge(..., chart_id="serverPrefetch")`. `PREFETCH` inicia
  `prefetch-segment` cancel_only; `SEEK` incrementa o epoch, cancela o worker de
  prefetch pelo signal (sem emit) e inicia `serve-segment`; a resposta do
  prefetch é suprimida e só o alvo atual emite `SEGMENT_READY` epoch 1.
  Follow-up registrado: decidir se `serverDelivery` v1 ganha prefetch/canal
  próprio antes da integração (task 5.x).

## Jornadas loopback J1/J4/J5/J6/J10 (task 3.4)

`js/tests/journey-loopback.test.mjs` carrega somente `loopback-*.json`
(`loadScenarios(..., { prefix: "loopback-" })`), exige os 5 cenários cobrindo
J1/J4/J5/J6/J10, valida snapshots `before`/`during`/`after` + regras
positivas/negativas e roda cada cenário 5× com `runScenarioRepeated`. O
adaptador roda o runtime cliente JS (`clientPlayer`) sobre `StdioTransport`,
que fala JSON-lines com `test-harness/python/server_stdio.py`: um processo
Python filho com `ServerBridge` real, `FakeClock` virtual e workers
determinísticos (gates liberados apenas quando o relógio compartilhado chega
ao `due` de `check`/`produce`/`serve`, sem sleep real).

Comandos do servidor stdio: `submit` (envelope `request` canônico em string
gerada por `serializeRequest` e lida com `parse_request`), `cancel`
(`serializeCancel`/`parse_cancel`), `advance` (avança o `FakeClock`, libera
gates vencidos em ordem de tempo e responde com ack `now`), `close` (fecha o
bridge e cancela workers; o processo segue vivo para `snapshot`), `snapshot`.
Respostas saem como linhas `kind: "response"` com envelope canônico
`serialize_response`/`parseResponse`; `advance` só responde depois de os
workers devidos terminarem e as respostas serem escritas. O transporte só
considera resposta do par `(channel, key, epochId, requestId)` correto; alvo ou
epoch divergente vira `protocol_errors`/`unmatched` e falha a coerência.

Mapeamento de loopback (adaptador do harness Python, sem duplicar a ponte no
JS): apenas efeitos de demanda `load-source`, `send-seek-demand` e
`stop-session` viram `REQUEST` no `ServerBridge` (`key` = chave do efeito);
`refresh-loading`/`start-load` permanecem efeitos locais pendentes no
transporte, como nos cenários cliente. O emissor do bridge traduz
`SEGMENT_READY` para `MANIFEST_READY` no canal `manifest` e inclui
`payload.position` no alvo de `seek` (necessário para o `exit` do estado
`seeking.requesting` cancelar o canal `seek` pela chave). Cancelamento do
cliente vira evento `CANCEL` no bridge apenas para o pedido ativo que casa
`channel`+`epochId`; o servidor não emite resposta para alvo cancelado.

Cada snapshot loopback tem `{ client, server, transport }`:
`client` do `createClientSnapshot` + `events`/`view`/`drag`/`seek_requests`/
`pending_effects`/`disposed`; `server` do `create_server_snapshot` + `protocol`
(`requests`/`cancels`/`responses`) + `closed`; `transport` com os transcripts
de envelopes e `server_now`/`bridge_closed`. O teste valida os dois relógios
iguais em cada fase, resposta canônica registrada nos dois lados, ausência de
erros/unmatched, coerência de alvo cliente/servidor e auditoria pós-`dispose`:
`tokens`/`observer`/`events` do cliente zerados, `stop-session` como único
pedido pendente admissível, `serverAfterClose.tokens` zerado, estados do
servidor `idle`/epoch 0, todos os gates `finished`, filho com `exit=0`, sem
stderr, stdio destruído e nenhum `ChildProcess` ativo em
`process._getActiveHandles()`.

Cobertura loopback:

- **J1** — LOAD inicia `check-segment` (canal `manifest`); durante fica
  `checking` com gate sem sinal; em +100 ms vira `serving` com
  `serve-segment`; em +200 ms emite `MANIFEST_READY` traduzido e o cliente
  pousa em `ready.playing` (epoch 1), mesmo alvo `manifest` nos dois lados.
- **J4** — seek 120 (epoch 2) chega ao bridge e entra em `producing.running`;
  seek 30 (epoch 3) envia `cancel {channel: "seek", epochId: 2}`, que cancela o
  worker `produce-segment` de 120 (gate `signal_set=true`, estado `cancelled`)
  e não emite nada para 120; 30 percorre check→produce→serve e pousa em
  `ready.playing` epoch 3 com `SEGMENT_READY` payload `segment=30`.
- **J5** — 40 `dragMove` não geram pedido nem chave no servidor; um commit
  gera um único `send-seek-demand` para 400; o servidor executa um worker por
  etapa só para 400 e o cliente pousa em 400; contagens de check/produce/serve
  = 2/1/2 (manifest + 400).
- **J6** — seek 10 (epoch 2) fica em `producing.running` e é cancelado pelo
  seek 20 (epoch 3) com `produce-segment` de 10 `signal_set=true`; nenhuma
  resposta de 10 é emitida nem aplicada; só `SEGMENT_READY` epoch 3 para 20
  pousa nos dois lados.
- **J10** — seek 25 com worker de check pendente; `ENDED` cancela o worker
  (`signal_set=true`, estado `cancelled`, tokens/observer do cliente zerados);
  `DISPOSE` envia `stop-session` e inicia worker `session`; `close` fecha o
  bridge, cancela o worker de `session`, limpa estados para `idle`/epoch 0 e
  zera `stats()`; o filho encerra com código 0 no fim.

Este documento é a referência de formato para todos os arquivos
`client-*.json`, `server-*.json` e `loopback-*.json`.

## Cobertura de transições × jornadas (task 3.5)

O catálogo declara 34 transições críticas de produção em
`required_transitions` (20 de `clientPlayer`, 14 de `serverDelivery`) cobertas
por 33 cenários (15 cliente, 13 servidor, 5 loopback). O conjunto crítico é
derivado dos charts por um critério explícito independente dos cenários — uma
transição do chart é crítica se:

- tem `startsEpoch: true`; ou
- tem `guard` (ramo de falha); ou
- entra em um estado crítico (`waiting`, `stalled`, `error`, `ended`,
  `throttled`, `cancelled`, `failed`, em qualquer segmento do `target`); ou
- emite efeito ativo de cancelamento/retry/throttle (`cancel`,
  `cancel-worker`, `start-load`, `pause-worker`, `resume-worker`).

`check-coverage.mjs` rederiva esse conjunto dos charts e exige que
`required_transitions` seja exatamente igual a ele (`MISSING_CRITICAL_TRANSITION
<id>` para crítica fora da lista; `NON_CRITICAL_TRANSITION <id>` para item não
crítico na lista). Cada transição listada em `journey.transitions` só conta como
coberta se **algum cenário mapeado da jornada**:

- despacha/submete/responde o evento nos `steps` (ou ação equivalente:
  `dragCommit`→`SEEK`, `disposeRuntime`→`DISPOSE`, `cancel`→`CANCEL`; `FAIL`
  no servidor equivale a `release_worker` + observador `SEGMENT_FAILED` no
  `expect`); e
- afirma os estados `from` e `target` em `expect` (`before`/`during`/`after` ou
  checkpoints nomeados; `from`/`target` casam o estado ou substado).

Sem essa evidência no cenário, a claim gera `UNVERIFIED_TRANSITION
<Jn>:<id>` e não cobre a transição (remover um step ou a asserção de estado
volta a gerar `MISSING_TRANSITION <id>`/`missing>0`). Além disso,
`check-coverage.mjs` valida em ordem determinística:

- forma do catálogo (`INVALID_CATALOG`), J1–J11 obrigatórias (`MISSING_JOURNEY
  <Jn>`), cenários referenciados existentes/casando jornada e lado
  (`MISSING_SCENARIO <id>`, `SCENARIO_JOURNEY_MISMATCH`,
  `SCENARIO_SIDE_MISMATCH`, `DUPLICATE_SCENARIO`), cada lado obrigatório com
  pelo menos um cenário real (`MISSING_JOURNEY_SIDE <Jn>:<side>`);
- transições de produção existentes no chart (`UNKNOWN_TRANSITION <id>`),
  cobertas por alguma jornada com evidência (`MISSING_TRANSITION <id>`);
- chart de teste declarado em `test_charts` não pode ser chart de produção
  (`INVALID_TEST_CHART <Jn>:<chart>`) e cenário com tag `prefetch-chart` exige
  `test_charts` (`MISSING_TEST_CHART <scenario>`).

Saída estável das duas matrizes (contrato e jornadas):

```bash
node packages/state-engine/scripts/check-coverage.mjs
# coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0
# journeys: scenarios=33 transitions_required=35 transitions_covered=35 missing=0
```

`missing` na primeira linha é a matriz estado × evento do reducer; `missing` na
segunda é a matriz de transições/jornadas (soma de transições, jornadas, lados e
cenários ausentes, incluindo crítica fora de `required_transitions`). Qualquer
remoção de vetor, transição, step, asserção, cenário ou jornada falha nomeando
o ID.

### J1–J11: antes / durante / depois e evidência negativa

| Jornada | Antes | Durante | Depois | Evidência negativa (resumo) |
|---|---|---|---|---|
| J1 | `idle`, sem tokens/observer/efeitos | `loading.manifest` com canais `manifest`+`playback`, `load-source` e spinner; no loopback `checking` com worker ativo sem sinal | `ready.playing`/epoch 1, `start-load`, spinner off; loopback `serving`+emissão `MANIFEST_READY` | não há `seek` nem controles em `idle`; durante não é `ready.playing`; observer/efeito extra falha |
| J2 | `idle` sem token `seek` | `seeking.requesting`/epoch 2 com `send-seek-demand` alvo 10 ativo; servidor `checking` com `check-segment` | `ready.playing` direto por `SEGMENT_READY`, sem `waiting`; servidor `serving` emite uma vez | nunca passa por `seeking.waiting`/`SEGMENT_PENDING`; token `seek` liberado; nenhum emit antes do serve |
| J3 | `idle` sem token `seek` | `seeking.waiting`/epoch 2 com spinner; servidor `producing.running` com `produce-segment` bloqueado | `ready.playing` por `SEGMENT_READY`; servidor `serving`+`serve-segment` emite | `waiting` não ocorre em J2; nenhum `SEGMENT_READY`/serve durante check/produce; `seek` deixa de estar ativo |
| J4 | `idle`, sem pedido antigo ativo | seek antigo 120 (epoch 2) `aborted=true`/suprimido; servidor single-flight 1 worker e `cancelled=1`; seek 30 (epoch 3) ativo | pousa em `ready.playing`/30; servidor só produz/serve/emite epoch 3 | resposta antiga de 120 não muda estado/UI/observer; nenhum emit de 120; worker antigo `signal_set=true` |
| J5 | `idle` com `drag.moves=0` | 40 `dragMove` sem `SEEK`/request; commit único gera 1 `send-seek-demand` alvo 400; servidor 1 worker/key | `ready.playing`/400, `drag.commits=1`; servidor só serve 400 | requests parciais 10/390 e >1 commit estão ausentes; `checks`/`serves` não excedem 2; worker por key único |
| J6 | `idle` sem eventos de seek | dois seeks 10→epoch 2 / 20→epoch 3; primeiro abortado; servidor `serving` antigo cancelado | só epoch 3 de 20 pousa em `ready.playing`; observer final 5 entradas no cliente | resposta atrasada epoch 2 não altera estado/view/observer/efeitos/tokens; nenhum `SEGMENT_READY` stale emitido |
| J7 | `ready.playing`/`producing.running` com spinner off | pausa `ready.paused`; stall `stalled`; servidor `producing.throttled` em dois ciclos mantendo worker | `PLAY`/`BUFFER_READY` voltam a `ready.playing`; `THROTTLE_RESUME` volta a `running` e serve | `PAUSE`/`PLAY` duplicados rejeitados sem observer/efeito; worker de produce não é substituído nem duplicado |
| J8 | `ready.playing`/`loading`/`checking` com falha | transitório em `ready`/`seeking`/`stalled` → `stalled` e em `loading` → `loading.buffering` com retry; terminal `error`/`failed` (inclui falha de loading, stalled, produce e serve); servidor `failed` emite `SEGMENT_FAILED` uma vez; retry novo worker | transitório pousa `ready.playing`; terminal permanece `error`/`failed`; `ENDED` de ready/stalled e `LOAD` de error/ended cobertos; servidor retry serve epoch 2 | sem `start-load` no terminal; `SEEK` em `error` rejeitado; falha não emite `SEGMENT_READY` e stats zeram |
| J9 | `ready.playing`/`checking`/`producing`/`serving` com canal/waiter ativo | novo seek cancela anterior e desconexão libera canal; servidor cancela em checking/producing/serving (`cancelled`, `signal_set=true`) e retenta de cancelled | novo seek pousa em `ready.playing`; servidor `stats()` zerado e `close` limpa mapa | nunca há 2 tokens `seek` simultâneos; pedido cancelado não emite `SEGMENT_READY`/`SEGMENT_FAILED` |
| J10 | `seeking.requesting`/`checking` com tokens/worker ativos | `ENDED` cancela todos os canais/observer/timers; `DISPOSE` emite `stop-session` em signal limpo; loopback envia cancel e `close` | estado `idle`, zero tokens/observers/timers/pending; servidor zero stats/estados `idle`/gates `finished` | `ENDED`/`DISPOSE`/`close` não deixam token, observer, timer, worker pendente nem resposta tardia aplicada |
| J11 | charts mínimos `clientPrefetch`/`serverPrefetch` sem pedido ativo | `PREFETCH(seg002)` abre canal `prefetch`; `SEEK` preempta/cancela o prefetch (abort/signal) e abre canal atual | `SEGMENT_READY` do seek pousa; resposta `PREFETCH_READY` antiga rejeitada; servidor só emite o alvo atual | canal `prefetch` não convive ativo com seek; nenhum emit/resposta stale; `test_charts` explícitos fora da cobertura de produção |

### Evidência negativa e comandos

Cada cenário mede `before`/`during`/`after` (e checkpoints nomeados quando
necessário) com regras `positive` e `negative` (o negativo exige que a condição
seja falsa), repete 5× com snapshots/steps idênticos e audita ausência de
vazamento após `dispose`/`close`. Os testes de cobertura pinam o negativo da
ferramenta: remover transição única produz
`transitions_covered=34`/`missing=1` e `MISSING_TRANSITION <id>`; remover um
step ou a asserção de estado do cenário produz `UNVERIFIED_TRANSITION
<Jn>:<id>` + `MISSING_TRANSITION <id>` com `missing>0`; remover cenário
(mapeamento ou arquivo) produz `MISSING_SCENARIO <id>`/`MISSING_JOURNEY_SIDE`;
remover jornada produz `MISSING_JOURNEY J11`; transição desconhecida produz
`UNKNOWN_TRANSITION <id>`; crítica fora de `required_transitions` produz
`MISSING_CRITICAL_TRANSITION <id>`; item não crítico na lista produz
`NON_CRITICAL_TRANSITION <id>`; catálogo malformado produz `INVALID_CATALOG`.

```bash
cd packages/state-engine
node scripts/check-coverage.mjs
node scripts/check-contract.mjs
node --test js/tests/contract-coverage.test.mjs
node --test js/tests/journey-client.test.mjs js/tests/journey-loopback.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest python/tests/test_coverage.py -q -p no:cacheprovider
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest python/tests/test_journey_server.py -q -p no:cacheprovider
bash scripts/test-all.sh
bash scripts/verify-isolation.sh
```
