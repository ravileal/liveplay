# Integração no liveplay

Flag `LIVEPLAY_STATE_ENGINE` (default off: `0`/unset/`off`/`false`/`no`/vazio). Com a
flag desligada o servidor usa o caminho legado sem importar o módulo; ligar a
flag (`1`/`true`/`yes`/`on`) conecta o `StateEngineAdapter`
(`app/state_engine_adapter.py`) ao `StreamEngine` (`app/stream.py`), mantendo as
mesmas rotas, assinaturas, `/api/health`, `VERSION` e `CONTRACT`.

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
| `hls_seek_demand` | `REQUEST` → `checking` → `serving` | `_hls_seek_demand_impl` |
| `hls_ready_file` | `REQUEST` → `checking` → `serving` | `_hls_ready_file_impl` |
| `_coalesce` | `REQUEST` → `checking` → `serving` | `_coalesce_impl` |
| `_restart_at_locked` | `REQUEST` → `checking` → `producing` → `serving` | `_restart_at_locked_impl` |
| throttle | `REQUEST` → `producing.running` ↔ `producing.throttled` → `cancelled` | decisão em `_update_throttle_locked_impl`; adapter só observa e publica `THROTTLE_PAUSE`/`THROTTLE_RESUME` |
| `stop_session` | `CANCEL` nas chaves ativas da sessão → `cancelled` | `_stop_session_impl` (kill/limpeza continuam no `StreamEngine`) |

Pontos de delegação em `app/stream.py` (só com a flag ligada): `ensure_hls`,
`hls_seek_demand`, `hls_ready_file`, `_coalesce`, `_restart_at_locked` e
`stop_session`; o throttle é observado por `_sync_state_engine_throttle` depois
de `hls_path`/`hls_seek_demand` e no tick do reaper (fora de
`StreamEngine._lock`). Os workers chamam as implementações reais do
`StreamEngine` sob bypass de delegação: o adapter não reimplementa argv de
ffmpeg, composição de playlist, histerese de throttle ou restart. Esperas
concorrentes na mesma chave (`_coalesce` e `hls_ready_file` com `wait=True`)
compartilham a operação líder (líder no `ServerBridge`, seguidores no mesmo
resultado/erro/cancelamento), em vez de rodar N loops sequenciais; cada
follower mantém o próprio deadline e, se o líder termina ou dá timeout antes,
re-proba e assume o loop com o budget que sobrou (como no `_coalesce_impl`
legado). Cancelar a sessão cancela a chave e acorda todos os seguidores:
`hls_ready_file` levanta `FileNotFoundError` (rota 503/404) e `_coalesce`
retorna `False`, como no caminho legado. `hls_ready_file(wait=False)` usa
chave própria (`ready-now:`) e responde na hora, sem ficar atrás de uma espera
ativa no mesmo arquivo; o bridge mantém o estado dessas chaves no mapa interno
`_states` até o `close()`, enquanto os mapas do adapter são limpos a cada
operação. Operações de escrita por segmento (`ensure`, `seek`, `restart`)
continuam serializadas por chave.

Chaves usadas nas operações: `ensure:<session>`, `seek:<session>`,
`ready:<session>:<nome>` (espera) ou `ready-now:<session>:<nome>`
(`wait=False`), `wait:<key>`, `restart:<session>` e `throttle:<session>`
(existe enquanto houver ffmpeg vivo na sessão e é limpa no stop).

### Mapeamento estado ↔ remux/HLS

| Estado do chart `serverDelivery` | O que significa no remux/HLS |
| --- | --- |
| `idle` | sem operação em voo para a chave; nenhum worker ou ffmpeg iniciado por ela |
| `checking` | operação recebida; o worker de check chama a implementação legada real (`_ensure_hls_impl`, `_hls_seek_demand_impl`, `_hls_ready_file_impl`, `_coalesce_impl` ou `_restart_at_locked_impl`) e devolve `CHECK_READY` (resultado pronto) ou `CHECK_MISSING` (precisa produzir) |
| `producing.running` | remuxer/segmento em produção; na chave de throttle, ffmpeg vivo e não pausado |
| `producing.throttled` | remuxer pausado por `SIGSTOP` (processo em estado `T`); saída em disco congelada; a decisão continua em `_update_throttle_locked_impl` |
| `serving` | operação pronta; o worker `serve-segment` devolve `SEGMENT_READY` com o resultado da implementação legada ao chamador |
| `cancelled` | `stop_session`/`CANCEL` cancelou a chave; `hls_ready_file` levanta `FileNotFoundError` (rota 503/404), `_coalesce` retorna `False`, o worker é sinalizado e nenhum `SEGMENT_READY` tardio é emitido |
| `failed` | worker falhou (`FAIL` → `SEGMENT_FAILED`); o erro original é relançado ao chamador |

Paridade exigida entre flag `0` e flag `1` (ver
`test/test_state_engine_server_parity.py`): mesmo resultado/HTTP
(`200`/`503`), mesmos caminhos de segmento/playlist, `requested_segment`, run
atual, sinais/processos vivos, sem efeitos duplicados, e no modo engine
`stats()`/mapas do adapter zerados após a operação, cancelamento ou `close()`.

### Ativação e rollback

- Ativar: `LIVEPLAY_STATE_ENGINE=1` (ou `true`/`yes`/`on`) no ambiente do
  processo/container do `app` **antes** de criar o `StreamEngine` (lida no
  boot); a flag não é recarregada em quente.
- Desligar: `LIVEPLAY_STATE_ENGINE=0` (ou remover a variável) e reiniciar;
  volta ao caminho legado sem migração e sem tocar em `HLS_DIR`, dados, rotas,
  payloads, `/api/health`, `VERSION` ou `CONTRACT`. É o rollback.
- `CONTRACT` não sobe: a integração é aditiva/interna, sem mudança de
  superfície HTTP (regra de versionamento em `CONTRACT.md`).

### Limites

- **Sem fila de prioridade e sem worker pool ainda** (spec 56 deixa para
  depois): o adapter usa só o single-flight por `key`/canal do `ServerBridge` e
  a serialização por segmento no adapter; não há política de prioridade entre
  segmentos nem pool de workers configurável.
- A integração coberta é só a do servidor; o player/UI fica para a Onda 6
  (flag `stateEngine` própria, default off).
- **Fechamento de conexão TCP crua não é cancelamento**: comportamento
  pré-existente do handler HTTP, igual com a flag desligada. O handler não
  observa o close até tentar escrever a resposta, então fechar o socket no meio
  de uma espera não emite `CANCEL`; a espera compartilhada segue viva para os
  outros waiters. O cancelamento do contrato é o stop explícito
  (`DELETE /api/local/hls?ref=…` ou `DELETE /api/torrents/{hash}/{index}/hls`
  → `stop_session`), que cancela as chaves da sessão, mata o ffmpeg e acorda o
  waiter com 503 em segundos. Se cancelamento por desconexão TCP virar
  requisito, é mudança separada em `app/main.py`.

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
