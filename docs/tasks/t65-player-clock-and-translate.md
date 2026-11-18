# T65 — Player: duração/tempo corretos e tradução automática sem faixa PT nativa

Branch: `fix/player-clock-and-translate`. Repo: `liveplay` (player). Consumidor: `anime-tracker`.

Queixas, verbatim:

1. *"ao baixar um EP e já assistir, o player fica bugando mostrando apenas o tempo que estamos assistindo, sem mostrar o tempo total do anime e o tempo atual nesse range de tempo."*
2. *"ao baixar EP sem legenda nativa pt-br, parece que não estamos traduzindo automaticamente."*

## 1. Relógio do player durante o download

Sintoma: em reprodução de um download em andamento (playlist crescente), a barra mostra só o tempo decorrido; o total e a posição dentro do intervalo somem. Regra: a barra sempre mostra `atual / total` com o total conhecido (duração do arquivo, ou a soma conhecida da playlist quando o total ainda não é definitivo — marcando visualmente que cresce), e o scrub continua funcionando dentro do range já baixado. Quando o total muda (novos segmentos chegam), a posição **não** pode saltar nem zerar. Cobrir: `duration` inicial desconhecida (`NaN`/0), troca de `durationchange`, playlist que cresce e retomada de posição.

## 2. Tradução automática quando falta faixa PT-BR

Sintoma: arquivo sem faixa em português não recebe tradução. Estado medido antes: o gatilho atual (`subs.js` `shouldAskTranslation`) fecha a janela quando o download está **completo** (`percentDone` 1), e a faixa automática publicada pelo engine só é selecionada se existir — resultado: arquivo completo sem faixa publicada nunca pede tradução, e o usuário fica sem legenda.

Regra final (é o que o usuário pediu): se **e somente se** o arquivo não tiver faixa em português (mesmo predicado de lang/título dos dois lados), a tradução acontece automaticamente — durante o download **e** depois de completo (o "depois de completo" é justamente o caso que está quebrado hoje). Se tiver faixa PT, nada é traduzido. Quando o tradutor estiver fora, a UI diz isso e oferece a legenda original (sem ficar em "pendente" eterno); documento vazio não pode ser confirmado como sucesso.

## Owner paths

Repo `liveplay`: `packages/player-ui/src/index.js`, `subs.js`, `chrome.js`, `template.js`, CSS do player, `packages/player-ui/dist/*` (rebuild), `test/*.mjs`, `CONTRACT.md`, `VERSION` (minor).
Repo `anime-tracker`: só o necessário para repinar o pacote (`apps/web/package.json` + `vendor/`) se a lib mudar de versão — combine com o pai antes.

## Measured acceptance

- `bash scripts/gate.sh` no repo do player → `GATE: PASS` com contagens.
- Teste que falha hoje: arquivo **completo** sem faixa `por` → pedido de tradução sai e a faixa traduzida é aplicada (hoje `shouldAskTranslation` retorna false).
- Teste do relógio: total desconhecido → barra mostra total crescente com posição estável; `durationchange` não zera a posição.
- Prova viva: no sandbox, abrir um EP sem faixa PT e registrar no log do player/engine que o pedido de tradução ocorreu e que a faixa foi servida (se não puder reiniciar containers, diga isso e cole o que conseguiu provar).
