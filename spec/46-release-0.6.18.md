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

## Resultado
- `REL1`: `aecac958c0627d86c7a8759bad2d2dbd0e79eb8f` (`release: 0.6.18`), gate `GATE: PASS 534 tests (pytest 333, node 201)`.
- `REL2`: run `1167` da pipeline `liveplay-release` `succeeded` em todos os estágios (`checkout`, `gates`, `build`, `publish`, `smoke`, `promote`, `deploy`, `prune`, `tag`) com commit pinado `aecac95`, channel `stable`, version `0.6.18`, artefato `sha256:62341a9cce848db56a0424812d2ea854fe5e2ccfd3c375bdb85a2ca1dae03ad0`. Antes do run final, dois ajustes no executor do `media-stack` foram feitos e sincronizados: `77b3401` (health gate aceita prefixo `v` equivalente; run `1164` sync) e `14c8805` (prune só bloqueia por tag nua ou ref do próprio pacote; run `1166` sync).
- `REL3`: `anime2-player` em `ghcr.io/ravileal/liveplay:v0.6.18`, imagem `sha256:62341a9c...` (antes `v0.6.17` `sha256:a7b204e9...`), `running`/`healthy`; `/api/health` via ingress `player.localhost` retorna 200 `{"ok": true, "version": "v0.6.18", "contract": 1}`; `latest` no GHCR no digest novo; tags `v0.6.18` e `latest` no commit `aecac95`.
