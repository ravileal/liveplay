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

## Resultado (medido)

- Commit de release `00a6a49d193d581d441b29eb5c44a3e642149505`; gate local `GATE: PASS 613 tests (pytest 363, node 250)`.
- Pipeline `liveplay-release`, run `1210` `succeeded`, inputs `PIPELINE_RELEASE_CHANNEL=stable`, `PIPELINE_RELEASE_VERSION=0.6.23`, `PIPELINE_RELEASE_COMMIT=00a6a49d193d581d441b29eb5c44a3e642149505`, `PIPELINE_RELEASE_REF=main`; digest `ghcr.io/ravileal/liveplay@sha256:d753b35e420875b5dd56baa0cb4333b55f84c5898ecc534ccd498e97117ba008` em `v0.6.23` e `latest`.
- Host: `anime2-player` `running`/`healthy` em `ghcr.io/ravileal/liveplay:v0.6.23`; `/api/health` = 200 `{"ok": true, "version": "v0.6.23", "contract": 1}`; `git ls-remote origin` com `main`, `v0.6.23` e `latest` em `00a6a49`.
