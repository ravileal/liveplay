# Jornadas de domínio — catálogo, formato de cenário e harness determinístico

Documento inicial da Onda 3 (task 3.1). O harness e o catálogo vivem em
`packages/state-engine/test-harness/`; os cenários J1–J11 são preenchidos nas
tasks 3.2 (cliente), 3.3 (servidor), 3.4 (loopback) e 3.5 (cobertura).

## Catálogo J1–J11

Fonte única: `packages/state-engine/test-harness/scenarios/catalog.json`
(`version: 1`). Cada jornada tem `id`, `title`, `sides` (superfícies onde
precisa ser coberta), `scenarios` (ids de cenários que a cobrem) e
`transitions` (transições cobertas). Na task 3.1 `scenarios` e `transitions`
estão vazios; as tasks seguintes adicionam cenários e transições.

| ID | Cenário | Lados obrigatórios | Status 3.1 |
|---|---|---|---|
| J1 | Cold start → load → manifest → playing | cliente, loopback | cenário pendente |
| J2 | Seek dentro do buffer pousa direto | cliente, servidor | cenário pendente |
| J3 | Seek além da fronteira → waiting → ready | cliente, servidor | cenário pendente |
| J4 | Seek para trás em gap (regressão): pede segmento alvo, não mantém pedido antigo, pousa no alvo | cliente, servidor, loopback | cenário pendente |
| J5 | Rajada/arraste de seek (40 movimentos → 1 commit); último alvo vence | cliente, servidor, loopback | cenário pendente |
| J6 | Resposta atrasada de epoch antigo não muda estado/UI | cliente, servidor, loopback | cenário pendente |
| J7 | Pausa/retoma e throttle (`running`/`throttled`) sem estado inconsistente | cliente, servidor | cenário pendente |
| J8 | Falha transitória → retry → ready; falha terminal → error | cliente, servidor | cenário pendente |
| J9 | Cancelamento/desconexão libera canal e cancela worker/waiter | cliente, servidor | cenário pendente |
| J10 | `ENDED`/`DISPOSE`/`close` cancela tudo e zera tokens/timers/observers/stats | cliente, servidor, loopback | cenário pendente |
| J11 | Prefetch em canal separado é cancelado/preemptado por seek atual | cliente, servidor | cenário pendente |

Transições no catálogo usam o objeto `{ "chart", "from", "event", "target" }`
(mesmos nomes do statechart). A task 3.5 calcula a cobertura
`journeys: scenarios=<n> transitions_required=<m> transitions_covered=<k> missing=0`
a partir do catálogo e dos cenários.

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
| `expect` | sim | objeto com `before`/`during`/`after` e `positive`/`negative` (todos opcionais dentro dele) |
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
Python.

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

A cobertura completa e o preenchimento de J1–J11 ficam nas tasks 3.2–3.5; este
documento é a referência de formato para todos os arquivos `client-*.json`,
`server-*.json` e `loopback-*.json`.
