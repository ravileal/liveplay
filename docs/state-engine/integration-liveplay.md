# Integração no liveplay

Duas integrações independentes, ambas com flag **desligada por padrão** até decisão
explícita de rollout (SE6.5): no servidor, a env `LIVEPLAY_STATE_ENGINE`; no player, a
opção `stateEngine` do `mount()`. Nenhuma delas altera rotas, payloads, `/api/health`,
`VERSION` ou `CONTRACT`.

- **Servidor (`LIVEPLAY_STATE_ENGINE`)**: vazio/unset, `0`, `false`, `no` ou `off`
  (após strip/lowercase) mantêm o caminho legado sem importar o módulo; qualquer outro
  valor não vazio liga (inclui `1`/`true`/`yes`/`on`) e conecta o `StateEngineAdapter`
  (`app/state_engine_adapter.py`) ao `StreamEngine` (`app/stream.py`).
- **Player (`options.stateEngine`)**: default `false`; liga com `true`, `1`, `'1'`,
  `'true'`, `'on'` ou `'yes'`; ausente/`false`/outro valor mantêm o caminho legado.
  `?stateEngine=1` existe só como mapa do host de dev/E2E (a lib não lê `location`).

## Servidor

O adapter carrega o módulo isolado (`packages/state-engine/python`) e o
contrato (`packages/state-engine/contract`) e traduz as operações do
`StreamEngine` para o chart `serverDelivery` através do `ServerBridge` real. A
imagem (`app/Dockerfile`) já copia
`packages/state-engine/python/state_engine/` e `packages/state-engine/contract/`
para `/app/packages/state-engine/`; a flag só decide o caminho. O
`docker-compose.yml` ainda não repassa `LIVEPLAY_STATE_ENGINE`, então o stack
sobe legado por padrão.

| Operação | Evento/estado do chart | Worker (dono real da decisão) |
| --- | --- | --- |
| `ensure_hls` | `REQUEST` → `checking` → `serving` | `_ensure_hls_impl` |
| `hls_seek_demand` | `REQUEST` → `checking` → `serving` | `_hls_seek_demand_impl` (restart de seek via `_restart_at_locked_impl` no mesmo worker) |
| `hls_ready_file` | `REQUEST` → `checking` → `serving` | `_hls_ready_file_impl` |
| `_coalesce` | `REQUEST` → `checking` → `serving` | `_coalesce_impl` |
| throttle | `REQUEST` → `producing.running` ↔ `producing.throttled` → `cancelled` | decisão em `_update_throttle_locked_impl`; adapter só observa e publica `THROTTLE_PAUSE`/`THROTTLE_RESUME` |
| `stop_session` | `CANCEL` nas chaves ativas da sessão → `cancelled`, depois `RESET`/`forget` | `_stop_session_impl` (kill/limpeza continuam no `StreamEngine`) |

Pontos de delegação em `app/stream.py` (só com a flag ligada): `ensure_hls`,
`hls_seek_demand`, `hls_ready_file`, `_coalesce` e `stop_session`; o throttle é
observado por `_sync_state_engine_throttle` depois de `hls_path` e no tick do
reaper (fora de `StreamEngine._lock`; o callback dentro do worker de seek roda
em bypass e não publica o throttle). Os workers chamam as implementações reais
do `StreamEngine` sob bypass de delegação: o adapter não reimplementa argv de
ffmpeg, composição de playlist, histerese de throttle ou restart. Restarts de
seek **não** têm entrada própria no adapter: rodam dentro do worker de
`hls_seek_demand` via `_restart_at_locked_impl` (dono único, sob
`StreamEngine._lock`), sem uma segunda máquina concorrente; o ticket cancelado
é sinalizado no bypass (`signal`) e o worker não chama `_spawn_locked` depois
de stop/cancel. Esperas concorrentes na mesma chave (`_coalesce` e
`hls_ready_file` com `wait=True`) compartilham a operação líder (líder no
`ServerBridge`, seguidores no mesmo resultado/erro/cancelamento), em vez de
rodar N loops sequenciais; cada follower mantém o próprio deadline e, se o
líder termina ou dá timeout antes, re-proba e assume o loop com o budget que
sobrou (como no `_coalesce_impl` legado). `stop_session` incrementa uma
geração de sessão; followers acordados por um líder cancelado detectam a
geração/closed-session e não re-probam nem re-submetem um `REQUEST` novo.
Cancelar a sessão cancela a chave e acorda todos os seguidores:
`hls_ready_file` levanta `FileNotFoundError` (rota 503/404) e `_coalesce`
retorna `False`, como no caminho legado. Timeout ou exceção de uma operação
cancela o ticket/worker no bridge, faz `RESET`/`forget` da chave e limpa os
mapas do adapter antes de retornar, então o próximo `REQUEST` na mesma chave
nunca entra no worker/ticket antigo. `hls_ready_file(wait=False)` usa chave
própria (`ready-now:`) e responde na hora, sem ficar atrás de uma espera ativa
no mesmo arquivo. Operações de escrita por segmento (`ensure`, `seek`) continuam
serializadas por chave. `StreamEngine.close()` (teardown real, chamado no
`finally` de `app/main.py`) para o reaper, mata os remuxers e fecha o adapter
(que fecha o bridge e limpa `_states`).

Chaves usadas nas operações: `ensure:<session>`, `seek:<session>`,
`ready:<session>:<nome>` (espera) ou `ready-now:<session>:<nome>`
(`wait=False`), `wait:<repr(key)>` (o `repr` Python da tupla `key` passada a
`_coalesce`, ex.: `wait:('hls', '<hash>', 0, 'seg00000.m4s')` ou
`wait:('hls-start', '<hash>', 0)`) e `throttle:<session>`. As chaves de
operação existem só durante a operação: o `finally` faz `bridge.forget(key)`
(`RESET` + remoção de `_states`) e limpa os mapas do adapter;
`resource_counts()["states"]` inclui `_states` e zera após operação/stop/close.
A chave `throttle:<session>` é aberta na primeira observação com ffmpeg vivo e
fica em `_session_keys`/`_states` até `stop_session`/`close`, mesmo se o ffmpeg
morrer (a chave só é removida no stop/close; se o estado ficar
`cancelled`/`failed`, a próxima observação com ffmpeg vivo reabre). O limite é
por sessão (uma chave de throttle viva), sem crescimento por operação ou por
repetição de segmentos.

### Mapeamento estado ↔ remux/HLS

| Estado do chart `serverDelivery` | O que significa no remux/HLS |
| --- | --- |
| `idle` | sem operação em voo para a chave; nenhum worker ou ffmpeg iniciado por ela |
| `checking` | operação recebida; o worker de check chama a implementação legada real (`_ensure_hls_impl`, `_hls_seek_demand_impl` — que inclui `_restart_at_locked_impl` —, `_hls_ready_file_impl` ou `_coalesce_impl`) e devolve `CHECK_READY` (resultado pronto) ou `CHECK_MISSING` (precisa produzir) |
| `producing.running` | remuxer/segmento em produção; na chave de throttle, ffmpeg vivo e não pausado |
| `producing.throttled` | remuxer pausado por `SIGSTOP` (processo em estado `T`); saída em disco congelada; a decisão continua em `_update_throttle_locked_impl` |
| `serving` | operação pronta; o worker `serve-segment` devolve `SEGMENT_READY` com o resultado da implementação legada ao chamador |
| `cancelled` | `stop_session`/`CANCEL` cancelou a chave; `hls_ready_file` levanta `FileNotFoundError` (rota 503/404), `_coalesce`/`hls_seek_demand` retornam `False`, `ensure_hls` retorna `None`, o worker é sinalizado e nenhum `SEGMENT_READY` tardio é emitido. A chave é então esquecida (`RESET`/`forget`), então `get_state` depois do stop lê `idle` (epoch 0) |
| `failed` | worker falhou (`FAIL` → `SEGMENT_FAILED`); o adapter relança o erro original capturado do worker quando existe e, senão, levanta `RuntimeError` com a mensagem do `SEGMENT_FAILED` (timeout interno de espera levanta `TimeoutError`, cancela o worker e esquece a chave) |

Paridade exigida entre flag `0` e flag `1` (ver
`test/test_state_engine_server_parity.py`): mesmo resultado/HTTP
(`200`/`503`), mesmos caminhos de segmento/playlist, `requested_segment`, run
atual, sinais/processos vivos, sem efeitos duplicados, e no modo engine
`stats()`/mapas do adapter zerados após a operação, cancelamento ou `close()`.

### Ativação e rollback

- Ativar: qualquer valor não vazio fora de `0`/`false`/`no`/`off` (inclui
  `1`/`true`/`yes`/`on`) em `LIVEPLAY_STATE_ENGINE` no ambiente do
  processo/container do `app` **antes** de criar o `StreamEngine` (lida no
  boot); a flag não é recarregada em quente.
- Desligar: vazio/unset, `0`, `false`, `no` ou `off` (ou remover a variável) e
  reiniciar; volta ao caminho legado do engine sem migração e sem tocar em
  `HLS_DIR`, dados, rotas, payloads, `/api/health`, `VERSION` ou `CONTRACT`. É
  o rollback. Ressalva: o bugfix `_gap_duration(sn, elapsed)` (drift do
  segmento real curto absorvido no GAP seguinte; ver E2E abaixo) é aplicado
  incondicionalmente nos dois caminhos, então o rollback não é byte-a-byte em
  relação ao código anterior a esse fix.
- A decisão de default é manter a flag desligada até decisão explícita de
  rollout (SE6.5); `CONTRACT` não sobe: a integração é aditiva/interna, sem
  mudança de superfície HTTP (regra de versionamento em `CONTRACT.md`).

### Limites

- **Sem fila de prioridade e sem worker pool ainda** (spec 56 deixa para
  depois): o adapter usa só o single-flight por `key`/canal do `ServerBridge` e
  a serialização por segmento no adapter; não há política de prioridade entre
  segmentos nem pool de workers configurável.
- A integração do servidor é independente da do player (flags
  `LIVEPLAY_STATE_ENGINE` e `stateEngine`, ambas default off).
- **Fechamento de conexão TCP crua não é cancelamento**: comportamento
  pré-existente do handler HTTP, igual com a flag desligada. O handler não
  observa o close até tentar escrever a resposta, então fechar o socket no meio
  de uma espera não emite `CANCEL`; a espera compartilhada segue viva para os
  outros waiters. O cancelamento do contrato é o stop explícito
  (`DELETE /api/local/hls?ref=…` ou `DELETE /api/torrents/{hash}/{index}/hls`
  → `stop_session`), que cancela as chaves da sessão, mata o ffmpeg e acorda o
  waiter com 503 em segundos. Se cancelamento por desconexão TCP virar
  requisito, é mudança separada em `app/main.py`.

## Player (cliente)

Flag `options.stateEngine` no `mount()` (`packages/player-ui/src/index.js` →
`engine.js`), default `false`; liga com `true`, `1`, `'1'`, `'true'`, `'on'` ou
`'yes'` e qualquer outro valor/ausente mantém o legado. O smoke/E2E de
desenvolvimento pode traduzir `?stateEngine=1` para essa opção no host (a
página-host de `test/browser/state_engine_e2e.js` faz isso); a biblioteca
continua sem ler `location`/`history`, então o parâmetro não é contrato de
produção. Com a flag desligada o caminho legado permanece o mesmo e nenhum
adapter é criado (`player.stateEngine === null`); com a flag ligada o adapter
fica exposto em `player.stateEngine` para diagnóstico e testes. A decisão é
manter a flag **desligada por padrão até decisão explícita de rollout** (SE6.5).

O adapter (`packages/player-ui/src/state-engine-adapter.js`) importa o módulo
isolado e o chart `clientPlayer` sem alterar `packages/state-engine/`:
`createStateEngineAdapter`, `createPlayerTransport`, `createDefinition`,
`createRuntime`, `createStrategies` e `playerStrategies` são usados por
`createRuntime`/reducer/strategies reais. A definição e o registry de
strategies são criados lazily só quando o adapter é instanciado com a flag
ligada (`getPlayerDefinition`/`getPlayerStrategyRegistry`); importar o módulo
com a flag desligada não executa o setup do motor.

O chart vem do contrato por `packages/player-ui/src/state-engine-chart.js`: em
Node (fonte/testes) o loader lê `packages/state-engine/contract/charts/client-player.json`
com `node:fs` (compatível com Node 18, sem import attributes `with`/`assert`);
no bundle o `build.mjs` lê o mesmo JSON e injeta em `__CLIENT_PLAYER_CHART__`,
sem cópia do chart fora do contrato. O build resolve os builtins
`node:fs`/`node:path` (usados só por loader em Node) para shims inertes em
`src/shims/`; o bundle não carrega I/O de Node e o módulo continua extraível.
O núcleo JS usa `hasOwnProperty.call` no lugar de `Object.hasOwn` (ES2019):
`dist/player-ui.js` tem 0 ocorrências de `Object.hasOwn`, compatível com
browsers/TV antigos mesmo na flag off.

Estados do chart `clientPlayer`: `idle`, `loading.manifest`/`loading.buffering`,
`ready.playing`/`ready.paused`, `seeking.requesting`/`seeking.waiting`,
`stalled`, `ended`, `error`. Eventos: `LOAD`, `MANIFEST_READY`, `PLAY`, `PAUSE`,
`SEEK`, `SEGMENT_PENDING`, `SEGMENT_READY`, `BUFFER_EMPTY`, `BUFFER_READY`,
`FAILED`, `ENDED`, `DISPOSE`. Efeitos: `load-source`, `start-load`,
`send-seek-demand`, `refresh-loading` e `stop-session` (mais o `cancel` interno
tratado pelo runtime, que não vai ao transporte). Canais declarados: `manifest`,
`seek` (`keyFrom: payload.position`), `playback`, `prefetch` (v1 sem
evento/mapeamento próprio; produção sem path de prefetch) e `session`. Guardas: `hasSeekTarget`,
`isTransientFailure` e `isTerminalFailure`. Efeitos locais/síncronos
(`refresh-loading`, `stop-session`) assentam sem resposta de runtime (marcador
interno `PlayerLocalEffectError`, `code="LOCAL_EFFECT"`); ops desconhecidos caem
em `actions[effect.op]` se um chart futuro precisar.

| Origem no player | Evento/estado do chart `clientPlayer` | Efeito / função existente delegada |
| --- | --- | --- |
| `engine.start()` / `retry()` | `LOAD` → `loading.manifest` | `load-source` → `loadSource` (`startHls`/`hls.loadSource`) |
| `Hls.MANIFEST_PARSED`; fallback `startDirect` | `MANIFEST_READY` → `ready.playing` | `start-load` → `startLoad` (`hls.startLoad`); `refresh-loading` → `refreshLoading` |
| `video` `play`/`playing`; `video` `pause` | `PLAY` / `PAUSE` em `ready.playing` ↔ `ready.paused` | visão de chrome (`view`/`chromeView`) |
| `seekTo`/barra/pill | `SEEK` com `payload.position` → `seeking.requesting`, novo `epochId` | `send-seek-demand` → `sendSeekDemand` (aplica o alvo, `POST /hls/seek` + `hls.startLoad` quando `seekNeedsDemand`) |
| `tickSeekGuard` em `wait` | `SEGMENT_PENDING` → `seeking.waiting` | `refresh-loading`; demanda periódica continua no guard |
| `tickSeekGuard` em `landed`; `video` `seeked` dentro do alvo | `SEGMENT_READY` → `ready.playing` | `refresh-loading` (`visible:false`) |
| `video` `waiting`/`stalled`; `canplay`/`playing`/`FRAG_LOADED` | `BUFFER_EMPTY` ↔ `BUFFER_READY` (`stalled`) | `refresh-loading` |
| `Hls.ERROR` fatal / `video.error` | `FAILED` com `{transient}`: em `loading`, transitório → `loading.buffering` (retry) e terminal → `error`; em `ready`/`seeking`/`stalled`, transitório → `stalled` (retry) e terminal → `error` | `start-load` no transitório (o engine agenda `scheduleRetry` em `loading.*`/`stalled`); `refresh-loading` |
| `video` `ended` | `ENDED` → `ended` | cancela canais e limpa observers; sem stop de sessão |
| `player.destroy()` | `DISPOSE` → `idle` (inclusive a partir de `seeking`, com `payload.position` da última posição) | `stop-session` → `stopSession()` (`DELETE` da sessão), uma única vez |

Estratégias: `view()`/`chromeView()` devolvem a visão do estado
(`status`, `spinner`, `controls`, `canPlay`, `canPause`, `canSeek`, `canRetry`,
`ended`, `failed`), `loadingView()` deriva `visible`/`spinner` do `spinner` e
`seekView()` deriva `canSeek`/`pending` (`seeking`/`waiting`). `intents()` e
`intent(name, payload)`/`dispatchIntent(name, payload)` expõem apenas as
intenções da strategy do estado atual; intenção ausente lança
`PlayerIntentError` com `code="INTENT_NOT_FOUND"` e `state`/`intent`. Nenhuma
strategy decide transição: só o reducer decide e só o runtime executa efeitos.

Cancelamento e epoch: o runtime mantém no máximo um pedido ativo por canal do
chart (`manifest`, `seek`, `playback`, `session`; `prefetch` é declarado mas sem
uso na v1), e um novo pedido no mesmo canal aborta o anterior. O sinal de
`send-seek-demand` é passado ao `fetch` do `POST /hls/seek`
(`api.post(..., {signal})`) e um novo `SEEK`/`dispose` aborta o fetch anterior e
chama `cancelSeek()`; `load-source`/`start-load` abortam com
`hls.stopLoad()`. Mesmo se o abort perder corrida, o `epochId` do reducer
rejeita a resposta antiga com `STALE_EPOCH` sem mudar estado, view ou observer.
`destroy()` chama `dispose()` (cancela todos os canais, limpa observers/timers
do runtime; `activeChannels()`/`seekView().pending` zeram). A partir de
`seeking`, o adapter guarda a última `position` e chama
`runtime.dispose({type:'DISPOSE', payload:{position}})` para o exit do chart
derivar a chave do canal `seek`; o chart/reducer fazem a transição até `idle` e
emitem exatamente um `stop-session`/`stopSession()` (sem fallback sintético). Se
`adapter.dispose()` já foi chamado antes de `player.destroy()`, o destroy repete
apenas o dispose idempotente e não duplica o stop. O `pendingSeek` da barra/pill
continua fazendo um único commit no `pointerup`: 40 `pointermove` não disparam
`SEEK`/POST.

Rollback do player: desligar `stateEngine` (`false`, omitir ou reiniciar com o
default) volta ao caminho legado sem migração e sem tocar em dados/servidor; a
flag é independente de `LIVEPLAY_STATE_ENGINE` e `CONTRACT`/`VERSION` não mudam.

Testes (flag off continua a referência) e E2E:

```bash
node --test test/state-engine-adapter.test.mjs test/state-engine-journey.test.mjs
node --test test/state-engine-player-parity.test.mjs
node --test test/*.mjs
cd test/browser && npm install puppeteer-core@23 && node state_engine_e2e.js
```

### Paridade jogador legado × flag on (SE6.2)

`test/state-engine-player-parity.test.mjs` roda 18 cenários críticos das suítes
existentes nos dois modos (`stateEngine:false`/default e `stateEngine:true`),
com o mesmo DOM (`dom-stub`), `<video>`, `fetch` e relógio fake, e compara o
snapshot observável: chamadas HTTP (método/caminho/query/body/keepalive),
escritas e posição final de `currentTime`, anel (visível/spinning/`is-unknown`/
label), overlay, pill (texto/visível), hint, `aria-valuenow`/`aria-valuetext`,
thumb/played/tempo, foco, listeners, drawer/capítulos, modal de legendas e
`DELETE` único de stop no destroy. Cenários: boot/teclado/`onReport`/destroy;
seek bufferizado + demanda de fronteira (POST único, reenvio a cada 2 s, pouso);
gap não bufferizado com retry do guard (PL3/SR5); seek para trás com um único
retry (S5); anel oculto tocando em seek/hold (S1/S2); overlay em quadro
congelado (S6); skip-intro esperando/pousando/cancelando/imediato/foco; arraste
do slider visual com commit único (DR1) e cancelamento no pointerdown (DR3);
anel em arquivo local/percentual/grace de `seeking`/`waiting`; drawer de
capítulos e modal de configurações.

A paridade achou um vazamento de classe no caminho flag on: o efeito
`refresh-loading` de `MANIFEST_READY` escondia o anel depois de o boot tê-lo
marcado como `is-unknown` (o legado nunca o mostrou), e `setLoading(false)` não
limpava `is-unknown`; `chrome.js` agora remove a classe ao esconder o anel.
Sem mudança visual/layout (o anel já estava oculto). A limpeza de `is-unknown`
ao esconder o anel vale também para a flag desligada: o DOM observável do anel
oculto deixa de carregar uma classe obsoleta, sem efeito visual.

Dívidas pré-6.2 seguem pinadas explicitamente no arquivo (legado × flag on):
`seekTo` de `loading`/`ended`/`error` é aplicado no legado e rejeitado no chart
flag on (sem escrita de `currentTime`, sem POST, estado/epoch intactos);
`retry()` de `stalled` recarrega a fonte igual nos dois, mas o chart flag on
fica em `stalled` até o próximo `BUFFER_READY`; `cancelSeek()` avulso (segunda
pressão na pill/pointerdown) cancela o guard nos dois sem salto esquecido, mas
o adapter flag on fica em `seeking.requesting` com `seekView().pending=true`
até o próximo `SEEK`/`ENDED`/`DISPOSE` (o `SEEK` seguinte é aceito com epoch
novo).

Evidência medida (SE6.1 + review round 1): focado = `30 passed` (14 casos de
adapter/integração com `dom-stub`/fetch fake/`hls` fake/loader Node 18/bundle
sem `Object.hasOwn`/gaps documentados + 15 cenários J1–J11 + cobertura do
catálogo, cada cenário repetido 5× com antes/durante/depois e positivo/negativo
e auditoria pós-dispose de tokens/observer/timers/workers); suíte node
completa = `280 passed`; gate completo =
`GATE: PASS 1255 tests (pytest 411, node 280, state-engine 564)`;
`dist/player-ui.js` reconstruído duas vezes com sha256 idêntico
`16d6a49719f56545daef048beedf45ed5fff511fdddb6fbbb8a35208dc02b5e0`;
`grep -c 'Object\.hasOwn' packages/player-ui/dist/player-ui.js` = `0`; mount
flag-off em subprocesso com `Object.hasOwn = undefined` passa; `contract: ok
charts=2 schemas=2 vectors=12`, `coverage: states=21 transitions=95
forbidden=133 covered=228 missing=0`, `journeys: scenarios=33
transitions_required=35 transitions_covered=35 missing=0`, `vectors: ok
count=228`; `verify-isolation` = `PASS extracted test-all` (`STATE-ENGINE: PASS
564 tests (pytest 264, node 300)`). Nenhuma mudança visual pretendida: sem
alteração de template/CSS ou regra do anel; os testes novos usam DOM simulado e
o caminho visual legado permanece.

Evidência medida (SE6.2): paridade focada =
`node --test test/state-engine-player-parity.test.mjs` = `18 passed` (18
cenários × 2 modos comparados por snapshot observável + dívidas pré-6.2
pinadas); focado com adapter/jornada = `48 passed`; suíte node completa com
flag off (default) = `298 passed`; `verify-isolation.sh` =
`STATE-ENGINE: PASS 564 tests (pytest 264, node 300)` +
`verify-isolation: PASS extracted test-all`; gate completo =
`GATE: PASS 1273 tests (pytest 411, node 298, state-engine 564)`;
`dist/player-ui.js` reconstruído duas vezes com sha256 idêntico
`f3848c0205d85d873235ac54080766d29a9057f97d59353a1b0f3f29faddbd95`
(CSS inalterado `406d51c7ef73496d03e3547244c93a2c4939a11d0086212ba4a131ef3814cfc0`;
`grep -c 'Object\.hasOwn' dist/player-ui.js` = `0`). Correção de paridade:
`chrome.setLoading(false)` limpa `is-unknown` do anel oculto (sem mudança de
layout/CSS).

Limites:
- J11 (prefetch) permanece capacidade genérica do módulo, coberta por charts
  mínimos de teste (`clientPrefetch`/`serverPrefetch`); `clientPlayer` v1 não
  tem evento/efeito `PREFETCH` próprio e a produção v1 **não** tem path de
  prefetch. O canal `prefetch` é apenas declarado no chart; `prefetch-segment`
  não tem mapeamento no transport do adapter; ops desconhecidos caem em
  `actions[effect.op]` se um chart futuro precisar.
- Dívida flag-on pré-6.2 (comportamento pinado em
  `test/state-engine-adapter.test.mjs` e `test/state-engine-player-parity.test.mjs`):
  `seekTo()` com flag on só emite `SEEK`; de `loading`/`ended`/`error` o chart
  rejeita e o alvo é descartado (sem fallback legado). `retry()` a partir de
  `stalled` emite `LOAD` (rejeitado) e cai em `startHls` direto, deixando o
  estado `stalled` até o próximo `BUFFER_READY`.
- `cancelSeek()` standalone (segunda pressão na pill/pointerdown) com flag on
  cancela o guard local e mantém a UI igual ao legado (sem salto esquecido); o
  chart não tem evento `CANCEL`, então o estado do adapter fica em
  `seeking.requesting` com `seekView().pending=true` até o próximo
  `SEEK`/`ENDED`/`DISPOSE` (o próximo `SEEK` é aceito com epoch novo).
- Node mínimo segue `engines >=18`; o carregamento do chart evita import
  attributes e o bundle não referencia `Object.hasOwn` (ES2019).
- `?stateEngine=1` é só o mapa do host de dev/E2E; a biblioteca não lê
  `location`/`history`, então um host de produção precisa passar
  `stateEngine: true` explicitamente. A flag fica desligada por padrão até
  decisão explícita de rollout (SE6.5).
- A flag do player é independente da flag do servidor e o rollback é desligar
  `stateEngine` (caminho legado sem migração); `CONTRACT`/`VERSION` não mudam.

## E2E servidor real (ffmpeg/arquivo real)

Comandos:

```bash
python3 -m pytest test/test_state_engine_adapter.py -q
python3 -m pytest test/test_state_engine_server_parity.py -q
python3 -m pytest test/test_state_engine_server_e2e.py -q
bash packages/state-engine/scripts/test-all.sh
# gate completo (esbuild no PATH ou ESBUILD_BIN apontando para o binário):
LIVEPLAY_GATE_NO_SCOPE=1 bash scripts/gate.sh
```

`test/test_state_engine_server_e2e.py` sobe o `app/main.py` real como
subprocesso com `LIVEPLAY_STATE_ENGINE=1`, `FFMPEG_BIN`/`FFPROBE_BIN`
apontando para wrappers que registram todo spawn e mídia gerada por ffmpeg
(arquivo local H.264/AAC 640x360: 120 s no servidor e 96 s na classe
in-process, transcodificação forçada em `medium` para o throttle parar o
processo de verdade). Sem ffmpeg/ffprobe externos a classe é pulada; os
limiares são ajustáveis por
`SE_STATE_E2E_{FIXTURE_SECONDS,PRESET,AHEAD,WAIT,POLL}`.

Cenários medidos por HTTP, arquivos, processos (`/proc`) e log dos wrappers,
com antes/durante/depois e asserção positiva+negativa:

- **play inicial**: `master.m3u8` e `index.m3u8` 200, `seg00000.m4s` 200
  `video/mp4` fMP4 real; um único ffmpeg filho com `-start_number 0` e sem
  `-ss`; reload de master/playlist/segmento não cria segundo worker; o stop
  (`DELETE /api/local/hls?ref=`) mata o ffmpeg em segundos, mantém o output e é
  idempotente;
- **seek para frente dentro do produzido**: alvo já pronto responde 200 com o
  mesmo pid, zero spawn novo, sem `run-1.m3u8`/`#EXT-X-GAP`;
- **seek para frente além da fronteira**: novo ffmpeg nasce com
  `-ss <target*4>.0` e `-start_number <target>`, playlist `run-1.m3u8` +
  `init-1.mp4`; o playlist servido mostra `#EXT-X-GAP` até o alvo, o alvo vira
  real com `init-1.mp4` e responde 200; o processo antigo morre;
- **seek para trás em gap**: o alvo (segmento ausente, inicialmente
  `#EXT-X-GAP`) dispara `run-2.m3u8`/`init-2.mp4` em `-ss <target*4>.0`,
  passa a responder 200 e vira real no playlist com `init-2.mp4`; os
  segmentos/runs antigos continuam 200 e o playlist preserva os outros gaps;
  pedir de novo o mesmo alvo não gera novo spawn nem `run-3.m3u8`;
- **throttle real**: com `HLS_THROTTLE_AHEAD=1` o filho ffmpeg entra em estado
  `T` (SIGSTOP), o log registra `pausing`, a saída em disco congela numa janela
  de 0,4 s; pedir o próximo segmento não produzido registra `resuming`, volta a
  `S/R`, mantém o mesmo pid e responde 200;
- **desconexão/cancelamento**: fechar uma conexão TCP crua no meio de uma
  espera compartilhada **não** é sinal de cancelamento (comportamento
  pré-existente do handler HTTP, igual com a flag desligada): o handler só
  percebe o close ao escrever a resposta, então a espera compartilhada continua
  viva para os outros waiters e o ffmpeg permanece vivo. O cancelamento do
  contrato é o stop explícito: `DELETE /api/local/hls?ref=` (ou
  `DELETE /api/torrents/{hash}/{index}/hls` → `stop_session`) acorda o waiter
  com 503 (`Retry-After: 2`) em menos de 3 s, mata o ffmpeg, mantém o output e
  não fabrica o segmento alvo.

`StateEngineRealHttpLifecycleTest` roda engine + `main.Handler` +
`main.Server` reais no mesmo processo para observar o adapter: durante a espera
compartilhada `stats()` mostra `active_keys=1`, `active_work=1` e um seguidor
em `_shared_ops` na chave `ready:<session>:<segment>`; o throttle aparece como
`producing.throttled` no chart; depois do stop `stats()` zera,
`resource_counts()` zera (menos o histórico limitado `emitted`), `_shared_ops`
fica vazio, nenhum `SEGMENT_READY` tardio da chave cancelada é emitido, e
`close()` zera inclusive `emitted`.

Evidência medida (SE5.3/SE5.4):

- `python3 -m pytest test/test_state_engine_server_e2e.py -q` → `7 passed`
  (3 execuções na SE5.3 em 16,63/16,50/16,47 s; reexecução na SE5.4 em
  16,44 s);
- `python3 -m pytest test/test_state_engine_adapter.py test/test_state_engine_server_parity.py test/test_state_engine_server_e2e.py -q`
  → `46 passed, 4 subtests passed`;
- gate completo → `GATE: PASS 1223 tests (pytest 411, node 250, state-engine 562)`.

## E2E real Chromium + servidor + ffmpeg (SE6.3)

Harness: `test/browser/state_engine_e2e.js` (Puppeteer core, mesmo Chromium do
host). Sobe `app/main.py` real com `LIVEPLAY_STATE_ENGINE=1`, wrappers reais de
`ffmpeg`/`ffprobe` que registram spawns, fixture local gerado por ffmpeg
(900 s), biblioteca por `LIBRARY_ROOT` e o bundle de `packages/player-ui/dist`
servido por uma página-host que traduz `?stateEngine=1` para
`mount(..., {stateEngine:true})` (a lib continua sem ler `location`). O mesmo
cenário roda com `stateEngine=0` (comparação sem regressão); o servidor fica
com a flag ligada nos dois modos. Limpeza em `finally`: página/browser, servidor
estático, `DELETE` da sessão, filhos ffmpeg e diretório temporário.

```bash
cd test/browser
npm install puppeteer-core@23      # uma vez; node_modules é ignorado
node state_engine_e2e.js
# knobs de debug: SE_E2E_ONLY=gap-backward,drag SE_E2E_MODES=on
# SE_E2E_FIXTURE_SECONDS=900 SE_E2E_FORWARD_SECONDS=600 SE_E2E_GAP_SECONDS=262
# SE_E2E_SERVER_FLAG=1 (default; servidor fica com a flag ligada nos dois modos do player;
# =0 só para checagem legada do servidor)
```

Cada cenário mede antes/durante/depois com asserção positiva e negativa
(posição/`currentTime`, requests de segmento 200, POST de
`/api/local/hls/seek`, spawns/argv do ffmpeg, pid vivo/filho órfão, anel e
estado do adapter). Números medidos em duas execuções completas dos dois modos
(`SE_E2E: PASS (269 checks, 0 failed)` nas duas; ~1 min 57–58 s cada):

- **play inicial**: um spawn sem `-ss` e `-start_number 0`; `seg00000.m4s` 200;
  `loading.manifest` (epoch 1, canal `manifest` ativo) → `ready.playing`, anel
  oculto, 0 POST/DELETE, sem `run-1`; flag off sem adapter.
- **seek para frente dentro do produzido**: alvo `13.0 s` (`seg 3`), pouso
  `13.00–13.02 s`, mesmo pid, 0 spawn novo, `run-1` ausente, segmento 200; reset
  de estado `seeking.requesting` → `ready.playing`, sem canal `seek` ativo.
- **seek para trás em gap (caso 4:22)**: antes o playhead está em `~600 s`
  (`forward` criou `run-1`), alvo `262.0 s = seg 65` está ausente/`#EXT-X-GAP`;
  **pré-condição explícita antes do clique**: o playlist composto precisa ter
  segmento real curto (`< 4 s`) seguido de GAP absorvido (`> 4 s`, igual a
  `8 - duração_curta`) e a soma dos `#EXTINF` até o índice 65 igual a
  `260.000 s` (medido: `shortReal` nos índices 5/10/11 com `1.083–3.500 s`,
  `absorbedGap` `4.500–6.917 s`, `prefixToTarget=260.000`), provando que o
  green exercita `_gap_duration` e não passa sem o drift; durante:
  `seeking.requesting` → `seeking.waiting`, spinner girando, POST `262.0`,
  restart `run-2` com `-ss 260.0`/`-start_number 65`/`init-2.mp4`, filho do
  `run-1` morto; `seg00065.m4s` requisitado 200; depois: pouso
  `262.01–262.03 s`, imagem avança, NÃO volta para ~600 s, `run-0` (`seg 0`,
  `init.mp4`) e `run-1` (`seg 150`, `init-1.mp4`) preservados, sem `run-3`,
  3 spawns, anel oculto, sem canal `seek` ativo.
- **seek além da fronteira**: antes sem alvo/`run-1`; POST `600.0`; restart
  `run-1` (`-ss 600.0`, `-start_number 150`, `init-1.mp4`), filho antigo morto;
  playlist ganha 138–144 entradas `#EXT-X-GAP` antes do alvo, alvo real `200`
  com `init-1.mp4`; nenhum request a segmento de gap; pouso `600.25 s`, avança,
  anel oculto, estado `ready.playing`.
- **arraste de 40 passos no slider** (2% → 12,5%, alvo `112.5 s = seg 28`):
  durante: thumb/`aria-valuenow` seguem o ponteiro (7,25% em 20 passos), 0 POST
  `/hls/seek`, 0 evento `seeking`, 0 spawn/`run-1`; no release: exatamente 1
  POST (primeiro em 1,5 s) e 1 restart `run-1` com `-ss 112.0`/`-start_number
  28`; o guard reenvia o mesmo alvo após 2 s (1 reenvio, `restarts=1`, sem
  segundo commit); pouso `112.50–112.52 s`, imagem avança, spinner observado,
  alvo 200.
- **pausa/retomada com throttle real**: filho em `T` (SIGSTOP) com prefixo
  produzido (`4` segmentos); pausa do vídeo → `ready.paused`, frame congela
  (delta <0,15 s), 0 POST/DELETE, ffmpeg segue `T`; retoma → `ready.playing` e
  avança; demanda ao primeiro segmento não produzido (`4`, `18.0 s`) → mesmo
  pid sai de `T` (SIGCONT, `resumes=1`, 1 spawn, sem `run-1`/restart), produz
  até 29–38 segmentos, alvo 200, pouso `18.01–18.02 s`, spinner observado.
- **seek storm**: 12 cliques/commits rápidos (12 POSTs + 1 reenvio de guard);
  durante `seeking.requesting`/`seeking.waiting`, sem erro de página; alvo
  final `450.0 s = seg 112` vence (`landed 450.01–450.03 s`, avança, não fica
  em alvos intermediários); 3–4 spawns no total, exatamente 1 filho vivo (o
  último), último spawn `-ss 448.0`/`-start_number 112`, sem spawn novo depois
  de assentar, anel oculto e estado `ready.playing`.
- **destroy com seek pendente**: antes `seeking.requesting` com canal `seek`
  ativo e `seekView().pending=true`; destroy remove a árvore, adapter
  `disposed=true`/`idle`/sem canais, exatamente 1 `DELETE /api/local/hls`,
  nenhum spawn/segmento/POST novo, filho ffmpeg morto (`children=0`), output
  preservado (6–12 segmentos + `index.m3u8`), sem erro de página.

**Bug real encontrado e corrigido no servidor**: quando um remuxer throttled é
morto, o último segmento real pode ficar curto (medido: `#EXTINF:1.333333,`
em `seg00011.m4s`). O playlist composto usava `4.000000` fixo em todos os GAPs
seguintes, deslocando o timeline em `4 - 1.333333 = 2.667 s`: o seek de 4:22
caía no `seg 66` do hls.js em vez do `seg 65` pedido pelo servidor (request do
segmento alvo falhava de forma intermitente). `_gap_duration(sn, elapsed)` em
`app/stream.py` absorve o drift no próximo GAP (gap 12 vira `6.666667`; GAPs
normais continuam `4.000000` e o alvo `seg 65` volta a começar em `260 s`);
`_compose_timeline` usa a mesma regra. Teste de regressão em
`test/test_hls_seek_restart.py` (`GapTimelineDriftTest`: segmento curto →
gap absorve, soma até o índice 65 = `260.0`, `TARGETDURATION:7`; gaps normais
exatos 4 s). `CONTRACT.md` (playlist composta e reuse/idle) foi atualizado
para o mesmo contrato: `_gap_duration(sn, elapsed)`, `#EXTINF:<absorbed>,`,
`TARGETDURATION = max(4, ceil(max EXTINF))`; sem bump de `CONTRACT`.
O filtro de gap do cenário forward-beyond agora cobre todos os índices
`#EXT-X-GAP` da playlist composta (não só um segmento), e o harness aceita
`SE_E2E_SERVER_FLAG` (default 1) para documentar/medir o servidor legado.

Evidência medida (SE6.3):

- `node state_engine_e2e.js` → `SE_E2E: PASS (269 checks, 0 failed)` em duas
  execuções completas consecutivas (1:58 e 1:57), nos modos `stateEngine=1` e
  `0`; após o review round 1 (pré-condição de drift + filtro de gap completo):
  `SE_E2E: PASS (271 checks, 0 failed)` (1:57, ambos os modos) e
  `SE_E2E_MODES=on` `SE_E2E: PASS (147 checks, 0 failed)` (1:05), com
  `gap-backward` on/off 2× cada (`26`/`24` checks, `prefixToTarget=260.000`);
- `python3 -m pytest test/test_hls_seek_restart.py test/test_state_engine_server_e2e.py test/test_state_engine_server_parity.py test/test_state_engine_adapter.py -q`
  → `68 passed, 4 subtests passed`;
- `bash packages/state-engine/scripts/verify-isolation.sh` →
  `STATE-ENGINE: PASS 564 tests (pytest 264, node 300)` +
  `verify-isolation: PASS extracted test-all` (módulo não alterado);
- gate completo →
  `GATE: PASS 1275 tests (pytest 413, node 298, state-engine 564)`.
- Sem mudança de UI/template/CSS (nenhum print pretendido; `dist/` inalterado).

Evidência de fechamento de docs/contrato (SE6.4, mudança somente em
docs/contrato/TODO, sem tocar em código/dist):

- `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh`
  → `GATE: PASS 1275 tests (pytest 413, node 298, state-engine 564)`;
- `node packages/state-engine/scripts/check-coverage.mjs` →
  `coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0` +
  `journeys: scenarios=33 transitions_required=35 transitions_covered=35 missing=0`;
- `node packages/state-engine/scripts/check-contract.mjs` →
  `contract: ok charts=2 schemas=2 vectors=12`;
  `node packages/state-engine/scripts/generate-vectors.mjs --check` →
  `vectors: ok count=228`;
- `bash packages/state-engine/scripts/verify-isolation.sh` →
  `STATE-ENGINE: PASS 564 tests (pytest 264, node 300)` +
  `verify-isolation: PASS extracted test-all`;
- `CONTRACT` permanece `1`; `packages/player-ui/dist` sem drift; flags
  `LIVEPLAY_STATE_ENGINE` e `stateEngine` seguem default off.
