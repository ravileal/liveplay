# 56 — Motor de estados client-server do player

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Problema
O estado de reprodução/seek/remux do liveplay está espalhado por campos e condições implícitas em `app/stream.py` (`_HlsProc`, throttle, waits, runs, single-flight de poll) e em `packages/player-ui/src/engine.js` (`gen`, `seekPending`, `seekSlow`, guards, retries, timers). Não existe uma máquina de estados formal, o descarte de respostas velhas é ad hoc (epoch local em `subs.js`, `state.gen` em `engine.js`) e cancelamento/single-flight não têm contrato único. Isso já produziu o bug de seek para trás em gap (servidor + cliente) e torna o fluxo difícil de testar por transição.

## Objetivo
Construir um módulo **isolado** em `packages/state-engine/` que implementa a arquitetura em 5 camadas da estratégia de motor de estados:

1. **Definição** declarativa (statechart em dados: estados, subestados, eventos, guardas, entry/exit, canais).
2. **Núcleo puro** `(estado, evento) => {estado, efeitos}` com `epochId`.
3. **Ponte cliente**: runtime + observer + cancelamento ativo por canal.
4. **Ponte servidor**: single-flight + cancelamento de trabalho.
5. **Consumo**: strategy indexada pelo estado atual, sem decidir transições.

O módulo deve ser testável e extraível como biblioteca sem depender de `app/`, `packages/player-ui/`, HTTP, DOM ou ffmpeg. Só depois de todas as ondas do módulo verdes é que ele é integrado ao liveplay (ondas 5 e 6).

## Não-objetivos
- Não substituir hls.js, ffmpeg, rotas HLS ou o player UI nesta fase.
- Não implementar Worker Pool/fila de prioridade agora; apenas deixar `channel`/`key`/metadata prontos para plugar.
- Não publicar pacote, tag ou release; release/deploy é pela pipeline do hub com ok explícito do operador.
- Não mudar `CONTRACT`/`VERSION` antes da integração (ondas 5/6).

## Layout do módulo (extraível)
```
packages/state-engine/
  README.md
  contract/
    statechart.schema.json
    protocol.schema.json
    charts/client-player.json
    charts/server-delivery.json
    vectors/                          # vetores compartilhados JSON (reducer/protocolo/matrix)
  js/
    package.json                      # @ravileal/state-engine, type=module, zero deps runtime
    src/{index,definition,reducer,epoch,strategies,cancellation,observer,runtime}.js
    tests/{unit-*,integration-*,journey-*,contract-*}.test.mjs
  python/
    pyproject.toml                    # state-engine, stdlib only
    state_engine/{__init__,definition,reducer,epoch,strategies,cancellation,single_flight,server_bridge}.py
    tests/{test_unit_*,test_integration_*,test_journey_*,test_contract_*}.py
  test-harness/
    js/{fake-clock,fake-transport,recording-observer,scripted-server}.js
    python/{fake_clock,fake_worker,recording_client,server_stdio}.py
    scenarios/*.json                  # catálogo de jornadas/fixtures determinísticos
  scripts/{test-all.sh,check-coverage.mjs,verify-isolation.sh}
```

## Contratos centrais
- **Estado:** `{ value: "<dot.path>", context: {...}, epochId: int }`; estado inicial do chart `epochId = 0`.
- **Evento:** `{ type, epochId?, payload? }`; respostas assíncronas carregam o `epochId` do efeito que as originou.
- **Decisão:** `{ state, effects, rejected? }`; transição proibida/evento inválido devolve `rejected.code = "INVALID_TRANSITION"` sem mudar estado; resposta com `epochId` antigo devolve `rejected.code = "STALE_EPOCH"` sem mudar estado nem gerar efeitos.
- **Efeito:** sempre nomeado por `channel`/`key`; `{ op, channel, key?, args, epochId }`; `op` é resolvido por um registry injetado (nunca I/O no reducer).
- **Epoch:** eventos que iniciam nova intenção (`startsEpoch: true` no statechart) incrementam `epochId`; a guarda de entrada do reducer descarta respostas antigas.
- **Cancelamento ativo:** runtime e bridge mantêm no máximo um pedido ativo por `channel`; novo efeito no canal aborta o token anterior antes de iniciar; `exit`/dispose cancela apenas o canal correspondente; `cancelAll` no dispose.
- **Observer:** notifica `{ state, previousState, event, effects }`; falha de assinante é isolada e não derruba o motor.
- **Single-flight:** pedidos simultâneos da mesma `key` executam o worker uma única vez e compartilham o resultado; cancelar um waiter não mata o trabalho enquanto houver outro waiter; o último cancelamento sinaliza o worker e nenhum resultado tardio é emitido.
- **Strategy:** registry indexado por caminho de estado (com fallback hierárquico); retorna descrição/visão e intenções, jamais decide transição; estado sem strategy é erro explícito.

## Statecharts de referência (v1)
- **`clientPlayer`:** `idle` (inicial); `loading` (`manifest` inicial, `buffering`); `ready` (`playing` inicial, `paused`); `seeking` (`requesting` inicial, `waiting`); `stalled`; `ended`; `error`. Eventos: `LOAD`, `MANIFEST_READY`, `PLAY`, `PAUSE`, `SEEK`, `SEGMENT_PENDING`, `SEGMENT_READY`, `BUFFER_EMPTY`, `BUFFER_READY`, `FAILED`, `ENDED`, `DISPOSE`. `SEEK` incrementa epoch, cancela pedidos do canal `seek` e emite efeito de demanda/segmento.
- **`serverDelivery`:** por `key`/canal: `idle` (inicial); `checking`; `producing` (`running` inicial, `throttled`); `serving`; `cancelled`; `failed`. Eventos: `REQUEST`, `CHECK_READY`, `CHECK_MISSING`, `THROTTLE_PAUSE`, `THROTTLE_RESUME`, `SEGMENT_READY`, `CANCEL`, `FAIL`, `RESET`. `CANCEL`/epoch novo leva a `cancelled` e interrompe o worker.

Os charts completos e as guardas são dados em `packages/state-engine/contract/charts/*.json`; a semântica de carga/validação fica em `contract/protocol.schema.json` + `docs/state-engine/protocol.md`.

## Pirâmide de testes obrigatória
1. **Unitários:** definição/validação, reducer puro, epoch, strategy, cancellation registry, observer, single-flight isolado. Matriz exaustiva estado × evento (válidos e proibidos), com antes/durante/depois e asserção positiva+negativa.
2. **Integração de componentes:** runtime cliente + transporte/relógio falsos; bridge servidor + worker/barreira falsos; protocolo/serialização; concorrência (single-flight, joiners, cancelamento, resposta atrasada).
3. **Contrato cruzado:** mesmos vetores JSON executados em JS e Python; saída idêntica (estado, efeitos, rejeições).
4. **Jornadas de domínio:** cenários realistas em `test-harness/scenarios/` executados contra o módulo isolado: primeiro play, seek no buffer, seek além da fronteira, seek para trás em gap (regressão), rajada/arraste de seek, resposta fora de ordem, throttle pausa/retoma, falha transitória/terminal, cancelamento/desconexão, fim/dispose, prefetch preemptado. Cada jornada mede antes/durante/depois, positivo/negado, determinismo (N repetições) e ausência de vazamento (tokens/workers/observers/timers).
5. **Gate:** toda fase fecha com RED→GREEN, suíte do módulo, contrato cruzado, matriz de cobertura 100% e reviewer separado read-only.

## Ondas e portas (gate de saída)
- **Onda 0 — Fundação:** esqueleto extraível, contrato v1, harness determinístico, docs base. Saída: skeleton + schemas + isolation check verdes.
- **Onda 1 — Núcleo puro:** definition/validator + reducer + epoch + lineage de charts; vetores cruzados e matriz estado×evento 100%. Saída: unit + contract verdes.
- **Onda 2 — Pontes:** runtime cliente (cancelamento/observer) + server bridge (single-flight/cancelamento) + strategies; integração com fakes e concorrência. Saída: unit + integration + contract verdes.
- **Onda 3 — Jornadas:** harness de cenários e catálogo de jornadas nos dois lados + loopback cruzado; cobertura de estados/transições/jornadas. Saída: journeys + matriz 100% + `docs/state-engine/journeys.md`.
- **Onda 4 — Endurecimento e extração:** API congelada, packaging, isolate-copy test, stress/leak/determinismo, review, docs de API/extração, entrada do módulo no `scripts/gate.sh`. Saída: `verify-isolation.sh` + gate liveplay com módulo verde + reviewer PASS.
- **Onda 5 — Integração servidor:** adapter no `app/stream.py` atrás de flag (default off), paridade com caminho antigo, testes de rotas/HLS/sessão/throttle/cancelamento, E2E local com ffmpeg real. Saída: suíte Python + paridade + E2E servidor.
- **Onda 6 — Integração cliente + E2E real:** adapter no `packages/player-ui` atrás de flag, paridade/regressão com testes atuais, build/dist, E2E Chromium+servidor real (incluindo seek para trás no gap), docs/contrato, review e decisão de default/rollout. Saída: `GATE: PASS` + E2E real + reviewer PASS; release só com ok explícito via pipeline do hub.

Detalhe executável (fases, arquivos, interfaces, testes, provas): `docs/plans/2026-12-30-state-engine.md`.

## Owner paths (onda 0–4)
- `packages/state-engine/**`
- `docs/state-engine/**`
- `docs/plans/2026-12-30-state-engine.md`
- `spec/56-state-engine.md`
- `TODO.md`
- `AGENTS.md` (referência aos docs)
- `scripts/gate.sh` (somente na Onda 4, para rodar o módulo)

Owner paths da integração (ondas 5–6): `app/stream.py`, `app/main.py`, `packages/player-ui/src/**`, `packages/player-ui/dist/**`, `test/**`, `CONTRACT.md`, `README.md`, `docs/hls-seek-and-remux.md`, `docs/state-engine/integration-liveplay.md`.

## Ban-list
- Módulo não importa `app.*`, `packages/player-ui/*`, `test/*`, DOM, HTTP, ffmpeg ou relógio/random global; só stdlib Python/Node builtins.
- Reducer não faz I/O, não usa timer, não muta entrada; runtime é o único lugar de rede/timer.
- Nenhum efeito sem `channel`/`key`; nenhuma resposta assíncrona altera estado diretamente.
- Strategy não decide transição; nenhum `if/else` de estado no consumo.
- Sem dependências externas novas no módulo; sem alterar runtime do liveplay antes da Onda 5.
- Sem `git add -A`, sem commit na `main`, sem push/merge/deploy/tag sem ok explícito; paths explícitos em commits; worktrees temporárias removidas ao fim.
- Sem teste só de caminho feliz; transição proibida, resposta velha e cancelamento têm que ter asserção negativa.

## Critério de aceite
- Ondas 0–4 fechadas com evidência de RED→GREEN, suíte do módulo, contrato cruzado JS/Python, matriz de cobertura 100%, `verify-isolation.sh` verde e reviewer separado PASS.
- Ondas 5–6 fechadas com paridade caminho antigo × engine, suítes existentes sem regressão, E2E real no player/stack com seek para trás no gap pousando no alvo, `GATE: PASS` e docs/contrato atualizados.
- Nenhum release/deploy executado sem ok explícito; se autorizado, somente pela pipeline do hub.

## Medição
- Cada fase registra no `TODO.md` a prova numérica: comandos, contagens de testes, estados/transições cobertos, resultado do gate e veredito do reviewer por item.
- Jornadas medem snapshots antes/durante/depois; E2E real registra requests de segmento, posição final, cancelamentos e ausência de segmentos/efeitos proibidos.
