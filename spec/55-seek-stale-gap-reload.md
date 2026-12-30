# 55 — reload de source HLS em gap stale (seek travando)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Problema
Ao fazer seek para trás (ou para alvo atrás do frontier), o player pode travar/carregar sem sair do lugar. Causa concreta no código: `c01e311` desativou o reload de source em `maybeReloadStaleGap` (retornava sem chamar `hls.loadSource`), anulando o SR6. O hls.js mantém `gap = old.gap || new.gap` após refresh de playlist EVENT; um segmento já preenchido atrás do frontier segue marcado como gap e o seek não aterrissa.

## Contrato
- Em `packages/player-ui/src/engine.js`, quando `staleGapAt(details, goal)` for verdadeiro para um alvo não bufferizado, recarregar a source (`hls.loadSource(api.url(streamPath()))`) e reaplicar `video.currentTime = goal`.
- Manter proteção anti-loop: no máximo um reload por `(goal)` e respeitar janela `SEEK_RELOAD_MS` (já existente).
- Não mudar contrato de API/rotas/HLS do servidor.

## Owner paths
- `packages/player-ui/src/engine.js`
- `packages/player-ui/dist/player-ui.js` (rebuild)
- `VERSION`
- `packages/player-ui/package.json`
- `TODO.md`
- `spec/55-seek-stale-gap-reload.md`

## Ban-list
- Não alterar backend Python/rotas.
- Não mudar defaults de throttle/HLS.
- Não fazer deploy fora da pipeline do hub.

## Critério de aceite
- Testes de seek existentes passam (`test/seekguard.test.mjs`, `test/seek-demand.test.mjs`).
- Gate completo `GATE: PASS`.
- Host atualizado via pipeline `liveplay-release` (stable) e `/api/health` na versão nova.
