# 53 — arraste fluido do slider de seek (sem seek/demanda por pointermove)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Problema medido (Chromium real + servidor local, 0.6.22)

Arrastar o slider de ~2% a ~82% em 40 passos (2,05 s) no episódio copy H.264:

- 42 POSTs `POST /api/local/hls/seek` (um por `pointermove` + release), 13 reinícios de ffmpeg em ~2 s;
- o thumb ficou parado em `0.0122` durante todo o arraste (o `paintProgress` dos eventos `timeupdate`/`seeking`/`progress` reescrevia o thumb com `video.currentTime`, ignorando `state.dragRatio`), só saltando para `0.82` no fim;
- depois do release o vídeo ficou `seeking=true` com buffer só em `[0, 10.71]` por mais de 8 s, sem tocar.

Causa raiz: `onSeekPointerMove` chama `seekToRatio` a cada movimento (cada chamada faz `video.currentTime = ...` e `sendSeekDemand` imediato, sem throttle), e `paintProgress` não conhece o arraste em andamento. O slider deve ser visual durante o arraste e um único `seekTo` no release.

## Contrato

- Durante o arraste (`state.dragging === true` com `state.dragRatio` finito):
  - `paintProgress` usa `duration * state.dragRatio` para `played`, `thumb`, `timeNow`, `aria-valuenow` e `aria-valuetext`; eventos `timeupdate`/`progress`/`seeking`/`seeked`/`durationchange` durante o arraste NÃO podem puxar o thumb de volta para `video.currentTime`.
  - O thumb/played/timeNow seguem o ponteiro imediatamente a cada `pointermove` (mesmo sem `timeupdate`).
  - Nenhum `seekTo`, nenhum `video.currentTime = ...` e nenhum POST `/hls/seek` acontece por `pointerdown`/`pointermove` do arraste.
  - `pointerdown` cancela um seek pendente anterior via `ctx.eng.cancelSeek()` (o guard antigo não pode reaplicar alvo durante o arraste).
  - Preview de tempo e `extras.peekAtRatio` continuam funcionando.
- No release (`pointerup`):
  - Limpa `state.dragging` e faz exatamente UM `ctx.eng.seekTo(duration * ratio)` com a posição do release (inclusive clique sem movimento: `pointerdown`+`pointerup` no mesmo ponto).
  - Se o alvo exigir demanda, sai exatamente um POST `/hls/seek` com `seconds` do release.
  - Guard, `seekNeedsDemand`, `SEEK_DEMAND_MS`, `staleGapAt`/reload e landing permanecem inalterados.
- Em `pointercancel`: limpa o arraste, NÃO faz seek, NÃO envia demanda; o playhead fica onde estava e o thumb volta ao `video.currentTime` no próximo `paintProgress`.
- Teclado (`ArrowLeft`/`ArrowRight`), pills, capítulos e clique em capítulo continuam usando `seekTo` como antes.
- Após o release, `paintProgress` volta a usar `video.currentTime` (comportamento atual do seek).

## Owner paths

- `packages/player-ui/src/chrome.js`
- `packages/player-ui/src/engine.js` (somente se necessário; não alterar sem provar necessidade)
- `packages/player-ui/dist/player-ui.js` e `dist/player-ui.css` (rebuild com `ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild node packages/player-ui/build.mjs`)
- `test/player-chrome.test.mjs`
- `test/seek-demand.test.mjs`
- `CONTRACT.md`
- `TODO.md`
- `spec/53-slider-drag.md`

## Ban-list

- Não alterar backend (`app/`), `seekguard.js`, defaults de HLS/throttle, rotas, contrato de servidor ou `VERSION`.
- Não tocar worktrees `liveplay-item4`/`liveplay-item5`.
- Não fazer commit na `main`, push, tag, deploy ou pipeline.
- Não usar `git add -A`; commits com paths explícitos.

## Critério de aceite

1. Testes RED antes do fix, medidos:
   - `test/player-chrome.test.mjs`: durante o arraste, `video.currentTime` NÃO muda e `thumb`/`played` seguem o ponteiro; `timeupdate` no meio do arraste não puxa o thumb; no release o alvo é o ponto solto (inclusive clique sem movimento).
   - `test/seek-demand.test.mjs`: arraste de 10+ `pointermove` para além da fronteira produz 0 POSTs durante o arraste e exatamente 1 POST no release, com o `seconds` do release; `pointercancel` produz 0 POSTs e não altera `currentTime`.
   - Os testes novos devem falhar na base `1d563b0` (ex.: thumb parado em 0.0122 / POSTs por move) e passar depois do fix.
2. GREEN focado: `node --test test/player-chrome.test.mjs test/seek-demand.test.mjs test/seekguard.test.mjs test/player-ui.test.mjs test/spinner-playing.test.mjs test/skip-intro.test.mjs` = 0 fail.
3. Gate completo: `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh` = `GATE: PASS`.
4. Prova real em Chromium + servidor local (ffmpeg real, arquivo copy H.264 e/ou HEVC):
   - arrastar o slider com `page.mouse` em 30+ passos: thumb acompanha o ponteiro durante o arraste (erro <= 0,02 de largura), 0 POST `/hls/seek` durante o arraste, 1 POST no release;
   - no máximo 1 restart de ffmpeg no release; playhead pousa no alvo do release (±2 s) e avança (>0,3 s em 4 s);
   - registrar números medidos no `TODO.md` (item SR7/DR) e em `spec/53-slider-drag.md`.
5. `CONTRACT.md` atualizado com a regra do arraste (visual durante o arraste, commit único no release, cancel sem seek).
6. `git status` limpo no branch `fix/seek-slider`, commits com paths explícitos, `TODO.md` com status e evidências.

## Medição (base `1d563b0` → fix)

- RED na base: `node --test test/player-chrome.test.mjs test/seek-demand.test.mjs` = 53 testes, 46 pass / 7 fail (seek no `pointerdown`, thumb puxado para `1.220%` por `timeupdate`, clique sem movimento buscando antes do release, cancel buscando, DR1 com POST no `pointerdown`, DR2 com 11 escritas de `currentTime` no arraste, DR3 sem cancelar o guard).
- GREEN focado: 165 pass / 0 fail nos seis arquivos da spec; gate completo `GATE: PASS 613 tests (pytest 363, node 250)`.
- Prova real em Chromium + servidor local com ffmpeg real e 40 passos de `page.mouse`:
  - H.264 copy (420 s, arraste 2%→82% em 1,96 s): erro máximo do thumb `0.0000` da largura, `0` POST `/hls/seek` durante o arraste, `1` POST no release (`seconds=344.4189`), `0` escritas de `currentTime` durante o arraste, `0` restarts, pouso em `344.440 s` (alvo `344.419 s`, erro `0.021 s`) e avanço de `4.006 s` em 4 s.
  - HEVC 1080p (1423 s, arraste 2%→82% em 2,38 s, alvo `1167.008 s` além do produzido): erro máximo do thumb `0.0000`, `0` POST durante o arraste, `1` POST no release (`seconds=1167.0076`) + `1` reenvio de `SEEK_DEMAND_MS` 2,7 s depois antes do pouso, `1` restart de ffmpeg, pouso em `1167.008 s` e avanço de `1.043 s` em 4 s.
