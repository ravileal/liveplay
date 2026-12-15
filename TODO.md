# TODO — ffmpeg externo (player)

| # | Item | Status | Prova |
|---|---|---|---|
| 1 | Env override nos 7 sites + remover binários da imagem | done | b34c07e, 7/7 testes, imagem 173 MB, smoke HLS 200 |
| 2 | Gate do gestor, merge e limpeza da worktree | done | review PASS, build e smoke OK |
| 4 | Ciclo de vida do ffmpeg do player amarrado à sessão (branch `feat/ffmpeg-item4-session-lifecycle`, worktree `liveplay-item4`) | done | fechar mata em <3s (teste), trocar EP = 1 vivo em todos os caminhos, gate PASS 444, reviewer PASS |

## Item 4 — plano (estados × transições)

Estados: sem sessão → EP A vivo → EP B vivo (troca) → sessão parada (fechar) → sessão desconhecida (stop idempotente). Em cada transição, antes/durante/depois com asserção positiva (quem vive) e negativa (quem morreu / o que não foi tocado).

- [done] 1. Teste RED do servidor: `test/test_session_lifecycle.py` — abrir B mata A (exatamente 1 vivo), stop de A mata A em segundos sem purgar o cache, stop desconhecido é 204 sem tocar nos outros, token ruim é 401 e nada morre. Prova: RED medido em 3 lotes (6 failed base; +1 reuso; +1 backoff), todos pelas razões esperadas.
- [done] 2. Servidor: `stop_session` no engine + regra de sessão única em todos os retornos de sessão (`ensure_hls`/segmentador de legenda derrubam as sessões alheias, inclusive reuso, backoff e metadados ausentes) + rotas DELETE de stop (torrent e local, sem purga). Prova: 9 passed.
- [done] 3. Front: `destroy()` do player emite o stop da sua sessão (fire-and-forget com keepalive); RED/GREEN em `test/player-ui.test.mjs` (destroy chama, pause com player aberto não chama — interpretação em aberto com o manager; sem resposta do manager até aqui, vale a proposta registrada no canal).
- [done] 4. Documentar no `CONTRACT.md` (superfície HTTP nova é adição compatível: sem bump de CONTRACT, VERSION só no release) e rodar o gate. Prova: `GATE: PASS 444 tests (pytest 254, node 190)`.
- [done] 5. Reviewer separado: passada 1 FAIL só no reuso (corrigido); passada 2 FAIL só no backoff (corrigido); passada 3 FAIL só no retorno sem metadados (corrigido); conferência final PASS nos 6 itens (9 pytest + 3 node medidos pelo reviewer).
- [done] 6. Commits convencionais por milestone com paths explícitos; sem merge/push/pin sem GO do operador.

## Item 5 — throttle do transcode no playback (executor-2, branch `feat/item5-throttle`)

Spec: `spec/03-hls-throttle.md`

- [done] 1. Teste RED T1–T8 (antes/durante/depois, asserção positiva + negativa) — prova: `python3 -m pytest test/test_hls_throttle.py -q` = 10 failed, motivo esperado `AttributeError: ... does not have the attribute 'HLS_THROTTLE_AHEAD'` (feature ausente)
- [done] 2. GREEN mínimo: dono único da decisão em `app/stream.py` (SIGSTOP com buffer cheio, SIGCONT sob demanda/resume, SIGCONT-antes-do-kill, knob `HLS_THROTTLE`) — prova: `test_hls_throttle.py` 10 passed; relacionados (hls_wait/subs/video_plan/playlist_cover/local_session_delete/waiting_503/external_ffmpeg) 101 passed juntos
- [done] 3. Prova real com número: ffmpeg real (HEVC 180 s 320x240 → H.264, arquivo completo sem `-re`) pausou em 1,3 s com 33 segmentos produzidos (32 à frente), `/proc` estado T, **delta de CPU = 0 ticks em 2 s parado** e produção congelada em 33; pedir `seg00033.m4s` retomou (estado S) e o segmento chegou em 0,05 s com +19 ticks de CPU — script scratch `/tmp/opencode/ffmpeg-item5/proof.py`, `PROOF OK`
- [done] 4. Gate do repo `bash scripts/gate.sh` (+ regressão do arquivo) — prova: passos substantivos do gate executados direto = `pytest test/ -q` 255 passed + 10 subtests e `node --test test/*.mjs` 187 pass; passo 0 (`player-ui build`) = `GATE: FAIL player-ui build` por `esbuild not found` neste ambiente (pré-existente, nenhum arquivo web/pacote tocado, `dist/` versionado e íntegro)
- [done] 5. Commits convencionais com paths explícitos (sem merge/push/deploy) — prova: feat `5e0d22c` (`app/stream.py`, `test/test_hls_throttle.py`) + este docs (`spec/03-hls-throttle.md`, `TODO.md`); nenhum merge/push/deploy
- [done] 6. Reviewer separado read-only em uma passada — prova: veredito **PASS em T1–T8 e no aceite** (dono único `app/stream.py:1271`, ahead `app/stream.py:1296`, kill SIGCONT-antes `app/stream.py:1329`; rerun isolado do reviewer 10 passed), único bloqueio nomeado = passo 0 do gate sem `esbuild` no ambiente (pré-existente, fora do diff); sem correções pedidas

## TP — purge por índice de torrent no player (em andamento)

Problema: deleção de episódio no AniDeck deixa thumbs/sessão do índice vivos no player (cache HTTP 24h + regeneração da origem); sem endpoint de purge por índice, só existe o nuclear do torrent inteiro. Spec: spec/04-torrent-index-purge.md. Branch fix/torrent-index-purge, base master efed860. Sem push/merge/deploy sem ok explícito.

- [done] TP1: endpoint DELETE /api/torrents/{hash}/{index}/purge (para processos, apaga artefatos+thumbs da chave, limpa memória, idempotente 204) — prova: RED antes `pytest test/test_torrent_purge.py -q` = 4 failed (404 not found, endpoint ausente); GREEN depois = 4 passed (T1/T2/T4: só o índice purgado some de disco/memória e morre, irmão e `{hash}_10` intactos/servíveis, payload e RPC intocados, thumb purgada não ressuscita do cache)
- [done] TP2: gate de token + documentacao no CONTRACT.md — prova: T3 verde no mesmo arquivo (sem token 401, token errado 401, `?token=` certo 204, nada morre no 401); CONTRACT.md com a linha da interface (`purge_torrent_index`), a linha da tabela HTTP e o bullet de prosa no padrão de `DELETE /api/local/session`
- [done] TP3: revisao separada + suite do repo pelo gestor + commit local — prova: reviewer APPROVE (T1-T5/ban-list/desvios medidos por ele, RED reproduzido contra endpoint ausente); suite completa re-rodada pelo gestor: 268 passed + 10 subtests (base 264+10, zero regressao); commit local na branch com caminhos explicitos (sem push/merge/deploy/tag)

## TG — guarda de thumb esparsa no player (em andamento)

Problema medido: thumb de torrent gerada sobre arquivo ainda nao baixado na posicao vira JPEG em branco cacheado por 24h (581B medido no episodio 11 do pack do Fullmetal). Spec: spec/05-thumb-sparse-guard.md. Branch fix/thumb-sparse-guard, base master e2e02ce. Sem push/merge/deploy/tag sem ok explícito.

- [done] TG1: guarda de cobertura na geracao de thumb de torrent (404 sem gerar nem cachear quando a posicao nao foi baixada) — prova: RED antes `python3 -m pytest test/test_thumb_sparse_guard.py -q` = 5 failed, 1 passed (S1 real: `FileNotFoundError not raised`, JPEG gerado e cacheado da posicao esparsa); GREEN depois = 6 passed (S1: 404 sem .jpg em disco, sem entrada em memoria e sem chamar ffmpeg; S2: bytes cobrindo -> JPEG real cacheado memoria+disco; duracao desconhecida -> 404 mesmo completo). Offset estimado linear `position/duration*length` com `length`/`bytesCompleted` do `_file_entry` (merge de `fileStats`) e duracao do probe de markers ja existente; fronteira `bytesCompleted > offset`; chave em `_local` pula a guarda (thumb local intocada)
- [done] TG2: suite do player sem regressao — prova: base antes `python3 -m pytest test/ -q` = 268 passed + 10 subtests; depois = 274 passed + 10 subtests (268 + 6 novos de `test_thumb_sparse_guard.py`, zero regressao); relacionados `test_markers_thumb.py` + `test_thumb_local.py` + `test_torrent_purge.py` + `test_thumb_sparse_guard.py` = 50 passed
- [done] TG3: revisao separada + suite do repo pelo gestor + commit local — prova: reviewer APPROVE (S1-S3/ban-list/desvios medidos por ele, RED reproduzido em clone e2e02ce); suite completa re-rodada pelo gestor: 274 passed + 10 subtests (base 268+10, zero regressao); commit local na branch com caminhos explicitos (sem push/merge/deploy/tag)
