# 51 — seek para longe do prefixo produzido reinicia o ffmpeg no alvo

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Problema medido

O servidor só produz HLS sequencialmente a partir do segmento 0. Um seek para
perto do final (ou para qualquer ponto muito à frente do prefixo já produzido)
obriga o ffmpeg a transcodificar/copiar todo o trecho intermediário antes de
alcançar o alvo:

- HEVC 10-bit 1080p em `transcode` é CPU-bound: produzir ~1400 s de episódio
  leva minutos; o viewer fecha antes de o alvo aparecer.
- Torrent incompleto em `transcode` usa `-re` (1x realtime): um seek para
  1400 s exige ~1400 s de produção antes de chegar ao alvo.
- `hls_seek_demand` (spec 47) só retoma o throttle (`SIGCONT`); não reposiciona
  o ffmpeg. A fronteira cresce segmento a segmento a partir de 0.

Experimentos medidos em Chromium + hls.js (`hls.min.cjs` do repo) e ffmpeg
n9.1:

- `-ss T` antes de `-i` com `-c:v copy` ou `libx264` + `-force_key_frames`
  faz o ffmpeg ler só ~8% do arquivo via HTTP Range e começa o conteúdo em T
  (SSIM 0.9925 contra o segmento T da execução sequencial); os timestamps do
  primeiro fragmento voltam a 0, o que o hls.js alinha pela posição na
  playlist.
- Em `transcode` sem `-output_ts_offset`, o `init.mp4` gerado em `-ss T` é
  byte-idêntico ao da execução desde 0. Em `copy`, o init difere (edit list),
  então cada run precisa do seu próprio init e a playlist precisa trocar
  `#EXT-X-MAP` na fronteira entre runs.
- hls.js aceita reload de playlist EVENT com gaps acrescentados no meio/fim
  (`#EXT-X-GAP` + URI canônico `seg%05d.m4s`), aceita trocar um gap por
  segmento real no mesmo SN (sem `media sequence mismatch`), aceita múltiplos
  `#EXT-X-MAP` e aceita até trocar real→gap. Seek para dentro de gap é
  `fragGap` **non-fatal**: o hls.js continua vivo e pula o buraco para o
  próximo trecho real; seek posterior para o SN já preenchido toca normal.
  **Ressalva medida (item 2 da prova real)**: quando o reload não avança o
  `endSN` (gap preenchido atrás de um final já anunciado), o hls.js funde a
  playlist nova na antiga com `gap = old.gap || new.gap`; o SN preenchido fica
  com `gap === true` apesar de a tag `#EXT-X-GAP` ter sumido, e a seleção de
  fragmento pula o trecho agora real. O player precisa detectar esse flag
  obsoleto e recarregar a fonte (ver `staleGapAt`/reload na seção do player).
- Playlist terminando em gaps (prefixo real + gaps até T-1, sem SN T ainda)
  reporta duração `T*4`; quando o SN T real é publicado depois, o hls.js o
  baixa e o vídeo avança sozinho (inclusive quando o seek foi exatamente em
  `T*4`).

## Contrato

### Backend — `app/stream.py`

Constante nova:
```python
HLS_RESTART_AHEAD = int(os.environ.get("HLS_RESTART_AHEAD", "4"))
```
(segmentos; ~16 s). `HLS_SEGMENT_SECONDS = 4.0` continua a única conversão
segundos → índice.

`_HlsProc` ganha estado de runs:
- `run_start: int` — SN onde o ffmpeg atual começou (0 no run inicial);
- `runs: list[dict]` — cada run `{start, playlist, init, generation}`, em
  ordem de criação (run 0: `index.m3u8` + `init.mp4`; run N>0:
  `run-<N>.m3u8` + `init-<N>.mp4`);
- `frontier: int` — maior SN que a playlist servida pode alcançar (máximo
  monotônico entre segmentos reais e `target - 1` de cada restart);
- `init_name: str` — init do run atual.
Construtores diretos de `_HlsProc` nos testes existentes continuam válidos
(defaults equivalentes ao run 0).

`_spawn_locked(..., start_segment: int = 0, run_index: int = 0)`:
- para `start_segment > 0`, insere `-ss <start_segment * HLS_SEGMENT_SECONDS>`
  antes de `-i` (junto de `-re` quando for transcode incompleto);
- passa `-start_number <start_segment>`;
- run 0 mantém `index.m3u8`/`init.mp4`; run N>0 usa `run-<N>.m3u8`/
  `init-<N>.mp4` e continua escrevendo `seg%05d.m4s` no mesmo `out_dir`;
- run 0 continua com argv/comportamento atuais (fora os flags acima).

`hls_seek_demand(hash, index, seconds)` (contrato de validação/retorno da
spec 47 preservado) decide com `_lock` segurado:
1. `target = int(seconds // HLS_SEGMENT_SECONDS)`; sem sessão viva → `False`.
2. Atualiza `last_access`; se o segmento `target` já está pronto em disco
   (arquivo `segNNNNN.m4s` não vazio), **não** reinicia: só atualiza
   `requested_segment = target` e chama `_update_throttle_locked`.
3. Se o run atual cobre o alvo (`run_start <= target <= run_next +
   HLS_RESTART_AHEAD`, com `run_next = run_start + produzidos_no_run_atual`),
   **não** reinicia: só throttle (`requested_segment = target`). Isso cobre
   seeks pequenos para frente e o reenvio da demanda a cada 2 s enquanto o
   run novo ainda não produziu o primeiro segmento.
4. Caso contrário — alvo muito à frente (`target > run_next +
   HLS_RESTART_AHEAD`) ou buraco para trás (`target < run_start` e sem
   segmento pronto) — reinicia o ffmpeg no alvo (`_restart_at_locked`):
   - encerra o processo atual via `_kill_locked` (respeita SIGCONT antes de
     SIGTERM se estava em throttle), zera `throttled`;
   - preserva todos os segmentos/playlists já produzidos e todos os runs;
   - `frontier = max(frontier, target - 1, maior SN real em disco)`;
   - gera run novo (`run_index = len(runs)`, `start_segment = target`,
     `complete = self._is_complete(...)`), troca `proc`, `playlist`,
     `run_start`, `init_name`, `started`, `started_bytes`, `next_try`,
     `requested_segment = target`; registra o run em `runs`;
   - log `hls seek restart: ... -> segment <target> (<seconds>s)`;
   - a resposta HTTP continua `200 {"ok": true}` (sem mudar contrato).
   Repetir a mesma demanda enquanto o run novo produz é idempotente (passo 3).

Playlist servida (`served_playlist`):
- Sem restart (`runs` vazio ou só o run 0 em `run_start == 0`, e nenhum
  `run-*.m3u8` em disco): comportamento atual via `_filter_playlist(index.m3u8)`
  inalterado (inclusive round-trip byte a byte dos testes existentes).
- Com restart (entry com >1 run/`run_start > 0` ou descoberta de
  `run-*.m3u8` em disco quando o entry expirou): compõe a playlist:
  - header `#EXTM3U`, `#EXT-X-VERSION:7`, `#EXT-X-TARGETDURATION` (>= 4),
    `#EXT-X-MEDIA-SEQUENCE:0`, `#EXT-X-PLAYLIST-TYPE:EVENT`;
  - descobre runs em ordem (`index.m3u8` = run 0; `run-<N>.m3u8` ordenados
    pelo número); lê `MEDIA-SEQUENCE` (start), `#EXT-X-MAP` (init) e pares
    `#EXTINF`/URI; run posterior sobrescreve o mesmo SN (seek para trás que
    reescreve região já real);
  - para cada SN de `0..frontier`:
    - real (arquivo do segmento e init prontos): emite
      `#EXT-X-MAP:URI="<init>"` quando o init muda (ou antes do primeiro
      real) e o par `#EXTINF`/URI do run que produziu;
    - ausente: emite `#EXTINF:4.000000,`, `#EXT-X-GAP`, URI canônico
      `seg%05d.m4s` (mesmo URI que o real usará depois, para o gap→real ser
      aceito pelo hls.js);
  - `#EXT-X-ENDLIST` só quando não há gaps e o último run fechou com ENDLIST;
  - gaps nunca são anunciados além de `frontier`.

Throttle (`_update_throttle_locked`):
- `produced` passa a ser a contagem de segmentos do run atual (playlist do run
  atual; fallback para `_ready_segment_count` quando não há metadados de run,
  preservando os testes atuais);
- `ahead = (run_start + produced) - (requested_segment + 1)`.

Reuso/idle (`ensure_hls`, `_reusable_playlist`):
- runs múltiplos descobertos do disco são reutilizáveis quando há pelo menos
  um segmento real e: playlist aberta com arquivo incompleto (como hoje), ou
  último run com ENDLIST e duração total da timeline composta (gaps = 4 s)
  cobrindo `expected - HLS_TRUNCATED_SLACK`; nesse caso não descarta nem
  respawna ffmpeg.
- `_stuck_locked`/`_reap_loop`/`_kill_locked` continuam valendo para o run
  atual; `hls_path`/`hls_ready_file` aceitam `run-<N>.m3u8` e `init-<N>.mp4`
  como qualquer basename do `out_dir`.

### Player — `packages/player-ui/src/engine.js` e `seekguard.js`

- `isBuffered(seconds)`: verdadeiro se `seconds` cai em algum range de
  `video.buffered` (folga 0,5 s no início / 0,25 s no fim).
- `seekNeedsDemand(seconds)` passa a ser verdadeiro quando não há fronteira,
  quando `target > frontier + SEEK_DEMAND_SLACK_S`, **ou** quando o alvo não
  está em `isBuffered(target)`. Isso cobre seek para dentro de gap (seekable
  inclui gaps, buffered não) sem mandar POST para seek já bufferizado.
- `tickSeekGuard`: tanto no veredito `wait` quanto no `retry` (e também nos
  ticks `idle` do guard ainda armado, enquanto o backoff não expira), se o
  alvo ainda precisa de demanda e passou `SEEK_DEMAND_MS` (2 s), reenvia o
  POST de demanda (best effort). `seekNeedsDemand(goal)` continua verdadeiro
  para alvo em gap atrás da fronteira porque `!isBuffered(goal)`.
- `seekguard.tick` recebe `opts.buffered` (engine passa `isBuffered(goal)`):
  quando `opts.buffered === false`, o veredito nunca é `landed` — nem para
  `|pos - goal| <= tolerance` (o instante em que o hls.js posiciona
  `currentTime` no alvo ainda em gap, antes de pular o buraco) nem para
  `pos > goal + tolerance` (o pulo do hls.js para um trecho real à frente).
  Alvo coberto pela fronteira com `buffered === false` responde `retry`
  (reaplica `currentTime = goal` respeitando o backoff) e renova o relógio de
  stall nesse retry de gap: a fronteira não cresce mais para um gap atrás
  dela, então o alvo não pode expirar em `stallMs` enquanto o servidor ainda
  produz o segmento. Quando o SN do alvo vira real e o buffer cobre o alvo
  (`buffered === true`) com o playhead dentro de `near`, `landed` limpa o
  guard e para de pedir demanda. Sem `opts.buffered` (undefined, chamadas
  antigas dos testes puros), o comportamento anterior é preservado; a engine
  só passa `false` quando há ranges de buffer conhecidos que não cobrem o
  alvo (sem ranges o elemento não tem informação para chamar de gap).
- `fragGap` continua non-fatal no hls.js; nenhum caminho novo de erro fatal é
  criado. O ciclo natural é: POST de demanda → servidor reinicia ffmpeg no
  alvo → enquanto o gap não vira real o hls.js pula para o próximo real; o
  guard reaplica o alvo a cada retry e o player pousa no alvo quando o
  segmento aparece.
- `staleGapAt(detailsList, seconds)` (em `seekguard.js`, puro): devolve `true`
  quando o fragmento que cobre `seconds` tem `gap === true` mas a `tagList`
  atual não contém a tag `GAP` (flag obsoleta da fusão `old.gap || new.gap`).
  Em `tickSeekGuard`, com alvo não bufferizado (`buffered === false`) e
  `staleGapAt` verdadeiro, o engine recarrega a fonte via
  `hls.loadSource(api.url(streamPath()))` (no máximo uma vez por
  `SEEK_RELOAD_MS = 2000`, zerado em `seekTo`/`cancelSeek`) para o hls.js
  reconstruir `details`/fragment tracker sem o flag obsoleto; reaplica
  `currentTime = goal` na hora e de novo em `MANIFEST_PARSED` quando o guard
  ainda tem alvo. O guard continua armado e a demanda de 2 s continua. O
  reload é best-effort (exceção é ignorada) e não cria caminho de erro
  fatal.
- Sem mudança de UI, texto, CSS ou teclas; `dist/player-ui.js` reconstruído
  com `ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild`.

## Estados e transições (antes/durante/depois, asserção dupla)

| # | Transição | Antes (deve existir / NÃO deve) | Durante | Depois |
|---|---|---|---|---|
| R1 | seek muito à frente reinicia ffmpeg | run 0, produzidos 0..5, proc vivo, `frontier<20`; nenhum run extra | `hls_seek_demand(..., 80.0)` (target 20, ahead 4) | proc antigo terminado (SIGCONT antes se throttled), run novo em `start_segment=20`/`run_start=20`, `frontier=19`, `requested_segment=20`, segmentos 0..5 preservados, runs=2 |
| R2 | reenvio da mesma demanda é idempotente | run novo em start 20, `run_next=20`, proc vivo | 3× `hls_seek_demand(..., 80.0)` + ticks | zero kill/spawn extra, um único proc novo, `requested_segment=20` |
| R3 | seek para segmento já produzido não reinicia | seg 0..5 prontos, proc vivo | `hls_seek_demand(..., 8.0)` (target 2) | mesmo proc, zero spawn/kill, `requested_segment=2`, throttle reavaliado |
| R4 | seek para gap atrás reinicia no alvo | run 0 real 0..5, run 1 start 20 produzindo 20..21, `frontier=19` | `hls_seek_demand(..., 40.0)` (target 10, sem seg 10) | run 3 start 10, `frontier` continua >= 19, segmentos 0..5/20..21 preservados, `requested_segment=10` |
| R5 | seek pequeno para frente não reinicia | run 0 produzidos 0..5, `run_next=6`, `HLS_RESTART_AHEAD=4` | `hls_seek_demand(..., 40.0)` (target 10) | mesmo proc, zero spawn, `requested_segment=10` |
| R6 | argv do run de restart | `HLS_VIDEO_MODE=force` ou copy, start 20, run_index 1 | `_spawn_locked(..., start_segment=20, run_index=1)` com Popen stubado | `-ss 80.0` antes de `-i`, `-start_number 20`, `run-1.m3u8`, `init-1.mp4`, segmentos `seg%05d.m4s`; run 0 não tem `-ss` e mantém `index.m3u8`/`init.mp4` |
| P1 | playlist composta com gaps e troca de mapa | run 0 real 0..2 init.mp4; run 1 real 20..21 init-1.mp4; frontier 21 | `served_playlist` | MEDIA-SEQUENCE:0; reais 0..2; gaps 3..19 com `#EXT-X-GAP` e URI `seg00003..00019.m4s`; `#EXT-X-MAP:URI="init-1.mp4"` antes de 20; sem ENDLIST; contagem de EXTINF = 22 |
| P2 | gaps no fim antes do alvo existir | run 0 real 0..2; run 1 start 20 sem seg ainda; frontier 19 | `served_playlist` | reais 0..2 + gaps 3..19 (sem SN 20); soma das durações = 80 s; quando `init-1.mp4`+`seg00020.m4s` ficam prontos, SN 20 aparece como real com mapa novo |
| P3 | gap vira real no mesmo SN | P2 com SN 10 gap | cria `seg00010.m4s` de um run que cobre 10 | SN 10 passa a real no mesmo URI, sem mudar SNs vizinhos |
| P4 | descoberta/reuso após entry expirado | sem `_hls[key]`, em disco index.m3u8 + run-1.m3u8 com ENDLIST cobrindo `expected` | `served_playlist` e `ensure_hls` | playlist composta servida; `ensure_hls` reusa sem spawnar/discartar (sem novo ffmpeg) |
| T1 | throttle com restart | run start 20 com 2 produzidos, `requested_segment=20`, AHEAD=3 | tick | ahead = (20+2)-(20+1)=1, não pausa; com 6 produzidos pausa (SIGSTOP); `SIGCONT` ao pedir seg 26 |
| T2 | fallback antigo do throttle | entry sem runs (testes atuais), segs 0..5 em disco | `hls_path(seg0)` | pausa como antes (6-1 >= 3), sem regressão |
| PL1 | player seek em gap manda demanda | fronteira 120 s, `buffered=[]` | `seekTo(60)` | 1 POST de demanda com `{"seconds": 60}`; alvo aplicado |
| PL2 | player seek bufferizado não manda | fronteira 120 s, `buffered=[0,120]` | `seekTo(60)` | zero POST de demanda (P2 atual mantido com buffer) |
| PL3 | player pulou buraco para frente | guard armado em 40, `buffered` só cobre 80..104, `currentTime=82` | tick do guard com `opts.buffered=false` | não landa; veredito `retry`, `currentTime` reaplicado em 40 e nova demanda após 2 s |
| PL4 | player no alvo bufferizado landa | guard em 40, `buffered` cobre 40..44, `currentTime=40.2` | tick | `landed`, guard limpo, zero rewind |
| PL5 | player fragGap/retry não perde o alvo | `wait`/`retry` com alvo 300 e fronteira congelada | ticks de 2 s | demanda reenviada no máximo 1× por janela; ao cobrir o alvo, retry landa e para de pedir |
| PL6 | gap preenchido atrás do fim com flag obsoleta | fragmento do alvo `gap=true` sem tag `GAP` na `tagList`, alvo não bufferizado | tick do guard com `staleGapAt` verdadeiro | `hls.loadSource` chamado 1× (throttle 2 s), `currentTime = goal` reaplicado; `gap=true` com tag `GAP` ou `gap=false` não recarrega |

## Owner paths

- `app/stream.py`
- `app/main.py` (somente se necessário para rotas/erros; não mudar contrato HTTP)
- `packages/player-ui/src/engine.js`
- `packages/player-ui/src/seekguard.js`
- `packages/player-ui/dist/player-ui.js` (artefato reconstruído)
- `test/test_hls_seek_restart.py` (novo: R1–R6, P1–P4, T1–T2)
- `test/test_hls_seek_demand.py` (ajustes/regressão se necessário)
- `test/test_hls_throttle.py` (regressão T2)
- `test/seek-demand.test.mjs` (PL1–PL5 + P1–P4 existentes ajustados)
- `test/seekguard.test.mjs` (estados puros novos/regressão)
- `CONTRACT.md`
- `spec/51-seek-restart.md`
- `TODO.md`

## Critério de aceite

1. Testes RED antes do fix: `test/test_hls_seek_restart.py` (R1–R6, P1–P4,
   T1–T2) e novos casos de `test/seek-demand.test.mjs`/`seekguard.test.mjs`
   falhando pelo motivo esperado (restart/argv/playlist/guard ausentes), depois
   GREEN.
2. Regressão focada: `python3 -m pytest test/test_hls_seek_restart.py
   test/test_hls_seek_demand.py test/test_hls_throttle.py test/test_hls_wait.py
   test/test_hls_playlist_cover.py test/test_hls_subs.py -q` verde;
   `node --test test/seek-demand.test.mjs test/seekguard.test.mjs
   test/spinner-playing.test.mjs test/skip-intro.test.mjs` verde.
3. Gate do repo verde:
   `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh`
   imprime `GATE: PASS`.
4. `CONTRACT.md` documenta: constante `HLS_RESTART_AHEAD`, restart em
   `hls_seek_demand`, `-ss`/`-start_number`/runs `run-N.m3u8`/`init-N.mp4`,
   playlist composta com `#EXT-X-GAP`/múltiplos `#EXT-X-MAP`, regra do
   player (demanda para alvo não bufferizado, guard com `opts.buffered`,
   reenvio em wait/retry) e que `fragGap` é non-fatal.
5. Prova real (gestor): servidor local + ffmpeg real + Chromium com arquivo
   longo (~420 s) em transcode (forçado ou HEVC 10-bit) — começa em 0, espera
   o primeiro segmento, faz seek para ~90% do final; medir que o ffmpeg é
   reiniciado com `-ss` (log/argv), que a playlist tem gaps + mapa do run novo,
   que o player pousa no alvo e o vídeo avança em poucos segundos (sem
   produzir o trecho intermediário); depois seek para trás dentro de um gap
   (ex.: ~50%) e provar que o segmento é preenchido e o player toca ali. Repetir
   o seek ao final em copy (H.264) ou transcode para confirmar que o init
   separado/mapa múltiplo funciona.
6. Nenhum segredo em argv/URL/log/artefato; deploy só pela pipeline do hub
   depois de gate + review; worktree temporária removida ao final.

## Ban-list

- Não alterar defaults `HLS_THROTTLE_AHEAD`/`HLS_THROTTLE_RESUME` nem
  `HLS_SEGMENT_SECONDS`; não remover throttle; não quebrar os contratos das
  rotas `/hls/seek` (200/400/401/403/404) nem o comportamento single-run.
- Não tocar em `~/projects/AniDeck`, media-stack, prod/host, nem nas worktrees
  `liveplay-item4`/`liveplay-item5`; não mexer em `player-ui` fora de
  `engine.js`/`seekguard.js`/`dist` e testes citados.
- Sem commit em `main` direto; commits na branch `fix/seek-restart`, paths
  explícitos (`git add <paths>`, nunca `-A`).
- Deploy/publicação somente pela pipeline `liveplay-release` do hub, nunca
  `docker build/run/compose up` manual.
