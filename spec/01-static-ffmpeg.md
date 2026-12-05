Leia `~/AGENTS-DEVELOPMENT.md` inteiro antes de começar

# Spec 01 — ffmpeg estático na imagem do player

## Contrato
Reduzir o tamanho da imagem do player trocando o `ffmpeg` instalado por apt
(camada de 457 MB) por binários estáticos `ffmpeg`/`ffprobe`, no mesmo modelo
já usado pelo translator do media-stack (`johnvansickle` release amd64-static).

## Owner paths (únicos que podem mudar)
- `app/Dockerfile`
- `scripts/check-player-image.sh` (novo, verificação reproduzível)

## Ban-list
- Não tocar em `app/`, `web/`, `packages/`, `test/`, compose, VERSION, CONTRACT.
- Não alterar comportamento de runtime: usuário 1000, `/tmp/hls`, `USER`, `EXPOSE`, `CMD`,
  `COPY` de app/web/player-ui/VERSION/CONTRACT e o fluxo `WITH_LOCAL_TRANSLATION`.
- Não adicionar modelo Argos ao build padrão (`WITH_LOCAL_TRANSLATION=0`).
- Não fazer commit nem merge; só deixar as alterações na worktree.

## Critérios de aceite
- **A1** `app/Dockerfile` tem estágio `fetch` que baixa o tarball estático e copia
  `ffmpeg` e `ffprobe` para `/usr/local/bin/` no estágio final (`COPY --from=`).
- **A2** Não existe mais `apt-get install ... ffmpeg` no Dockerfile; `ca-certificates`
  continua instalado; a URL do tarball é HTTPS e o download usa `curl`/`tar` no estágio fetch.
- **A3** `scripts/check-player-image.sh` é executável e falha no baseline (HEAD) e passa
  depois da mudança: asserção positiva (estágio fetch + COPY + binários em /usr/local/bin)
  e negativa (nenhum `apt-get install` com `ffmpeg`).
- **A4** O script, rodado na worktree, termina com exit 0 e imprime os itens verificados.
- **A5** Nenhum arquivo fora dos owner paths foi modificado (`git status --porcelain`).

## Verificação de infra (feita pelo gestor, não pelo executor)
- `docker build` da imagem na worktree conclui sem erro.
- `ffmpeg -version` / `ffprobe -version` rodam dentro da imagem; `ffmpeg -encoders`
  contém `libx264` e `aac`.
- Tamanho da imagem nova menor que 600 MB (baseline medido: ~770 MB).
- Smoke: `/api/health` e uma playlist HLS local respondem 200 com a imagem nova.

## Resultado do executor
Preencher com comandos rodados e saídas medidas. "Passou" sem número é FAIL.
