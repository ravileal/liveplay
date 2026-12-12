# TODO — ffmpeg externo (player)

| # | Item | Status | Prova |
|---|---|---|---|
| 1 | Env override nos 7 sites + remover binários da imagem | done | b34c07e, 7/7 testes, imagem 173 MB, smoke HLS 200 |
| 2 | Gate do gestor, merge e limpeza da worktree | done | review PASS, build e smoke OK |

## Item 5 — throttle do transcode no playback (executor-2, branch `feat/item5-throttle`)

Spec: `spec/03-hls-throttle.md`

- [done] 1. Teste RED T1–T8 (antes/durante/depois, asserção positiva + negativa) — prova: `python3 -m pytest test/test_hls_throttle.py -q` = 10 failed, motivo esperado `AttributeError: ... does not have the attribute 'HLS_THROTTLE_AHEAD'` (feature ausente)
- [done] 2. GREEN mínimo: dono único da decisão em `app/stream.py` (SIGSTOP com buffer cheio, SIGCONT sob demanda/resume, SIGCONT-antes-do-kill, knob `HLS_THROTTLE`) — prova: `test_hls_throttle.py` 10 passed; relacionados (hls_wait/subs/video_plan/playlist_cover/local_session_delete/waiting_503/external_ffmpeg) 101 passed juntos
- [done] 3. Prova real com número: ffmpeg real (HEVC 180 s 320x240 → H.264, arquivo completo sem `-re`) pausou em 1,3 s com 33 segmentos produzidos (32 à frente), `/proc` estado T, **delta de CPU = 0 ticks em 2 s parado** e produção congelada em 33; pedir `seg00033.m4s` retomou (estado S) e o segmento chegou em 0,05 s com +19 ticks de CPU — script scratch `/tmp/opencode/ffmpeg-item5/proof.py`, `PROOF OK`
- [done] 4. Gate do repo `bash scripts/gate.sh` (+ regressão do arquivo) — prova: passos substantivos do gate executados direto = `pytest test/ -q` 255 passed + 10 subtests e `node --test test/*.mjs` 187 pass; passo 0 (`player-ui build`) = `GATE: FAIL player-ui build` por `esbuild not found` neste ambiente (pré-existente, nenhum arquivo web/pacote tocado, `dist/` versionado e íntegro)
- [done] 5. Commits convencionais com paths explícitos (sem merge/push/deploy) — prova: feat `5e0d22c` (`app/stream.py`, `test/test_hls_throttle.py`) + este docs (`spec/03-hls-throttle.md`, `TODO.md`); nenhum merge/push/deploy
- [done] 6. Reviewer separado read-only em uma passada — prova: veredito **PASS em T1–T8 e no aceite** (dono único `app/stream.py:1271`, ahead `app/stream.py:1296`, kill SIGCONT-antes `app/stream.py:1329`; rerun isolado do reviewer 10 passed), único bloqueio nomeado = passo 0 do gate sem `esbuild` no ambiente (pré-existente, fora do diff); sem correções pedidas
