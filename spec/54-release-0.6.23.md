# 54 — release estável 0.6.23 do liveplay (arraste fluido do slider de seek)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Contrato
- Publicar a frente da spec 53 (`fix/seek-slider`, merge na `main`) como release estável `0.6.23` pela pipeline `liveplay-release` do hub.
- Bump de `VERSION` e `packages/player-ui/package.json` para `0.6.23` via `node scripts/bump.mjs 0.6.23`; `CONTRACT` permanece `1`.
- Registrar no `TODO.md` a seção `REL4 — release estável 0.6.23` e o resultado medido neste arquivo.
- Gate completo: `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh` deve imprimir `GATE: PASS`.

## Owner paths
- `VERSION`
- `packages/player-ui/package.json`
- `TODO.md`
- `spec/54-release-0.6.23.md`

## Ban-list
- Não alterar código, `CONTRACT`, docs, testes, `dist/` além do bump.
- Não tocar worktrees antigas `liveplay-item4`, `liveplay-item5`.
- Não fazer deploy fora da pipeline do hub.

## Critério de aceite
- `VERSION` e `packages/player-ui/package.json` dizem `0.6.23`; `CONTRACT` permanece `1`.
- Gate local registra `GATE: PASS`.
- Pipeline `liveplay-release` (channel `stable`, version `0.6.23`) verde; `anime2-player` healthy e `/api/health` na versão nova.
