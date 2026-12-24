# 45 — Tradução ao vivo: bloco inicial, loading e prioridade dos fragmentos

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Problema (medido em produção)

O player de `liveplay` exibe a legenda original com o aviso *"Traduzindo… mostrando a legenda
original"* enquanto a tradução do trecho não chega. Causas confirmadas:

- os fragmentos `*.pt.vtt` só são traduzidos sob demanda, depois que o playhead chega, e uma falha
  leva a backoff de até 15 s;
- o passe do documento inteiro (`_preextract_subtitles` → `preextract_translated_document`) começa
  logo após `POST …/translate` e disputa o tradutor CPU com os fragmentos ao vivo;
- `translated_vtt` recusa com 503 todo fragmento cuja tradução sai igual à origem — uma letra como
  `CHA-LA HEAD-CHA-LA` ou uma legenda fonte já em pt-BR fica em 503 eterno, e o player retenta para
  sempre pintando a legenda original;
- a camada de legenda prioriza documento traduzido → fragmentos → original, então qualquer lacuna
  pinta o original com o aviso em vez de aguardar o bloco traduzido.

## Contrato da correção

### A. Backend (`app/stream.py`, `app/main.py`, `app/translate.py`)

1. **Não traduzível não é falha transitória.**
   - `translated_vtt` continua recusando (`FileNotFoundError` → rota 503) e sem cachear quando o
     tradutor **falha** (exceção / erro HTTP): isso é transitório.
   - Quando o conteúdo é **não traduzível** — fonte já em pt-BR, ou tradução bem-sucedida que volta
     normalizada igual à origem (letra, nome próprio, interjeição) — a resposta é **200 com o corpo
     da fonte**, gravada no cache `_translated` pela chave (path, mtime_ns, size), sem novo pedido
     ao tradutor e sem novo log de recusa. Nada de 503 eterno.
   - Fonte já em pt-BR deve ser detectada **antes** de chamar o tradutor (helper puro e testável,
     analisando só o texto das cues, sem cabeçalho/timings/tags; não pode classificar inglês comum
     como pt-BR).
   - Tradução igual à origem: manter no máximo as 2 tentativas atuais e então servir a fonte
     cacheada (200). Falha real continua 503 e não cacheia.
   - A rota `/hls/.../vttNNNNN.pt.vtt` devolve 200 `text/vtt; charset=utf-8` no caso não traduzível
     e 503 só para falha transitória / arquivo ainda não pronto.
2. **Fragmentos ao vivo têm prioridade sobre o passe do documento inteiro.**
   - Requisições `.pt.vtt` marcam atividade de fragmento no `StreamEngine` (contador de ativos +
     timestamp do último pedido; janela curta configurável, ex. `FRAGMENT_PRIORITY_QUIET_S`,
     default ~2 s).
   - O passe do documento inteiro (`_run_full_subtitle` traduzido / `_translated_source_document`)
     não inicia lote de tradução enquanto houver fragmento ativo ou recente; entre lotes, cede a vez
     (yield) quando há fragmento ativo/recente. O primeiro lote do documento não pode competir com os
     primeiros fragmentos pedidos logo após `POST …/translate`.
   - O passe do documento inteiro continua existindo e retoma quando os fragmentos ficam ociosos;
     não remover o warm-up nem a rota do documento.
   - Implementação sugerida: `HttpTranslator.translate_vtt(..., yield_hook=None)` opcional chamado
     antes de cada lote; `SubtitleTranslator` aceita o mesmo kwarg por paridade; o engine só passa o
     hook a tradutores cuja assinatura aceite (stubs antigos dos testes continuam funcionando).
     O hook do documento consulta o gate de fragmentos do engine (espera com `Condition`/eventos,
     sem sleep longo).

### B. Player (`packages/player-ui/src/subs.js`, `subbudget.js`, `subplaylist.js` se preciso)

3. **Bloco inicial antes de exibir; loading em vez do original.**
   - Ao selecionar a faixa traduzida, a UI **não** busca nem pinta a legenda original como
     stand-in. Enquanto o bloco inicial (janela de fragmentos ao redor do playhead,
     `SEGMENT_WINDOW = 4`) não está pronto, a camada `.pl-captions` mostra um estado de loading
     visível (texto ex. `Traduzindo…`, classe `is-loading`, `aria-busy="true"`), nunca o texto
     original. A linha durável do menu continua dizendo `Traduzindo…`, sem a frase "mostrando a
     legenda original".
   - O bloco inicial busca a playlist `index_vtt_pt.m3u8`, seleciona os fragmentos ao redor do
     playhead, busca **todos** os fragmentos do bloco e só pinta a legenda traduzida quando o bloco
     está resolvido (todos com resposta 200; falha transitória 503 mantém loading e retenta com
     backoff, sem pintar original).
   - Depois de o bloco inicial aparecer, continuar traduzindo o restante: prefetch do próximo bloco
     (fragmentos seguintes) em background **enquanto** o trecho traduzido atual é apresentado, sem
     esconder o texto traduzido; avançar o prefetch conforme playhead/playlist. O documento inteiro
     traduzido, quando chegar, assume como hoje e encerra o prefetch.
   - Seek para fora da cobertura carregada: volta ao loading (não original) até o novo bloco; seek
     dentro da cobertura mantém/repinta o trecho traduzido. Lacuna silenciosa dentro de bloco
     carregado: camada vazia/oculta, sem loading e sem original.
   - Falha transitória persistente (ex.: tradutor cai depois): manter loading com retry limitado;
     ao esgotar o orçamento, mostrar o aviso durável `Tradução automática indisponível — usando a
     legenda original` e só então permitir fallback original se houver documento original; o caso
     não traduzível (200) nunca entra nesse caminho.
   - Troca para faixa nativa/off/outra faixa limpa loading, prefetch, timers e estado; o
     comportamento nativo atual fica intacto.
4. **Não traduzível não gera retry infinito no front.**
   - Fragmento 200 com texto igual à origem (passthrough) é aceito como parte do bloco, pintado e
     marcado como carregado; não é re-buscado nem mantém loading/aviso. O front não depende de
     header novo: 200 é sucesso.

## Estados e transições (antes/durante/depois, asserção positiva + negativa)

| # | Transição | Antes (deve existir / NÃO pode existir) | Durante | Depois |
|---|---|---|---|---|
| S0 | faixa nativa/off | legenda nativa/off normal; sem loading; NÃO pede `index_vtt_pt.m3u8` | troca de faixa | estado nativo intacto; sem vazamento de prefetch |
| S1 | seleciona traduzida → loading inicial | faixa `1` escolhida; NÃO existe texto original na camada; documento original não é pintado | bloco inicial em voo | `.pl-captions` com loading visível (`Traduzindo…`, `is-loading`, `aria-busy`); original ausente; nota do menu com `Traduzindo…` sem "original" |
| S2 | bloco inicial resolvido | loading visível; texto traduzido ausente | todos os fragmentos do bloco respondem 200 | texto traduzido visível; loading e aviso ausentes; prefetch do próximo bloco já pedido enquanto o texto atual permanece |
| S3 | playhead avança / prefetch cobre | bloco atual visível; próximo bloco em voo | avança até o fim da cobertura | texto traduzido do próximo bloco; se faltar cobertura, loading (original ausente) até chegar |
| S4 | fragmento não traduzível (200 passthrough) | bloco em loading | 200 com letra `CHA-LA HEAD-CHA-LA` ou pt-BR | texto exibido como conteúdo do bloco; loading ausente; uma leitura por fragmento, sem loop/retry |
| S5 | 503 transitório → 200 | loading visível; original ausente | 503 numa leitura, depois 200 | durante: loading segue (original ausente); depois: tradução visível |
| S6 | seek fora / dentro da cobertura | cobertura antiga carregada | `seeking`/`seeked` | fora: loading (original ausente) e depois novo bloco; dentro: cue imediata sem loading |
| S7 | falha transitória persistente | loading visível | retries esgotados | aviso durável de indisponibilidade; fallback original permitido só aqui; não fica loading eterno |
| S8 | documento traduzido chega | bloco/fragmentos em uso; prefetch ativo | documento 200 com cues | documento assume; loading/aviso ausentes; prefetch para |

Backend:

| # | Transição | Prova |
|---|---|---|
| B1 | fragmento já em pt-BR | `translated_vtt` devolve a fonte, cacheia, tradutor não é chamado (`calls == 0`) |
| B2 | fragmento cuja tradução volta igual à origem (letra) | `translated_vtt` devolve a fonte (200), cacheia, no máximo 2 chamadas ao tradutor; segunda leitura sai do cache (mesmas chamadas) |
| B3 | falha real do tradutor | continua `FileNotFoundError` (rota 503), `_translated` vazio |
| B4 | tradução real | servida e cacheada como hoje |
| B5 | fragmento ativo durante passe do documento | documento não envia lote enquanto gate de fragmento ativo/recente; `yield_hook` chamado entre lotes; fragmento passa à frente |
| B6 | fragmentos ociosos | documento retoma e conclui; rota do documento continua servindo |

## Owner paths

- Backend: `app/stream.py`, `app/main.py`, `app/translate.py`,
  `test/test_hls_subs.py`, `test/test_translate_http.py`.
- Frontend: `packages/player-ui/src/subs.js`, `packages/player-ui/src/subbudget.js`,
  `packages/player-ui/src/subplaylist.js`, `packages/player-ui/src/styles/player.css`,
  `packages/player-ui/dist/player-ui.js`, `packages/player-ui/dist/player-ui.css`,
  `test/player-ui.test.mjs`.
- Docs: `CONTRACT.md`, `README.md`, `TODO.md`, `spec/45-live-subs-block.md`.

## Critério de aceite

1. Testes RED antes do fix e GREEN depois, para backend e frontend, com as transições B1–B6 e
   S0–S8 medidas antes/durante/depois com asserção positiva e negativa. Reportar comandos e
   contagens RED/GREEN.
2. Backend: B1–B6 verdes; suíte `pytest test/ -q` sem regressão.
3. Frontend: S0–S8 verdes; `node --test test/*.mjs` sem regressão; `dist/` reconstruído a partir de
   `src/` (usar `ESBUILD_BIN` disponível no host se `esbuild` não estiver no PATH; `node
   packages/player-ui/build.mjs`); CSS de loading consistente com o player (sem layout shift, 12 px
   de piso de fonte, prefers-reduced-motion quando houver animação). Carregar a skill
   `web-design-guidelines` antes de codar e validar contra ela antes de reportar (ou declarar waiver
   com motivo).
4. `bash scripts/gate.sh` deve imprimir `GATE: PASS` (com `ESBUILD_BIN` se necessário; anotar se o
   ambiente não tiver esbuild).
5. Docs (`CONTRACT.md` e `README.md`) atualizadas no mesmo branch para o novo contrato de resposta
   `.pt.vtt` (não traduzível = 200 passthrough; falha transitória = 503) e para o comportamento do
   player (loading em vez de original, bloco inicial, prefetch, prioridade dos fragmentos).
6. Reviewer separado read-only valida item a item citando `arquivo:linha`, e no front tira prints
   dos estados de loading e de legenda traduzida antes de fechar.

## Ban-list

- Sem deploy, push, merge, tag, bump de `VERSION`/`CONTRACT` (contrato HTTP aditivo/compatível; sem
  bump), sem tocar em `~/projects/AniDeck`, sem alterar portas/containers de produção.
- Não remover o passe do documento inteiro nem a rota `subtitles.vtt`; não transformar falha real
  do tradutor em 200.
- Não pintar a legenda original como fallback enquanto o bloco inicial traduzido carrega.
- Não usar `git add -A`; commits com caminhos explícitos.
