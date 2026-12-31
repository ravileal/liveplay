# Testes — pirâmide, matriz, jornadas e determinismo

Estratégia de teste do motor de estados isolado (`packages/state-engine/`).
Regras gerais de desenvolvimento valem sempre: `~/AGENTS-DEVELOPMENT.md`.

## Pirâmide obrigatória

| Camada | Prova o quê | Fakes / harness | Onde |
|---|---|---|---|
| Unitários | Validação de chart, reducer puro, epoch, rejeições, strategy, cancellation registry, observer, single-flight isolado | Dados puros, fixtures JSON | `js/tests/unit-*.test.mjs`, `python/tests/test_unit_*.py` |
| Integração de componentes | Runtime cliente + transporte/relógio falsos; bridge servidor + worker/barreira falsos; protocolo/serialização; concorrência (single-flight, joiners, cancelamento, resposta atrasada) | `test-harness/js/{fake-clock,fake-transport,deferred,recording-observer,scripted-server}.js`; `test-harness/python/{fake_clock,fake_worker,recording_client}.py` | `js/tests/integration-*.test.mjs`, `python/tests/test_integration_*.py` |
| Contrato cruzado | Mesmos vetores JSON em JS e Python com saída idêntica (estado, efeitos, rejeições) | `contract/vectors/*.json` | `js/tests/contract-*.test.mjs`, `python/tests/test_contract_*.py` |
| Jornadas de domínio | Cenários realistas J1–J11 contra o módulo isolado, com loopback JS ↔ Python | `test-harness/scenarios/*.json` (catálogo e formato em `docs/state-engine/journeys.md`), `journey-harness.js`/`journey_harness.py`, `server_stdio.py` | `js/tests/journey-*.test.mjs`, `python/tests/test_journey_*.py` |
| Gate | Soma de tudo + `coverage missing=0` + reviewer separado read-only | Scripts do módulo e `scripts/gate.sh` (onda 4) | `scripts/test-all.sh`, `scripts/verify-isolation.sh`, `scripts/check-coverage.mjs` |

Cada fase fecha em `RED` (teste falha pelo motivo esperado e nomeado) → `GREEN`
mínimo → regressão das suítes relacionadas → docs/TODO → reviewer separado
read-only → commit.

## Regras obrigatórias de asserção

1. **Antes / durante / depois**: toda transição é medida nos três pontos, nunca
   só no estado final.
   - **Antes:** estado/canal/worker de origem visível; condição inicial positiva
     e negativa (ex.: nenhum token ativo; nenhum pedido antigo pendente).
   - **Durante:** estado intermediário esperado (ex.: pedido ativo com
     `AbortSignal` não abortado; worker único executando; estado de destino
     ainda ausente).
   - **Depois:** estado de destino e o que apareceu; e o que sumiu/continua
     ausente (ex.: token anterior abortado, resposta antiga sem efeito, stats
     zerados).
2. **Asserção positiva + negativa** em cada ponto: confirmar o que deve existir
   e o que não pode existir. Só a positiva passa por acidente.
3. **Transição proibida é testada explicitamente**: caminho inválido devolve
   `Decision` com `rejected` estável (`INVALID_STATE`/`INVALID_TRANSITION`/
   `STALE_EPOCH`), sem mudar estado, sem gerar efeito e sem crash/deadlock;
   `INVALID_STATE` devolve o state de entrada com o mesmo valor/shape.
4. **Nada só de caminho feliz**: toda fase cobre o caminho válido, a rejeição, a
   resposta velha e o cancelamento com asserção negativa.
5. **Determinismo**: nenhuma dependência de relógio real, sleep, rede ou
   `random`; relógio virtual e barreiras controlam o tempo.
6. **Sem vazamento**: ao final de `ENDED`/`DISPOSE`/desconexão/`close()`,
   `activeChannels = 0`, nenhum timer pendente, observer/assinaturas no estado
   inicial, `stats()` e entradas de single-flight zerados.
7. **Sem caminho especial de teste no código de produção**: fakes ficam no
   harness/testes.
8. **Bug corrigido nasce com regressão pinada** que falha antes e passa depois,
   commitada junto com o fix.

## Medição por camada

### Reducer e epoch (unitário)

- Estado puro: `{ value, context, epochId }`; decisão `{ state, effects, rejected? }`.
- Testes verificam que `state`/`event` de entrada não são mutados, que
  `Decision.state` é cópia e que o reducer não acessa relógio/random/timer/I/O
  (scanner de isolamento + revisão).
- Epoch: `startsEpoch: true` incrementa antes de montar os efeitos; efeitos
  carregam o epoch novo; resposta com `epochId` antigo devolve `STALE_EPOCH`
  antes de qualquer transição, mantendo estado e `effects: []`.
- Ordem dos efeitos: `exit` (interno → externo), `entry` (externo → interno) e
  efeitos da transição preservam a ordem declarada no chart (asserção positiva
  da ordem e negativa de efeito extra).
- Matriz: `contract/vectors/reducer-matrix.json` cobre os 228 pares
  estado × evento dos dois charts (13×12 `clientPlayer`, 8×9
  `serverDelivery`), executados inteiros nos testes JS e Python base; a
  cobertura é recalculada nos dois lados para falhar se faltar par.

### Runtime cliente (integração)

- Antes: canal sem token; depois de efeito: exatamente 1 token ativo por canal.
- Novo efeito no mesmo canal aborta o `AbortSignal` anterior antes de iniciar o
  novo; efeito em outro canal não afeta o primeiro.
- Resposta do pedido abortado, mesmo resolvendo depois, entra na fila como
  evento, é rejeitada por epoch e não muda estado nem notifica observer.
- Observer recebe `{ state, previousState, event, effects }`; assinante que
  lança exceção não derruba a fila nem os demais; unsubscribe para notificações.
- `dispose` cancela primeiro os canais pré-existentes; os efeitos gerados pelo
  `DISPOSE` (ex.: `stop-session`) rodam em signal novo não rastreado que
  permanece não abortado e completa o request, enquanto dispatch reentrante
  durante o dispose é rejeitado. Limpa timers/observers/assinaturas e ignora
  promises pendentes; mesmo quando o reducer rejeita `DISPOSE` (ex.: `seeking`
  sem `payload.position`), o teardown de canais/observers acontece
  independentemente e respostas tardias não mudam estado nem notificam.
- `activeChannels()` do runtime/registry zera após conclusão, cancelamento e
  dispose; efeito `op: "cancel"` não é enviado ao transporte.

### Server bridge e single-flight (integração concorrente)

- 5 pedidos simultâneos da mesma `key` → 1 worker; todos os 5 waiters recebem a
  mesma resposta; `key` diferente → 2 workers em paralelo.
- Cancelar 1 waiter mantém o trabalho para os 4 restantes; cancelar o último
  seta o signal/cancel event, o worker encerra e `emit` não recebe resultado
  tardio (asserção negativa).
- Erro do worker é compartilhado por todos os waiters e limpa a entrada; pedido
  novo depois de cancelamento/erro inicia worker novo.
- Novo epoch no mesmo canal cancela tickets antigos; desconexão cancela o
  waiter; `close()` cancela tudo e zera `stats()`.
- Barreiras/eventos determinísticos (`threading.Event`, fake worker), sem
  busy-wait nem sleep real.

### Strategies (unitário)

- Iterar todos os estados/subestados dos charts exige strategy direta ou
  herdada; filha sobrescreve pai; path exato não é sombreado.
- Estado desconhecido lança `StrategyNotFound` com o path (nunca fallback
  silencioso).
- Strategy expõe apenas `view` e `intents`; teste com spy negativo prova que
  render não altera estado nem chama reducer; intents devolvem apenas os
  eventos esperados.

## Matriz estado × evento e cobertura

- **Reducer:** vetores em `contract/vectors/reducer-matrix.json` cobrem 100%
  dos pares `(estado do chart, evento declarado)` — válidos e proibidos — para
  `clientPlayer` e `serverDelivery`, com estado inicial/contexto e expectativa
  (`state`, `effects`, `rejected` opcional). Os dois lados executam a mesma
  matriz.
- **Cobertura:** `scripts/check-coverage.mjs` (ondas 1–3) rederiva a matriz dos
  charts com `scripts/generate-vectors.mjs` e falha se algum par estado × evento
  não tiver vetor (ou se um vetor divergir/sobrar/duplicar); imprime linha
  estável: `coverage: states=<n> transitions=<n> forbidden=<n> covered=<n> missing=0`
  (`states=21 transitions=95 forbidden=133 covered=228 missing=0` na onda 1).
  Estado = total de estados declarados (compostos incluídos); `transitions` =
  pares cobertos com transição válida; `forbidden` = pares cobertos rejeitados;
  `covered` = `transitions + forbidden`; `missing` = pares esperados sem vetor.
- **Transições × jornadas (task 3.5):** `check-coverage.mjs` válida o catálogo
  (`validateCatalog`/`validate_catalog`, também disponível no harness JS/Python),
  exige J1–J11 presentes e mapeadas a cenários reais (com lados obrigatórios),
  valida `{chart, from, event, target}` contra os charts de produção e rederiva
  dos charts o conjunto crítico independente: `startsEpoch`, `guard`, entrada
  em `waiting`/`stalled`/`error`/`ended`/`throttled`/`cancelled`/`failed` ou
  efeitos `cancel`/`cancel-worker`/`start-load`/`pause-worker`/`resume-worker`
  (34 transições: 20 `clientPlayer` + 14 `serverDelivery`). A lista
  `required_transitions` tem de ser exatamente esse conjunto
  (`MISSING_CRITICAL_TRANSITION`/`NON_CRITICAL_TRANSITION`). Cada claim de
  `journey.transitions` só cobre se um cenário mapeado despacha o evento nos
  steps (ou equivalente) e afirma `from`/`target` em `expect` (trios
  before/during/after ou checkpoints nomeados; `UNVERIFIED_TRANSITION` caso
  contrário). Imprime a linha estável
  `journeys: scenarios=33 transitions_required=35 transitions_covered=35 missing=0`.
  J11 usa charts mínimos de teste (`test_charts: clientPrefetch/serverPrefetch`)
  e `transitions: []`, explicitamente fora da cobertura de produção (follow-up
  no TODO). Remover transição/step/asserção/cenário/jornada falha nomeando o ID
  (`MISSING_TRANSITION`/`UNVERIFIED_TRANSITION`/`MISSING_SCENARIO`/
  `MISSING_JOURNEY`/`MISSING_JOURNEY_SIDE`); transição inválida/fora da lista dá
  `UNKNOWN_TRANSITION`/`UNEXPECTED_TRANSITION`; catálogo malformado dá
  `INVALID_CATALOG`.
- Qualquer item sem vetor/jornada é `missing>0` nomeado; o gate falha.

## Contrato cruzado JS ↔ Python

- Vetores são a fonte única; nenhum lado gera o próprio vetor em tempo de teste.
- Comparação da serialização canônica da `Decision` (JSON compacto com chaves
  ordenadas recursivamente) depois de normalizar os mesmos campos nos dois
  lados; as suítes JS e Python chamam a implementação da outra linguagem em
  subprocesso e comparam os 228 JSONs canônicos idênticos.
- `scripts/generate-vectors.mjs` é a origem reproduzível da matriz
  (`--check` compara byte a byte com `reducer-matrix.json`); `version` do chart
  aceita apenas `1` numérico (`1.0` incluído) e rejeita booleano/string/outro
  número nos dois lados; chaves numéricas de `keyFrom` seguem `String(number)`
  do ECMAScript nos dois lados (limites `1e-5`, `1e-7`, `1e21`, `>2^53`).
- Fixtures inválidos de chart comparam `code`/`path` idênticos nos dois lados
  (`UNKNOWN_TARGET`, `UNKNOWN_EVENT`, `MISSING_EFFECT_KEY`, ...).
- Famílias: `fixtures/*.json` (task 1.1), `reducer-matrix.json` (1.2/1.3),
  `protocol.json` (2.4, validado nos dois idiomas com comparação cruzada de
  serialização canônica e `code`/`path`; integração cliente↔fake server em
  `js/tests/integration-client-server.test.mjs`).

## Jornadas de domínio

Catálogo em `test-harness/scenarios/` (`catalog.json`); formato de cenário,
regras de snapshot e expectativas em `docs/state-engine/journeys.md`. Cada
cenário mede antes/durante/depois, positivo/negativo, snapshots repetidos e
ausência de vazamento.

| ID | Cenário |
|---|---|
| J1 | Cold start → load → manifest → playing |
| J2 | Seek dentro do buffer pousa direto |
| J3 | Seek além da fronteira → waiting → ready |
| J4 | Seek para trás em gap (regressão do bug): pede segmento alvo, não mantém pedido antigo, pousa no alvo |
| J5 | Rajada/arraste de seek (40 movimentos → 1 commit); último alvo vence |
| J6 | Resposta atrasada de epoch antigo não muda estado/UI |
| J7 | Pausa/retoma e throttle (`running`/`throttled`) sem estado inconsistente |
| J8 | Falha transitória → retry → ready; falha terminal → error |
| J9 | Cancelamento/desconexão libera canal e cancela worker/waiter |
| J10 | `ENDED`/`DISPOSE`/`close` cancela tudo e zera tokens/timers/observers/stats |
| J11 | Prefetch em canal separado é cancelado/preemptado por seek atual |

- **Cliente (J1–J11):** task 3.2 — 13 cenários `client-*.json` dirigidos por
  `js/tests/journey-client.test.mjs`, adaptador com `FakeTransport`/`FakeClock`/
  `RecordingObserver`, repetição N=5 no mesmo processo e 13 jornadas cobertas
  (J5 arraste 40 movimentos → 1 commit; J7 pausa/retoma + stall; J8 transitório
  + terminal; J10 `ENDED`/`DISPOSE` zerando tokens/timers/observers; J11
  prefetch preemptado por seek).
- **Servidor (task 3.3):** 10 cenários `server-*.json` em
  `python/tests/test_journey_server.py` cobrindo J2/J3/J4/J5/J6/J7/J8/J9/J10/J11
  contra `ServerBridge` com `FakeWorkerTable`/`RecordingClient`/`FakeClock`,
  repetição N=5, `wait_stats` como barreira sem sleep, auditoria de `dispose`
  (stats/gates/estado zerados) e verificação negativa de `emit` para pedidos
  cancelados/epoch antigo. J11 usa o chart mínimo de teste `serverPrefetch` via
  `ServerBridge(..., chart_id="serverPrefetch")` porque `serverDelivery` v1 não
  declara prefetch.
- **Loopback cruzado (task 3.4):** 5 cenários `loopback-*.json` em
  `js/tests/journey-loopback.test.mjs` cobrindo J1/J4/J5/J6/J10 com runtime
  cliente JS sobre `StdioTransport` + `server_stdio.py` (Python real
  `ServerBridge`/`FakeClock` + workers determinísticos por gate virtual),
  repetição N=5, snapshots `{ client, server, transport }` coerentes (mesmo
  alvo, epoch canônico, clocks iguais, resposta velha não emitida/aplicada,
  worker cancelado com `signal_set=true`), auditoria pós-`dispose` (`tokens` do
  cliente zerados, `stats` do servidor zerado, estados `idle`, gates
  `finished`, filho `exit=0`, sem stderr, stdio destruído e nenhum
  `ChildProcess` órfão).
- Cada jornada é repetida N=5 vezes no mesmo processo com snapshots idênticos;
  stress da onda 4 repete J4/J5 20× e rajadas de 500–1000 seeks.

## Determinismo e harness

- **JS:** `test-harness/js/fake-clock.js` (tempo virtual, timers ordenados por
  tempo e id), `deferred.js`, `fake-transport.js` (promises controladas),
  `recording-observer.js`, `scripted-server.js` (fake server protocolado com
  single-flight, latência/out-of-order e cancel por canal/epoch),
  `journey-harness.js` (validação/runner de cenários, snapshots
  `state/effects/observer/tokens/workers`, checkpoints e expectativas;
  `createClientSnapshot` exige runtime, transport, observer com `entries[]` e
  clock explícitos, sem fallback silencioso). Jornadas cliente em
  `js/tests/journey-client.test.mjs` + `test-harness/scenarios/client-*.json`.
  Futuro: `stdio-transport.js`.
- **Python:** `test-harness/python/fake_clock.py` (tempo virtual em ms, ordem
  por tempo e id), `fake_worker.py` (`FakeWorkerTable` com gates/barreiras por
  chamada e `cancel_only`), `recording_client.py` (`RecordingClient` thread-safe
  com espera por contagem/evento) e `journey_harness.py` (mesmo contrato de
  cenário/snapshot/expectativas do lado JS). Futuro: `server_stdio.py`.
- Nenhum teste usa `sleep` real, relógio do sistema, rede, DOM, ffmpeg ou
  `random`; o tempo avança só por `advance(ms)` e respostas são liberadas por
  deferred/barreiras (`threading.Event` no lado Python).
- Testes de isolamento: `verify-isolation.sh` varre imports/paths proibidos
  (`app.`, `packages/player-ui`, `test/`, `/home/`, `liveplay`), relógio/random
  global, timers e dependências externas em `package.json`/`pyproject.toml`, e
  roda `test-all.sh` numa cópia temporária do módulo com cwd/`PYTHONPATH`/
  `NODE_PATH` fora do liveplay; a impressão digital do repo antes/depois
  reprova escrita (`forbidden repo write`). Categorias estáveis:
  `forbidden import`, `forbidden reference`, `forbidden clock/random`,
  `forbidden timer`, `forbidden dependency`, `forbidden repo write`. Os testes
  negativos do script em `js/tests/unit-harness.test.mjs` cobrem as duas
  linguagens e um caso positivo com `test-all.sh` stub.
- Repetições comparam snapshot/serialização de estado, efeitos, observer,
  tokens, timers, workers e stats; `runScenarioRepeated`/`run_scenario_repeated`
  repetem o mesmo cenário N vezes (default 2) e falham no primeiro caminho
  divergente; qualquer diferença ou resíduo falha.
- **Loopback determinístico:** o cenário loopback avança o relógio JS e o
  `StdioTransport` envia `advance` ao Python, que libera os gates devidos em
  ordem `(due, sequência)` e só responde ao ack depois de os workers
  terminarem/escreverem as respostas; nenhum `sleep` real, `Date.now`,
  `performance.now` ou timer é usado no caminho determinístico (o timeout de
  barreira Python é apenas guarda de hang). Os testes diretos falham se uma
  expectativa de cenário divergir (`JourneyExpectationError`) ou se o alvo da
  resposta não casar com o worker do servidor; o teste final confere ausência de
  `ChildProcess`/stdio em `process._getActiveHandles()`.

## Comandos e provas

Na onda 0:

```bash
bash packages/state-engine/scripts/test-all.sh
# STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)

node packages/state-engine/scripts/check-contract.mjs
# contract: ok charts=2 schemas=2 vectors=12

bash packages/state-engine/scripts/verify-isolation.sh
# verify-isolation: PASS extracted test-all
```

A partir da onda 1/3: `node packages/state-engine/scripts/check-coverage.mjs`
imprime as duas linhas estáveis (`coverage: ... missing=0` e
`journeys: scenarios=33 transitions_required=35 transitions_covered=35 missing=0`);
os testes negativos em `js/tests/contract-coverage.test.mjs` e
`python/tests/test_coverage.py` provam `missing>0` com ID nomeado ao remover
transição/cenário/jornada de um fixture. A partir da onda 4, `bash
scripts/gate.sh` inclui o passo `state-engine` antes do pytest/node e termina
em `GATE: PASS <total> tests (pytest <a>, node <b>, state-engine <c>)`; se o
`test-all.sh` falhar ou não terminar com a linha `STATE-ENGINE: PASS` com
contagens consistentes, o gate para em `GATE: FAIL state-engine`.

Cada fase registra no `TODO.md` a prova numérica: comandos, contagens reais de
testes, estados/transições cobertos, resultado do gate e veredito do reviewer
por item. RED/GREEN citam o motivo esperado da falha e o resultado medido.
