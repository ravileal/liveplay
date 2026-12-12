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
