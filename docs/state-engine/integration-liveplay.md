# Integração no liveplay

Flag `LIVEPLAY_STATE_ENGINE` (default off: `0`/unset/`off`/`false`/vazio). Com a
flag desligada o servidor usa o caminho legado sem importar o módulo; ligar a
flag conecta o `StateEngineAdapter` (`app/state_engine_adapter.py`) ao
`StreamEngine` (`app/stream.py`), mantendo as mesmas rotas, assinaturas,
`/api/health`, `VERSION` e `CONTRACT`.

## Servidor

O adapter carrega o módulo isolado (`packages/state-engine/python`) e o
contrato (`packages/state-engine/contract`) e traduz as operações do
`StreamEngine` para o chart `serverDelivery` através do `ServerBridge` real:

| Operação | Evento/estado do chart | Worker (dono real da decisão) |
| --- | --- | --- |
| `ensure_hls` | `REQUEST` → `checking` → `serving` | `_ensure_hls_impl` |
| `hls_seek_demand` | `REQUEST` → `checking` → `serving` | `_hls_seek_demand_impl` |
| `hls_ready_file` | `REQUEST` → `checking` → `serving` | `_hls_ready_file_impl` |
| `_coalesce` | `REQUEST` → `checking` → `serving` | `_coalesce_impl` |
| `_restart_at_locked` | `REQUEST` → `checking` → `producing` → `serving` | `_restart_at_locked_impl` |
| throttle | `REQUEST` → `producing.running` ↔ `producing.throttled` → `cancelled` | decisão em `_update_throttle_locked_impl`; adapter só observa e publica `THROTTLE_PAUSE`/`THROTTLE_RESUME` |
| `stop_session` | `CANCEL` nas chaves ativas da sessão → `cancelled` | `_stop_session_impl` (kill/limpeza continuam no `StreamEngine`) |

Os workers chamam as implementações reais do `StreamEngine` sob bypass de
delegação: o adapter não reimplementa argv de ffmpeg, composição de playlist,
histerese de throttle ou restart. Esperas concorrentes na mesma chave
(`_coalesce` e `hls_ready_file` com `wait=True`) compartilham a operação líder
(líder no `ServerBridge`, seguidores no mesmo resultado/erro/cancelamento), em
vez de rodar N loops sequenciais; cada follower mantém o próprio deadline e,
se o líder termina ou dá timeout antes, re-proba e assume o loop com o budget
que sobrou (como no `_coalesce_impl` legado). Cancelar a sessão cancela a
chave e acorda todos os seguidores: `hls_ready_file` levanta
`FileNotFoundError` (rota 503/404) e `_coalesce` retorna `False`, como no
caminho legado. `hls_ready_file(wait=False)` usa chave própria (`ready-now:`)
e responde na hora, sem ficar atrás de uma espera ativa no mesmo arquivo; o
bridge mantém o estado dessas chaves no mapa interno `_states` até o
`close()`, enquanto os mapas do adapter são limpos a cada operação. Operações
de escrita por segmento (`ensure`, `seek`, `restart`) continuam serializadas
por chave.

Paridade exigida entre flag `0` e flag `1` (ver
`test/test_state_engine_server_parity.py`): mesmo resultado/HTTP
(`200`/`503`), mesmos caminhos de segmento/playlist, `requested_segment`, run
atual, sinais/processos vivos, sem efeitos duplicados, e no modo engine
`stats()`/mapas do adapter zerados após a operação, cancelamento ou `close()`.

## E2E servidor real (ffmpeg/arquivo real)

`test/test_state_engine_server_e2e.py` sobe o `app/main.py` real como
subprocesso com `LIVEPLAY_STATE_ENGINE=1`, `FFMPEG_BIN`/`FFPROBE_BIN`
apontando para wrappers que registram todo spawn e midia gerada por ffmpeg
(arquivo local H.264/AAC 640x360: 120 s no servidor e 96 s na classe
in-process, transcodificacao forcada em `medium` para o throttle parar o
processo de verdade). Sem ffmpeg/ffprobe
externos a classe e pulada; os limiares sao ajustaveis por
`SE_STATE_E2E_{FIXTURE_SECONDS,PRESET,AHEAD,WAIT,POLL}`.

Cenarios medidos por HTTP, arquivos, processos (`/proc`) e log dos wrappers,
com antes/durante/depois e assercao positiva+negativa:

- **play inicial**: `master.m3u8` e `index.m3u8` 200, `seg00000.m4s` 200
  `video/mp4` fMP4 real; um unico ffmpeg filho com `-start_number 0` e sem
  `-ss`; reload de master/playlist/segmento nao cria segundo worker; o stop
  (`DELETE /api/local/hls?ref=`) mata o ffmpeg em segundos, mantem o output e
  e idempotente;
- **seek para frente dentro do produzido**: alvo ja pronto responde 200 com
  o mesmo pid, zero spawn novo, sem `run-1.m3u8`/`#EXT-X-GAP`;
- **seek para frente alem da fronteira**: novo ffmpeg nasce com
  `-ss <target*4>.0` e `-start_number <target>`, playlist `run-1.m3u8` +
  `init-1.mp4`; o playlist servido mostra `#EXT-X-GAP` ate o alvo, o alvo
  vira real com `init-1.mp4` e responde 200; o processo antigo morre;
- **seek para tras em gap**: o alvo (segmento ausente, inicialmente
  `#EXT-X-GAP`) dispara `run-2.m3u8`/`init-2.mp4` em `-ss <target*4>.0`,
  passa a responder 200 e vira real no playlist com `init-2.mp4`; os
  segmentos/runs antigos continuam 200 e o playlist preserva os outros gaps;
  pedir de novo o mesmo alvo nao gera novo spawn nem `run-3.m3u8`;
- **throttle real**: com `HLS_THROTTLE_AHEAD=1` o filho ffmpeg entra em
  estado `T` (SIGSTOP), o log registra `pausing`, a saida em disco congela
  numa janela de 0,4 s; pedir o proximo segmento nao produzido registra
  `resuming`, volta a `S/R`, mantem o mesmo pid e responde 200;
- **desconexao/cancelamento**: o sinal de fechamento do cliente no contrato
  e o `DELETE /api/local/hls?ref=` (item 4). Uma espera HTTP pendente por
  segmento ausente fica bloqueada com o ffmpeg vivo; fechar uma conexao
  bruta no meio de uma espera compartilhada nao derruba o single-flight do
  outro waiter; o stop da sessao acorda o waiter com 503
  (`Retry-After: 2`) em menos de 3 s, mata o ffmpeg, mantem o output e nao
  fabrica o segmento alvo.

`StateEngineRealHttpLifecycleTest` roda engine + `main.Handler` +
`main.Server` reais no mesmo processo para observar o adapter: durante a
espera compartilhada `stats()` mostra `active_keys=1`, `active_work=1` e um
seguidor em `_shared_ops` na chave `ready:<sessao>:<segmento>`; o throttle
aparece como `producing.throttled` no chart; depois do stop `stats()` zera,
`resource_counts()` zera (menos o historico limitado `emitted`), `_shared_ops`
fica vazio, nenhum `SEGMENT_READY` tardio da chave cancelada e emitido, e
`close()` zera inclusive `emitted`.

Rollback: desligar a flag (`LIVEPLAY_STATE_ENGINE=0` ou remover a variável)
volta ao caminho legado sem mudar dados ou rotas.
