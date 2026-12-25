# 50 — release estável 0.6.20 do liveplay (anel oculto com o vídeo tocando)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Contrato
- Publicar a correção do anel de loading que girava com o vídeo tocando (spec 49, merge `fix/spinner-playing` na `main`) como release estável `0.6.20`.
- Preparar somente o commit de release no branch `release/0.6.20`: `VERSION` e `packages/player-ui/package.json` em `0.6.20` via `node scripts/bump.mjs 0.6.20`.
- Registrar no `TODO.md` a seção `REL2 — release estável 0.6.20` com `REL2.1` concluído (bump + gate + commit) e `REL2.2`/`REL2.3` pendentes (pipeline e verificação do host).
- Rodar o gate completo: `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh` deve imprimir `GATE: PASS`.
- Commitar com caminhos explícitos (`git add spec/50-release-0.6.20.md TODO.md VERSION packages/player-ui/package.json`), sem push, sem tag, sem merge, sem deploy.

## Owner paths
- `VERSION`
- `packages/player-ui/package.json`
- `TODO.md`
- `spec/50-release-0.6.20.md`

## Ban-list
- Não alterar código, `CONTRACT`, docs, testes, `dist/` além do que o bump já faz, nem `VERSION`/package para outro valor.
- Não tocar worktrees antigas `liveplay-item4`, `liveplay-item5`.
- Não fazer push, tag, merge, deploy, nem acionar pipeline.
- Não usar `git add -A`.

## Critério de aceite
- `VERSION` e `packages/player-ui/package.json` dizem `0.6.20`; `CONTRACT` permanece `1`.
- Gate local registra `GATE: PASS`.
- `git status` limpo no branch `release/0.6.20` e um único commit novo acima da `main`, com apenas os 4 owner paths.
- Relatório cita hash do commit, contagem do gate e `git show --stat`.

## Resultado (medido)

- Commit de release `11fb198cc865a795d6dbce23352447209546b8f4`; gate local `GATE: PASS 570 tests (pytest 345, node 225)`.
- Pipeline `liveplay-release`, run `1176` (`succeeded`, inputs `PIPELINE_RELEASE_CHANNEL=stable`, `PIPELINE_RELEASE_VERSION=0.6.20`, `PIPELINE_RELEASE_COMMIT=11fb198cc865a795d6dbce23352447209546b8f4`, `PIPELINE_RELEASE_REF=main`, disparada via `/nerv/run`): estágios `checkout`, `gates`, `build`, `publish`, `smoke`, `promote`, `deploy`, `prune`, `tag` todos `succeeded`.
- `publish`: `ghcr.io/ravileal/liveplay@sha256:59e1672d9fdf03d2fa60e2faa5d482917ce83de1cfc3c63a3e2ccba7e700be8d` (tag `v0.6.20`, channel `stable`); `promote` moveu `latest` para o mesmo digest; `smoke` `passed=true` versão `0.6.20`; `deploy` aplicou `ghcr.io/ravileal/liveplay:v0.6.20` no serviço `player`; `prune` removeu 1 imagem (`v0.6.19`); `tag` publicou `v0.6.20` e `latest` em `11fb198`.
- Host: container `anime2-player` `running`/`healthy`, imagem `ghcr.io/ravileal/liveplay:v0.6.20`, id `sha256:59e1672d9fdf03d2fa60e2faa5d482917ce83de1cfc3c63a3e2ccba7e700be8d`; `GET http://player.localhost/api/health` = 200 `{"ok": true, "version": "v0.6.20", "contract": 1}`.
- Worktrees/branches `liveplay-spinner-fix`/`fix/spinner-playing` e `liveplay-release-0620`/`release/0.6.20` removidos; `liveplay-item4`/`liveplay-item5` preservadas.
