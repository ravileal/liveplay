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
