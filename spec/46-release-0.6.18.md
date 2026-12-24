# Spec 46 — release estável 0.6.18 do liveplay

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Contrato
- Publicar a correção de legenda ao vivo (merge `b3ad2eb` na `main`) como release estável `0.6.18`.
- Preparar somente o commit de release no branch `release/0.6.18`: `VERSION` e `packages/player-ui/package.json` em `0.6.18` via `node scripts/bump.mjs 0.6.18`.
- Registrar no `TODO.md` a seção `REL — release 0.6.18`, com `REL1` concluído (bump + gate + commit) e `REL2`/`REL3` pendentes (pipeline e verificação do host).
- Rodar o gate completo: `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh` deve imprimir `GATE: PASS`.
- Commitar com caminhos explícitos (`git add spec/46-release-0.6.18.md TODO.md VERSION packages/player-ui/package.json`), sem push, sem tag, sem merge, sem deploy.

## Owner paths
- `VERSION`
- `packages/player-ui/package.json`
- `TODO.md`
- `spec/46-release-0.6.18.md`

## Ban-list
- Não alterar código, `CONTRACT`, docs, testes, `dist/` nem `VERSION`/package para outro valor.
- Não tocar worktrees antigas `liveplay-item4`, `liveplay-item5`.
- Não fazer push, tag, merge, deploy, nem acionar pipeline.
- Não usar `git add -A`.

## Critério de aceite
- `VERSION` e `packages/player-ui/package.json` dizem `0.6.18`; `CONTRACT` permanece `1`.
- Gate local registra `GATE: PASS` com pytest 333 e node 201 (ou contagem medida no run).
- `git status` limpo no branch `release/0.6.18` e um único commit novo acima de `b3ad2eb`, com apenas os 4 owner paths.
- Relatório cita hash do commit, contagem do gate e `git show --stat`.
