Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

# 04 — Purge por índice de torrent: sessão + thumbs sem tocar no torrent

## Problema (medido em produção, 2026-12-13/14)

Quando o AniDeck deleta um episódio importado de um pack, as thumbs do player sobrevivem: o cache em disco `{hash}_{index}_thumbs/` nunca é limpo no delete, a memória `_thumbs` continua servindo o JPEG velho, e um ffmpeg em andamento pode regravar o arquivo após um unlink manual. Hoje só existe o purge nuclear `DELETE /api/torrents/{hash}` (remove torrent + payload no client) — inadequado quando irmãos do pack seguem baixando/existindo. Não há equivalente por índice ao `forget_local` das sessões locais.

## Contrato da mudança

Endpoint novo, espelhando `forget_local` para a chave `{hash}_{index}`:

`DELETE /api/torrents/{hash}/{index}/purge` (gate `authorized` existente, header `x-player-token` ou `?token=`):

1. Para os processos da sessão daquele índice (mesmo caminho de parada do `…/hls` — não tocar nos demais índices).
2. Apaga do disco `{hash}_{index}_thumbs` e os artefatos `{hash}_{index}_*` da sessão (segmentos/playlist), sem apagar o arquivo de origem no download dir.
3. Limpa a memória da chave: entradas `_thumbs`/metadados indexados por `{hash}_{index}`.
4. **Não** remove o torrent do RPC nem altera `files-wanted` — isso é do AniDeck/tracker.
5. Idempotente: nada presente → 204 do mesmo jeito. Resposta 204.

Documentar o endpoint no `CONTRACT.md` seguindo o padrão da entrada de `DELETE /api/local/session`.

## Owner paths (só estes)

- `app/main.py` (rota + gate)
- `app/stream.py` (função de purge por índice, dona única da chave)
- `test/test_torrent_purge.py` (novo)
- `CONTRACT.md` (documentação do endpoint)
- `TODO.md` (status dos itens TP)

## Ban-list (não tocar)

- `DELETE /api/torrents/{hash}` (nuclear) e `…/hls` (só parar) — semântica intacta
- `forget_local`/sessões locais
- Geração de thumb (ffmpeg, `.part`+replace) — o purge só limpa estado; race de regeneração é tratada no AniDeck via cache-bust, não aqui

## Critério de aceite (antes/durante/depois, asserção dupla)

- **T1 purge por índice:** com sessão+thumbs de dois índices no disco/memória, purge do índice A → A some (disco e memória), B intacto nos dois (negativo: B segue servível).
- **T2 idempotência:** segundo purge no mesmo índice → 204, sem erro; índice inexistente → 204.
- **T3 gate:** com `PLAYER_TOKEN` configurado, sem/com token errado → 401; com token certo → 204.
- **T4 thumb não ressuscita do cache:** após purge, thumb do índice purgado não retorna os bytes antigos servidos da memória/disco (regenera da origem ou 404 — asserção sobre o estado interno exposto nos testes existentes do thumb).
- **T5 suíte:** `pytest test/ -q` sem regressão vs. base (contagens antes/depois reportadas; passo `player-ui build` do gate é pré-existente sem esbuild neste ambiente, fora do diff).

## Prova exigida no retorno

RED antes (endpoint ausente/404 ou thumbs sobrevivendo) → GREEN depois; comandos exatos + contagens; declaração de qualquer desvio (ex.: inventário de chaves de memória diferente do mapeado).
