# Runtime cliente, ponte servidor e protocolo

Fluxo ponta a ponta entre o runtime cliente (`js/src/runtime.js`) e a ponte
servidor (`python/state_engine/server_bridge.py`), com o protocolo estrito de
transporte definido em `contract/protocol.schema.json` e vetores em
`contract/vectors/protocol.json`.

## Envelopes de transporte

Três envelopes JSON, com chaves conhecidas apenas (`additionalProperties:
false`), validados de forma idêntica em JS (`js/src/protocol.js`) e Python
(`python/state_engine/protocol.py`):

| Envelope | Campos | Regras |
|---|---|---|
| `request` | `{channel, key, epochId, event}` | todos obrigatórios; `channel`/`key` strings não vazias; `epochId` inteiro `>= 0`; `event` é um `Event` válido |
| `cancel` | `{channel, epochId?}` | `channel` string não vazia; `epochId` opcional inteiro `>= 0`; nenhum outro campo (nem `key`) |
| `response` | `{event}` | somente `event`, um `Event` válido |

`Event` continua `{type, epochId?, payload?}`: `type` string não vazia,
`epochId` opcional inteiro `>= 0`, `payload` objeto JSON opcional. Números
integrais em ponto flutuante (`2.0`) são aceitos e normalizados para inteiro
(`2`) nos dois lados; booleano, string, negativo, fracionário, `null` e
`NaN`/`Infinity` são rejeitados.

APIs espelhadas:

- JS: `validateRequest/Cancel/Response`, `parseRequest/Cancel/Response`,
  `serializeRequest/Cancel/Response`, `ProtocolError { code, path, message }`.
- Python: `validate_request/cancel/response`,
  `parse_request/cancel/response`, `serialize_request/cancel/response`,
  `ProtocolError(code, path, message)`.

Validação e parse nunca mutam a entrada e devolvem uma cópia normalizada. A
serialização é JSON compacto canônico (chaves ordenadas recursivamente, UTF-8
sem escape ASCII) com números formatados como `Number::toString` do ECMAScript
nos dois idiomas (`0.000001`, `1e20` → dígitos inteiros, `1e-7`, `1e+21`,
`-0` → `0`, inteiros grandes arredondados como `double`; Python reutiliza
`_format_number`), então `parse(serialize(x))` preserva todos os campos
normalizados e a string é idêntica byte a byte entre JS e Python.

### Códigos estáveis

| Código | Quando | `path` |
|---|---|---|
| `INVALID_ENVELOPE` | envelope não é objeto | `$` |
| `MISSING_FIELD` | campo obrigatório ausente | nome do campo (`key`, `event.type`, ...) |
| `UNKNOWN_FIELD` | campo extra no envelope, evento ou `cancel` | nome do campo (`extra`, `event.extra`, ...) |
| `INVALID_FIELD` | tipo/valor inválido (`channel`/`key` vazios, `epochId` inválido, `payload` não-objeto, ...) | campo (`epochId`, `event.payload`, ...) |
| `INVALID_JSON` | texto JSON malformado ou com conteúdo extra | `$` |
| `DUPLICATE_KEY` | chave repetida no JSON | nome da chave |

Ordem determinística: campos obrigatórios na ordem do schema
(`channel`, `key`, `epochId`, `event`; evento `type`, `epochId`, `payload`),
depois campos desconhecidos em ordem ordenada.

Compatibilidade com as fontes reais: `Effect.channel/key/epochId` e os
`args` do efeito viram `request` no transporte fake; o `event` do request é um
`Event` do contrato; `response.event` é exatamente o evento que o runtime
reentregaria ao reducer; `cancel` usa `channel`/`epochId` como o
`ServerBridge.cancel(channel, epoch_id)`.

## Fluxo cliente (runtime)

1. Intenção do consumidor (`dispatch(event)`) entra na fila serializada do
   runtime e é processada pelo reducer puro.
2. Transição aceita produz `Decision { state, effects }`. O runtime notifica o
   observer com `{ previousState, state, event, effects }` (eventos rejeitados
   não notificam).
3. Efeito `op: "cancel"` é tratado pelo próprio runtime: chama
   `CancellationRegistry.cancel(channel)` e nunca vai ao transporte.
4. Demais efeitos abrem um token ativo no canal (`cancellation.start(channel,
   ...)`): um novo efeito no mesmo `channel` aborta o `AbortSignal` anterior
   antes de iniciar o novo. Canais distintos permanecem independentes.
5. O efeito é enviado ao transporte injetado como `send(effect, { signal,
   epochId, key, channel })`. No harness de protocolo
   (`ScriptedServerTransport`) ele vira um `request` validado e serializado em
   JSON; abortar o signal envia um envelope `cancel {channel, epochId}`.
6. A resposta (`response {event}`) volta pelo transporte, é validada, vira
   evento e reentra na fila via microtarefas (`scheduleResponse`), nunca muda o
   estado diretamente.
7. O reducer aplica a resposta apenas se o `epochId` ainda for o atual; resposta
   de epoch antigo é rejeitada com `STALE_EPOCH`, sem mudar estado nem gerar
   efeito/observer (dupla barreira: cancelamento ativo + epoch).

`ENDED` aceito que leva o estado a `ended` cancela todos os canais ativos
(`cancelAll`), notifica o observer e em seguida limpa entradas e assinaturas do
observer; o runtime não é descartado e um `LOAD` posterior pode abrir nova
sessão e novas assinaturas. `dispose(event?)` cancela todos os canais antes de
aplicar o evento `DISPOSE` (ou o evento explícito recebido, ex.:
`{type:'DISPOSE', payload:{position}}` para o exit de `seeking` derivar a chave
do canal `seek`); os efeitos de teardown saem com signal novo não abortado e
respostas tardias são ignoradas. `dispose()` sem argumento continua emitindo
`{type:'DISPOSE'}` e é rejeitado pelo reducer quando o exit exige payload; o
teardown de canais/observers ocorre nos dois casos. `clock` é aceito/validado,
mas o runtime atual não agenda timers.

## Fluxo servidor (bridge) e single-flight

- `ServerBridge` usa o chart `serverDelivery` por `key` (derivada do payload do
  evento, ex.: `segment`) por padrão; `chart_id` opcional seleciona outro chart
  do mesmo definition (o teste de J11 usa o chart mínimo `serverPrefetch`).
  `submit(event)` reduz, executa efeitos e guarda um estado por `key`.
  Estados de operação são transitórios: `forget(key)` cancela waiters/tickets da
  key, faz `RESET` (volta a `idle`/epoch 0) e remove a entrada de `_states`;
  `state_count()`/`resource_counts()["states"]` expõem o tamanho do mapa. O
  adapter chama `forget` no fim de cada operação, em timeout/stop e no `close`.
- Efeitos chaveados passam pelo `SingleFlight` com chave
  `(channel, op, key)`: pedidos simultâneos da mesma chave compartilham um único
  worker; cada pedido é um waiter com seu ticket.
- Cancelar um waiter remove apenas aquele ticket; o trabalho compartilhado
  continua enquanto houver outro waiter. O cancelamento do último waiter
  sinaliza o worker (`threading.Event`), aborta o trabalho e suprime qualquer
  resultado tardio.
- `ServerBridge` emite respostas (`SEGMENT_READY` / `SEGMENT_FAILED`) somente
  quando o `key`/epoch do registro ainda é atual; resultado de pedido cancelado
  ou substituído não sai. `cancel(channel, epoch_id?)` cancela waiters do canal
  (e epoch, se dado) e leva o estado daquela key a `CANCELLED`; outros canais
  não são afetados.
- `close()` cancela todos os waiters, limpa `_states` e mapas e faz join dos
  workers; os `stats()` (`active_keys`, `active_work`, `waiters`, `cancelled`)
  voltam a zero.

## Invariantes do protocolo e das pontes

- Todo request carrega `channel`, `key`, `epochId` e um `event` válido; todo
  efeito tem `channel` e `key` resolvidos; toda resposta carrega o `epochId` do
  pedido que a originou.
- Envelope inválido é rejeitado explicitamente com código estável, sem mutar a
  entrada nem entrar em fila/single-flight.
- Cancelamento é sempre por escopo: canal no cliente e no protocolo; canal +
  epoch (opcional) no servidor. Cancelar um canal/waiter não afeta outro.
- Resultado de epoch antigo é descartado no cliente (`STALE_EPOCH`) e não é
  emitido pelo servidor para pedido cancelado/substituído.
- O núcleo (`js/src/`, `python/state_engine/`) não usa relógio, random, timers,
  rede, DOM ou HTTP; o harness `test-harness/js/scripted-server.js` também é
  determinístico e não usa timers.

## Harness fake e testes

`test-harness/js/scripted-server.js` expõe:

- `ScriptedServer`: valida `request`/`cancel`/`response` com o módulo de
  protocolo; compartilha uma execução por `(channel, event.type, key)`
  (single-flight); controla a conclusão por `release(seletor, event)` para
  simular latência e respostas fora de ordem; aplica `cancel {channel,
  epochId?}` removendo waiters (último waiter cancela o worker e suprime
  resultado tardio); carimba o `epochId` do waiter na resposta quando o evento
  não traz um; registra `requests`, `cancels`, `responses`, `invalid` e
  `stats()`.
- `ScriptedServerTransport`: adapta `transport.send(effect, context)` ao
  protocolo, faz roundtrip `serialize`/`parse` nos dois sentidos quando
  `roundtrip: true` e converte abort do signal em `cancel`.

## Loopback cruzado JS ↔ Python (stdio determinístico)

`test-harness/js/stdio-transport.js` (`StdioTransport`) e
`test-harness/python/server_stdio.py` fecham o loop cliente JS → servidor
Python real sem rede nem relógio real:

- **Processo/servidor:** `server_stdio.py` carrega o contrato, cria
  `ServerBridge` real (`chart_id="serverDelivery"`), `RecordingClient` e
  `FakeClock`; workers `check-segment`/`produce-segment`/`serve-segment` são
  gates determinísticos que só vencem no tempo virtual (`check`/`serve` 100 ms;
  chaves `manifest`/`session` fazem `CHECK_READY`, as demais `CHECK_MISSING`
  para exercitar `producing`). Não há `sleep` real; `Condition.wait` é apenas
  timeout de hang.
- **Comandos JSON-lines:** `submit` (`request` é string JSON canônica gerada
  por `serializeRequest`/validada com `parse_request`), `cancel` (`cancel`
  canônico via `serializeCancel`/`parse_cancel`), `advance` (`{ms}`; avança o
  relógio, libera gates vencidos em ordem temporal, espera os callbacks e
  responde `{ok, now}`), `close` (fecha o bridge, cancela workers e devolve
  `stats`; o processo continua respondendo `snapshot`) e `snapshot`. EOF fecha
  o bridge (idempotente) e encerra com código 0. Nada é escrito em stdout além
  das linhas JSON; erros de protocolo viram `{ok:false,error:{code,message}}`.
- **Protocolo canônico:** respostas do bridge saem como linha
  `kind:"response"` com `channel`/`key`/`epochId`/`requestId` de roteamento e
  `response` = `serialize_response({event})`; o JS valida com `parseResponse` e
  rejeita divergência de roteamento/epoch em `protocolErrors`/`unmatched`.
  Números seguem o mesmo serializer ECMAScript-compatible dos dois lados.
- **Relógio dos dois lados:** `StdioTransport.syncClock(now)` espera acks
  pendentes, envia `advance` pela diferença e confere `now` no ack; o snapshot
  do servidor também carrega `clock.now`, e o teste exige igualdade com o
  `FakeClock` JS em todas as fases. `whenIdle()`/`snapshot()`/`closeBridge()`
  fazem barreira dos comandos em voo; `shutdown()` rejeita sends pendentes,
  fecha stdin e espera o evento `close` do filho.
- **Adaptação do harness (sem duplicar a ponte no JS):** o runtime JS envia
  todos os efeitos via `effectToRequest`; o `server_stdio.py` encaminha ao
  `ServerBridge` apenas `load-source`, `send-seek-demand` e `stop-session`
  (os demais, como `refresh-loading`/`start-load`, ficam pendentes no
  transporte como efeitos locais). `REQUEST` usa `key` como `payload.segment`;
  ao emitir, o adaptador traduz `SEGMENT_READY`→`MANIFEST_READY` no canal
  `manifest`, acrescenta `payload.position` em `seek` (para o `exit` do estado
  `seeking.requesting` resolver `keyFrom: payload.position`) e usa o `epochId`
  do pedido cliente correspondente. `cancel` do cliente vira `CANCEL` no
  bridge só para o pedido ativo que casa `channel`+`epochId`; cancelados não
  emitem. Single-flight, epoch, cancelamento e `stats()` continuam no
  `ServerBridge` real (o harness só troca a instância de `SingleFlight` por uma
  subclasse observável para acordar a barreira de settle).
- **Snapshot e auditoria loopback:** `{ client, server, transport }` com
  `server.protocol.{requests,cancels,responses}` e `server.closed`; o teste
  `js/tests/journey-loopback.test.mjs` cobre J1/J4/J5/J6/J10 em 5 repetições
  (cenários `test-harness/scenarios/loopback-*.json`), exige coerência de alvo,
  resposta velha não emitida/aplicada, worker cancelado (`signal_set=true`) e
  pós-`dispose`: tokens/observer do cliente e `stats` do servidor zerados,
  estados `idle`, gates `finished`, filho `exit=0`, sem stderr, stdio destruído
  e nenhum `ChildProcess` órfão.

Cobertura (task 2.4):

- `js/tests/contract-protocol.test.mjs` e `python/tests/test_contract_protocol.py`:
  rodam todos os vetores de `contract/vectors/protocol.json`, validam
  normalização/serialização roundtrip e comparam JS↔Python por subprocesso
  (valor normalizado, JSON canônico e `code`/`path` de erro idênticos).
- `js/tests/integration-client-server.test.mjs`: fake server (single-flight,
  out-of-order, cancel por canal/epoch, supressão de resultado tardio, resposta
  inválida) e jornada mínima do runtime cliente sobre o protocolo (guarda
  proibida sem I/O, `SEEK → request → pending → ready`, stale epoch descartado,
  cancelamento de um canal sem afetar outro, roundtrip JSON preservando campos
  e repetição determinística).
- `js/tests/journey-client.test.mjs` + `test-harness/scenarios/client-*.json`
  (task 3.2): J1–J11 no runtime cliente, cada cenário repetido 5× no mesmo
  processo, com antes/durante/depois e regras positivas/negativas. Cobre cold
  start, seek no buffer/fronteira/para trás em gap (regressão), arraste 40×→1
  commit, epoch antigo descartado, pausa/retomada + stall, falha
  transitória/terminal, cancelamento/desconexão, `ENDED`/`DISPOSE` sem
  vazamento e prefetch preemptado por seek. `createClientSnapshot` agora exige
  runtime/transport/observer/clock explícitos e conta apenas workers ativos.
- Comandos: `bash packages/state-engine/scripts/test-all.sh`,
  `bash packages/state-engine/scripts/verify-isolation.sh`,
  `node packages/state-engine/scripts/check-contract.mjs` e
  `node packages/state-engine/scripts/check-coverage.mjs`.
