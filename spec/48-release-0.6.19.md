# 48 — release estável 0.6.19 do liveplay (seek além do trecho produzido)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Contrato
- Publicar a correção de seek além do trecho produzido (merge `fix/seek-demand` na `main`) como release estável `0.6.19`.
- Preparar somente o commit de release no branch `release/0.6.19`: `VERSION` e `packages/player-ui/package.json` em `0.6.19` via `node scripts/bump.mjs 0.6.19`.
- Registrar no `TODO.md` a seção `REL — release estável 0.6.19` com `REL1` concluído (bump + gate + commit) e `REL2`/`REL3` pendentes (pipeline e verificação do host).
- Rodar o gate completo: `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh` deve imprimir `GATE: PASS`.
- Commitar com caminhos explícitos (`git add spec/48-release-0.6.19.md TODO.md VERSION packages/player-ui/package.json`), sem push, sem tag, sem merge, sem deploy.

## Owner paths
- `VERSION`
- `packages/player-ui/package.json`
- `TODO.md`
- `spec/48-release-0.6.19.md`

## Ban-list
- Não alterar código, `CONTRACT`, docs, testes, `dist/` além do que o bump já faz, nem `VERSION`/package para outro valor.
- Não tocar worktrees antigas `liveplay-item4`, `liveplay-item5`.
- Não fazer push, tag, merge, deploy, nem acionar pipeline.
- Não usar `git add -A`.

## Critério de aceite
- `VERSION` e `packages/player-ui/package.json` dizem `0.6.19`; `CONTRACT` permanece `1`.
- Gate local registra `GATE: PASS`.
- `git status` limpo no branch `release/0.6.19` e um único commit novo acima da `main`, com apenas os 4 owner paths.
- Relatório cita hash do commit, contagem do gate e `git show --stat`.

## Resultado (medido)

- Pipeline `liveplay-release`, run `1170` (`succeeded`, commit `8c86d83a8ebbe2ecbc690bcdfa8a3cea7336d6d0`, inputs `PIPELINE_RELEASE_CHANNEL=stable`, `PIPELINE_RELEASE_VERSION=0.6.19`, `PIPELINE_RELEASE_REF=main`): estágios `checkout`, `gates`, `build`, `publish`, `smoke`, `promote`, `deploy`, `prune`, `tag` todos `succeeded`.
- `publish`: `ghcr.io/ravileal/liveplay@sha256:649b483660bcbf01737abba6afc63e6f75ff660920fed299f357ee3ae6940fa5` (tag `v0.6.19`, channel `stable`).
- `promote`: `latest` promovido para `sha256:649b483660bcbf01737abba6afc63e6f75ff660920fed299f357ee3ae6940fa5` (resultado `promoted`).
- `deploy`: `deploy: unchanged` (container `anime2-player` já no digest `649b483660bc`).
- `prune`: `result=pruned`, `removed=1` (imagem `v0.6.18`); a run `1169` anterior falhou só no `prune` por falha transitória do comando de referência (`prune-images: reference command failed; prune refused`) e a `1170` fechou todos os estágios verdes.
- `tag`: `v0.6.19` e `latest` publicados em `8c86d83a8ebbe2ecbc690bcdfa8a3cea7336d6d0`; `git -C /home/ravi/projects/liveplay ls-remote origin` confirma `refs/tags/v0.6.19` e `refs/tags/latest` no mesmo commit.
- Host: `docker inspect anime2-player` = `running healthy`, imagem `ghcr.io/ravileal/liveplay:v0.6.19`, id `sha256:649b483660bcbf01737abba6afc63e6f75ff660920fed299f357ee3ae6940fa5`; `GET http://player.localhost/api/health` = `200` `{"ok": true, "version": "v0.6.19", "contract": 1}` (headers `X-Player-Version: v0.6.19`, `X-Player-Contract: 1`).
- Worktrees/branches de release ainda presentes no host (`liveplay-release-0619`/`release/0.6.19`, `liveplay-rel-0619-docs`/`docs/rel-0619`); `liveplay-item4`/`liveplay-item5` preservadas.
