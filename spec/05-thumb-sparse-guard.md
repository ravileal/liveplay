Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

# 05 — Thumb de torrent não nasce de byte ainda não baixado

## Problema (medido em produção, 2026-12-14)

Durante o download de um pack, o endpoint de thumb gerou e cacheou um JPEG de 581 bytes (frame em branco) do índice do E11, capturado na posição de 30s sobre arquivo **esparso** (peças daquela posição ainda não baixadas). O JPEG em branco ficou servível por até 24h (`Cache-Control: public, max-age=86400`) mesmo depois que o arquivo real completou — a TV mostrou thumb branca num episódio que nem tinha arquivo ainda.

## Contrato da mudança

Na geração de thumb de **torrent** (`thumbnail()` em `app/stream.py`):

- Antes de extrair o frame, conferir cobertura de bytes na posição pedida: se o byte correspondente ao instante `t` ainda não foi baixado (`fileStats.bytesCompleted` do arquivo < offset estimado de `t` pela duração), responder **404** sem gerar nada e sem gravar cache (memória nem disco).
- Com os bytes presentes, comportamento atual intacto (gera, cacheia memória+disco, headers atuais).
- Thumb de arquivo **local** (biblioteca completa) não muda: arquivo em disco é a fonte inteira.

A estimativa de offset segue o padrão já usado no arquivo para mapear tempo→byte quando disponível; se a duração for desconhecida, tratar como sem cobertura (404) em vez de gerar frame vazio.

## Owner paths (só estes)

- `app/stream.py` (só o caminho de geração de thumb de torrent)
- `test/test_thumb*.py` ou o arquivo de teste de thumbs existente (localizar o harness atual)
- `CONTRACT.md` se houver linha de contrato da thumb de torrent a ajustar (404 já é a resposta de ausência atual)
- `TODO.md` (itens TG)

## Ban-list (não tocar)

- Purge por índice (spec 04, já entregue), sessão HLS, legendas/tradução
- Geração de thumb de arquivo local
- Headers de cache dos thumbs válidos (24h permancece — quem muda a URL é o AniDeck, spec 52 dele)

## Critério de aceite (antes/durante/depois, asserção dupla)

- **S1 sparse não gera:** fixture de torrent com `bytesCompleted` abaixo do instante pedido → thumb responde 404 e **nenhum** arquivo `.jpg` é criado em disco nem entrada em memória (asserção negativa nos dois).
- **S2 com bytes gera:** `bytesCompleted` cobrindo o instante → 200 JPEG não-vazio, cacheado como hoje (memória+disco).
- **S3 regressão:** suíte completa do player sem piora vs. base (contagens antes/depois; o passo `player-ui build` do gate é pré-existente sem esbuild neste ambiente, fora do diff).

## Prova exigida no retorno

RED no S1 contra o código atual (JPEG de frame vazio/zeros servido e cacheado), GREEN depois; comandos exatos + contagens; como o offset foi estimado a partir das estruturas existentes (sem inventar metadado novo).
