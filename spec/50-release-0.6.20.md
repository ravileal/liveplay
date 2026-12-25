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
