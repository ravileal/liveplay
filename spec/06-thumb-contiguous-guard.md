Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

# 06 — Guarda de thumb por cobertura contígua, não por total baixado

## Problema (medido em produção, 2026-12-15)

A guarda anti-esparso da spec 05 compara o **total** `bytesCompleted` do arquivo com o offset estimado do frame. Com o picker rarest-first, um arquivo em download tem o total acima do offset mas **buracos** na posição pedida: o ffmpeg extrai zeros dali e nasce um JPEG em branco de 581 bytes, cacheado em memória+disco e servido por até 24h — medido no E7 do Fullmetal (581B, sha distinto do branco anterior) mesmo com a guarda no ar. Total baixado não prova cobertura na posição.

## Contrato da mudança

Na geração de thumb de **torrent** (`thumbnail()` em `app/stream.py`), trocar o critério agregado por **cobertura contígua de prefixo**: usar o helper existente `_available_until(torrent, entry, offset, want)` — gerar somente quando o **prefixo desde o byte 0** é contíguo até o offset estimado, verificando `_available_until(torrent, entry, 0, offset + 1) > offset`. O ffmpeg extrai com input-seek (`-ss` antes do `-i`): ele pousa no keyframe em/antes do alvo e decodifica para frente, então tudo entre o início do arquivo e o offset pode ser consumido — e nenhuma janela limitada para trás prova isso (GOP pode passar de qualquer janela fixa: peça, 1MiB ou outra; janela limitada é heurística, não prova). Só o prefixo garante a cadeia de keyframes a qualquer distância. Provar só a peça do offset não basta: com o pacote do keyframe zerado e o do frame alvo presente, nasce um JPEG válido do frame **errado** (próximo decodificável), cacheado por 24h (medido pelo reviewer com o shape exato do ffmpeg). O custo do prefixo é fail-closed: até ele pousar, 404 **sem** rodar ffmpeg e sem escrever cache (memória ou disco) — o cliente retenta (placeholder na UI em caso de erro). Duração desconhecida segue fail-closed (404). Thumb local e hits de cache já validados ao nascer ficam intactos (ban-list da spec 05).

## Owner paths (só estes)

- `app/stream.py` (só o caminho de geração de thumb de torrent + helper de cobertura)
- `test/test_thumb_sparse_guard.py` (estender; nenhum caso existente enfraquecido)
- `TODO.md` (itens CG)

## Ban-list (não tocar)

- Purge por índice (spec 04), sessão HLS, legendas/tradução, thumb local
- Headers de cache das thumbs válidas (24h permanece — quem quebra o ciclo é a guarda não gerar branco)

## Critério de aceite (antes/durante/depois, asserção dupla)

- **CG1 buraco no prefixo:** fixture com total baixado **acima** do offset mas **qualquer** peça anterior ao offset faltando (seja a da posição, a peça/GOP anterior, ou uma peça distante no meio do arquivo, fora de qualquer janela limitada para trás) com a peça do offset presente → 404, ffmpeg não chamado, zero `.jpg`/`.part` em disco, zero entrada nova em memória. RED obrigatório contra o código atual (gera o JPEG branco/errado e cacheia).
- **CG2 coberto contíguo:** prefixo contíguo desde o byte 0 até o offset → JPEG real gerado e cacheado como hoje, repetição sai do cache sem ffmpeg.
- **CG3 fronteira:** bytesCompleted total alto mas prefixo terminando **antes** do offset → recusa; prefixo passando do offset → gera. Duração desconhecida → recusa.
- **CG4 regressão:** suítes de thumb/purge/local e a completa do player verdes, contagens antes/depois reportadas (nada enfraquecido).

## Prova exigida no retorno

Comandos exatos + contagens RED/GREEN, como o fake simula buraco no prefixo sem sleep real, e o critério de prefixo desde o byte 0 da checagem contígua.
