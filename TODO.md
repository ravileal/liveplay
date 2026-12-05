# TODO — ffmpeg estático na imagem do player

| # | Item | Status | Prova |
|---|---|---|---|
| 1 | Criar worktree `~/projects/.worktrees/torrent-play-poc-ffmpeg-static` e spec | done | branch `ffmpeg-static` criada em 40e5429 |
| 2 | Executor: trocar apt ffmpeg por binários estáticos + script de verificação | done | script exit 0 no baseline modificado, exit 1 contra HEAD |
| 3 | Reviewer separado (read-only) com veredito por item de aceite | done | PASS em A1–A5 com `arquivo:linha` |
| 4 | Gate do gestor: build da imagem, tamanho, ffmpeg/ffprobe e smoke test | done | build OK, 383MB vs 770MB; libx264+aac; health e HLS 200; init.mp4 H.264/AAC |
| 5 | Decisão de merge e remoção da worktree | done | 9eac7a0 mergeado em master e pushado; worktree e branch removidos |
