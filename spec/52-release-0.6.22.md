# 52 — release estável 0.6.22 do liveplay (seek com restart no alvo)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Contrato
- Publicar a frente da spec 51 (`fix/seek-restart`, merge na `main`) como release estável `0.6.22` pela pipeline `liveplay-release` do hub.
- Bump de `VERSION` e `packages/player-ui/package.json` para `0.6.22` via `node scripts/bump.mjs 0.6.22`; `CONTRACT` permanece `1`.
- Registrar no `TODO.md` a seção `REL3 — release estável 0.6.22` com os passos de bump/gate, pipeline e verificação do host.
- Gate completo: `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh` deve imprimir `GATE: PASS`.

## Owner paths
- `VERSION`
- `packages/player-ui/package.json`
- `TODO.md`
- `spec/52-release-0.6.22.md`

## Ban-list
- Não alterar código, `CONTRACT`, docs, testes, `dist/` além do bump.
- Não tocar worktrees antigas `liveplay-item4`, `liveplay-item5`.
- Não fazer deploy fora da pipeline do hub.

## Critério de aceite
- `VERSION` e `packages/player-ui/package.json` dizem `0.6.22`; `CONTRACT` permanece `1`.
- Gate local registra `GATE: PASS`.
- Pipeline `liveplay-release` (channel `stable`, version `0.6.22`) com todos os estágios verdes; `anime2-player` healthy e `/api/health` na versão nova.

## Resultado (medido)

- Commit de release `f92c52afe9922f4e6061289807192a32fd4c8db2`; gate local `GATE: PASS 608 tests (pytest 363, node 245)`.
- Pipeline `liveplay-release`, run `1209` (`succeeded`, inputs `PIPELINE_RELEASE_CHANNEL=stable`, `PIPELINE_RELEASE_VERSION=0.6.22`, `PIPELINE_RELEASE_COMMIT=f92c52afe9922f4e6061289807192a32fd4c8db2`, `PIPELINE_RELEASE_REF=main`, via `/nerv/run`), digest `ghcr.io/ravileal/liveplay@sha256:7854e2aa809c6854607e4e52ce5b96cf901744d3a31109b0fe49a5fb1e4ebd48` em `v0.6.22` e `latest`.
- Host: container `anime2-player` `running`/`healthy` na imagem `ghcr.io/ravileal/liveplay:v0.6.22`; `GET http://player.localhost/api/health` = 200 `{"ok": true, "version": "v0.6.22", "contract": 1}`; `git ls-remote origin` com `main`, `v0.6.22` e `latest` em `f92c52a`.
