Leia `~/AGENTS-DEVELOPMENT.md` inteiro antes de começar

# Spec 02 — player usa ffmpeg externo

Unidade de trabalho: Task 2 do plano `docs/superpowers/plans/2026-12-05-external-ffmpeg.md`
(copiadо no repo media-stack; o texto integral está no brief abaixo).
Brief completo: `/home/ravi/projects/.worktrees/media-stack-external-ffmpeg/.superpowers/sdd/2026-12-05-external-ffmpeg/task-2-brief.md`.

Owner paths: `app/stream.py`, `app/Dockerfile`, `test/test_external_ffmpeg.py`.
Ban-list: VERSION, CONTRACT, comportamento HLS, compose, web/, packages/.
Env: `FFMPEG_BIN` / `FFPROBE_BIN`, fallback para `ffmpeg`/`ffprobe` no PATH.
Critérios de aceite: helpers `ffmpeg_bin()`/`ffprobe_bin()`, zero argv literal restante,
teste falha antes e passa depois, build e smoke HLS 200, commit com paths explícitos.
