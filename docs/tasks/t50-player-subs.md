# T50 — player: legenda que confirma, tradução automática e dois detalhes de UI

Branch: `feat/player-subs`.

Quatro queixas do player (repo `liveplay`). Nada aqui toca o tracker: os hosts (`apps/web` do
anime-tracker) só recebem o bump de versão desta lib depois.

## 1. "ao tentar selecionar a legenda em alguns EP, ela demora muito pra ser confirmada e às vezes nem aparece como confirmada — EP 10 de Bloom Into You; pior se mexer muito a seleção"

Medido pelo usuário: em arquivos MultiSub com muitas faixas, selecionar legenda demora e o estado
"confirmada" não chega; mover a seleção repetidamente piora. Investigar e provar:

- `enableTranslation()`/troca de faixa no `packages/player-ui/src/*`: cada mudança dispara POST
  `/translate` mesmo quando já existe faixa nativa? Se sim, é a causa da demora (tradução concorrente).
- O estado otimista da UI é confirmado só quando o `trackchange`/`cuechange` chega? Uma troca
  sobrescreve a anterior sem cancelar o pedido antigo (`AbortController`) e a última confirmação
  perdida deixa a UI sem "confirmado".
- Serializar/descartar pedidos antigos: só a última seleção vale; a UI mostra o estado pendente e
  confirma quando o player reporta a faixa ativa (não por timeout fixo).

## 2. "a tradução da legenda nesses EP não está aparecendo (em Tokyo Revengers apareceu)"

Medir com o mesmo arquivo: qual faixa foi escolhida, se o pedido de tradução foi feito e o que voltou.
Separar três causas possíveis e dizer qual é: (a) faixa escolhida já é PT-BR nativa → tradução
desnecessária; (b) pedido de tradução feito mas cues vazios/erro do tradutor; (c) tradução pronta e a
UI não aplica nas faixas do `<track>`. A regra do item 4 muda o gatilho — implemente as duas juntas.

## 3. "o ícone do botão de tempo assistido tem um '<' muito grande"

Regra: o glifo do botão de tempo/progresso fica no mesmo tamanho óptico dos vizinhos (mesma caixa e
mesma espessura de traço); hoje o "<" aparece visivelmente maior. Medir no CSS/markup e corrigir o
tamanho, não o layout ao redor.

## 4. "a legenda PT-BR automática não deveria ser uma opção, mas algo automático se — e apenas se — o
anime não tiver legenda em português"

Regra: some o toggle "traduzir" da UI. O comportamento passa a ser derivado: se o arquivo tem faixa
PT-BR (lang **ou** título, mesmo predicado do engine), ela é a principal e **nada** é traduzido; se não
tem, a tradução entra automaticamente **enquanto o download estiver em curso** e sai de cena quando não
houver mais nada a traduzir. O contrato de `translate` deixa de ser opção do host: o host só informa o
veredito (o que já faz) e a lib decide. Documente no `CONTRACT.md` e suba `VERSION` (minor).

## 5. "a legenda de 'preparando o player' deveria ter os 3 pontos centralizados verticalmente"

Regra: as reticências da legenda de preparo ficam alinhadas ao centro vertical do texto (mesma linha de
base óptica), sem deslocar a altura da caixa — corrigir com `inline-flex`/`vertical-align`, não com
`position: relative` mágico.

## Owner paths

- `packages/player-ui/src/index.js`, `extras.js`, `template.js` — seleção de faixa, estado confirmado,
  glifo de tempo, toggle removido, reticências
- `packages/player-ui/src/styles.css` (ou `player-ui.css`) — tamanhos e alinhamento
- `packages/player-ui/dist/*` — artefato versionado (rebuild, nunca editar à mão)
- `app/stream.py` — só se o predicado de faixa PT precisar casar com a lib
- `test/player-ui.test.mjs`, `test/player-chrome.test.mjs` — casos novos (seleção concorrente,
  confirmação, glifo, reticências, tradução automática)
- `CONTRACT.md`, `VERSION` — o contrato de `translate` e o bump 0.3.12
- este arquivo

## Measured acceptance

- `bash scripts/gate.sh` → `GATE: PASS` com as contagens (pytest + node) citadas.
- Teste que reproduz a corrida: duas trocas de faixa em sequência rápida terminam com a **última**
  confirmada, e só um pedido de tradução vivo.
- Teste do item 4: arquivo com faixa `por` → nenhuma chamada a `/translate`; arquivo sem faixa PT →
  tradução pedida automaticamente e aplicada.
- Se der para medir no navegador headless contra o sandbox: colar o que apareceu ao trocar de faixa
  num MultiSub (tempo até "confirmado").

## Resultado

### 1 e 2 — seleção, confirmação e tradução

Causa medida, não deduzida:

- **Não era tradução concorrente por troca de faixa.** Uma troca não disparava `POST /translate`: o
  POST existia uma vez por mount, e só quando o host ligava `translate` — inclusive com faixa pt-BR
  nativa, caso em que o servidor devolvia a playlist normal sem traduzir nada. A demora vinha da
  extração do documento, abaixo.
- **O documento de uma faixa é extraído sob demanda** pelo segmentador (e traduzido inteiro no caso da
  rendition pt-BR). No sandbox, a primeira leitura de uma faixa que ninguém abriu levou **2,2 s a 4,8 s**
  (`/subtitles.vtt?id=N`, medido em Tokyo Revengers 03/06/07 e Yanisuu 06/08); as seguintes vêm do disco em
  ~10 ms. Antes, a UI só marcava a faixa como escolhida quando esse documento chegava, não mostrava estado
  pendente e — pior — no erro/503 do primeiro pedido gravava `cues: []` e **nunca pedia de novo**: a
  legenda ficava vazia para sempre. É a causa (b) do item 2, e a razão de "às vezes nem aparece como
  confirmada" no item 1.
- **A causa (a) era real**: o predicado do cliente olhava só `lang`, enquanto o engine decide por idioma
  **ou** título (`Brazilian_CR`, `Portuguese[BR]`, `por`, `pob`, `pb`). Um arquivo com faixa pt-BR nativa
  podia ganhar a rendition automática por cima.
- **A causa (c) não existe nesta UI**: o player não usa `<track>` nativo, ele pinta a camada própria a
  partir de `/subtitles.vtt`; se o documento chega, a legenda aparece (provado abaixo).

O que mudou: só a última seleção vale (o pedido anterior é abortado com `AbortController`), a linha
escolhida fica `is-selected` na hora e `is-pending` com três pontos até o documento chegar (a confirmação é
o documento, nunca um timeout), um 503 é retentado com backoff, e a tradução deixou de ser opção do host:
faixa pt-BR nativa vence e nada é traduzido; sem ela, a rendition automática é selecionada e o
`POST …/translate` só acontece quando o servidor ainda não a publicou (uma vez por mount).

**Medido no sandbox** (`anime-sandbox-player`, API 0.3.10, bundle novo montado num harness local):

| arquivo | faixa inicial | POST `/translate` | tempo até "confirmado" |
|---|---|---|---|
| Tokyo Revengers S04E07 (28 faixas, `por` nativa) | `Português (Brazilian)` | 0 | troca fria: pendente em 1 ms, confirmada em **5011 ms** |
| idem, 3 trocas em sequência rápida (0 → 2 → 4) | última (Japonês SDH) | 0 | última confirmada **119 ms** depois do 3º clique; nenhuma linha ficou pendente; o cue da faixa 4 apareceu na camada |
| Bloom Into You S01E04 (2 faixas `eng`, sem pt-BR) | `Português (auto)` | 0 (o servidor já publicava) | seleção imediata; cue traduzido na camada: "É por isso que quero me juntar ao conselho estudantil." |

### 3 e 5 — o glifo `<` e os três pontos

O `<` do "tempo assistido" (`<1` no rosto do orb) e a legenda "Preparando o player…" são markup/CSS do
**host** (`apps/web/src/tv/TvSeriesPage.tsx` e `tvSeries.css` do anime-tracker), fora dos owner paths deste
worktree. Aqui ficou o equivalente da lib, com o mesmo critério óptico: o glifo de tempo (voltar/avançar
10 s) foi redesenhado para uma caixa de 11 × 12 no viewBox, a mesma do triângulo de play e do X vizinhos, com
o mesmo traço de 2 unidades (antes ia de x 5 a 19, 14 de largura, e lia como um "<" grande); e o estado
pendente da legenda usa três pontos num `inline-flex` de `height: 1em` com `vertical-align: middle`, sem
`position` mágico nem mudança de altura da linha.
