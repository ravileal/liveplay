# HLS, remux e bug de seek para trás (gap de segmentos)

## Visão geral

O liveplay entrega vídeo via HLS (playlist `.m3u8` + segmentos `.m4s`/init). O cliente reproduz o HLS e, ao buscar (seek), depende de que os segmentos do alvo existam.

## Remux / HLS

- "Remux" = reempacotar áudio/vídeo do arquivo fonte para HLS **sem reencodar** (copia streams), gerando segmentos sob demanda.
- Não é transcodificação.
- Saída típica: playlist `.m3u8`, `init` e segmentos `.m4s` em disco.

## Fluxo de seek

1. O cliente pede seek para um alvo.
2. O servidor precisa garantir que os segmentos do alvo existam.
3. Quando o alvo cai em faixa sem segmentos prontos em disco (gap), o remux precisa reiniciar/gerar aquela faixa.

## Sintoma reproduzido

- Contexto: Dez/2026, Bloom Into You S01E01 / episode 38 série 4 no stack local.
- Em disco havia `seg00000-seg00028` e `seg00279-seg00355`, mas faltava `seg00029-seg00278`; a playlist anunciava `0-355`.
- Avanço para ~18:37 (`seg00279`): ok.
- Seek para trás para ~4:22 (`seg00065`): voltava para ~1116s e o cliente continuava pedindo `seg00279+` (não pedia segmentos do alvo).
- `seg00065` retornava `503`.

## Causa raiz (dupla)

- **Servidor (`app/stream.py`)**: no seek para gap, o restart de remux não produzia a faixa de forma confiável quando a sessão em memória estava ausente e o fallback contava segmentos "prontos" de forma não-contígua/misturando runs. Correção: reconstruir sessão a partir dos runs em disco quando ausente, contar apenas segmentos contíguos a partir de `run_start`, e reiniciar remux no gap.
- **Cliente (`packages/player-ui/src/engine.js`)**: no retry do seek-guard não chamava `hls.startLoad(target)`, então o hls.js não recarregava no alvo. Correção: chamar `hls.startLoad(target)` no retry.

## Como reproduzir / validar

- Skill `anideck-hls-seek-repro` (OpenCode skill) / teste local de gap em `test/test_hls_seek_restart.py` e `e2e` com `/tmp/opencode/e2e_gap.py` (histórico).
- Evidência esperada: após seek para trás, buffer/requests vão para o segmento do alvo (ex.: `seg00065`), não permanecem em `seg00279+`.

## Integração com AniDeck

- O AniDeck web usa o pacote vendado `vendor/liveplay-player-<versão>.tgz` (não consome o player do servidor automaticamente).
- Depois de corrigir o liveplay, foi necessário bump do vendor no AniDeck e release do AniDeck.
- Implicação: correção no cliente do player só chega ao AniDeck após atualizar o vendor e publicar release do AniDeck.

## Motor de estados (flags `LIVEPLAY_STATE_ENGINE` e `stateEngine`)

O fluxo HLS/remux/seek descrito aqui continua o mesmo com o motor de estados ligado, no servidor ou no player:

- **Servidor (`LIVEPLAY_STATE_ENGINE`, default off)**: o `StateEngineAdapter`
  (`app/state_engine_adapter.py`) envolve `ensure_hls`, `hls_seek_demand`, `hls_ready_file`, `_coalesce` e
  `stop_session` no chart `serverDelivery` (single-flight/epoch/cancelamento) e delega os workers às implementações
  reais de `app/stream.py` — argv do ffmpeg, playlist composta, restart runs e histerese de throttle continuam no
  `StreamEngine`. Restart de seek roda dentro do worker de `hls_seek_demand` via `_restart_at_locked_impl` (dono
  único), não como entrada separada do adapter. A flag fica desligada para vazio/unset, `0`, `false`, `no` ou
  `off`; qualquer outro valor não vazio liga (inclui `1`/`true`/`yes`/`on`). Rollback: valor desligado (ou remover
  a variável) + restart, sem migração nem alteração de rotas/dados; o bugfix `_gap_duration` é incondicional nos
  dois caminhos, então o rollback não é byte-a-byte em relação ao código anterior a esse fix.
- **Player (`options.stateEngine` do `mount()`, default off)**: o adapter
  (`packages/player-ui/src/state-engine-adapter.js`) usa o chart `clientPlayer` e delega os efeitos às funções
  existentes do player (`loadSource`/`startLoad`/`sendSeekDemand`/`refreshLoading`/`stopSession`); o seek para
  gap/fronteira continua usando o mesmo `POST /hls/seek`, o `seekguard` e o `hls.startLoad` legados. `true`, `1`,
  `'1'`, `'true'`, `'on'` ou `'yes'` ligam; ausente/`false`/outro valor mantêm o caminho legado. `?stateEngine=1`
  é apenas o mapa do host de dev/E2E (a lib não lê `location`). Rollback: desligar/omitir a opção.
- As duas flags são independentes e permanecem desligadas por padrão até decisão explícita de rollout; nenhuma
  sobe `CONTRACT`/`VERSION`.
- Mapeamento estado/evento/efeito, cancelamento/epoch, dívidas pré-6.2, limites, evidências de paridade/E2E e
  rollback: `docs/state-engine/integration-liveplay.md`; arquitetura/protocolo/testes:
  `docs/state-engine/{architecture,protocol,testing}.md`; contrato: `CONTRACT.md` (seções “State engine” e
  “Motor de estados no player”).
- Validação: `python3 -m pytest test/test_state_engine_server_e2e.py test/test_state_engine_server_parity.py -q`
  (servidor real com `LIVEPLAY_STATE_ENGINE=1` e ffmpeg real), `node --test test/state-engine-adapter.test.mjs
  test/state-engine-journey.test.mjs test/state-engine-player-parity.test.mjs` e o E2E Chromium real
  `cd test/browser && node state_engine_e2e.js`; detalhes e comandos em `docs/state-engine/integration-liveplay.md`.

## Regra de validação

Bugs de seek HLS devem ser validados com repro real no player/stack. Cliente e servidor são partes separadas; um sintoma de seek pode exigir correção nos dois.
