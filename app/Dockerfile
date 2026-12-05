# syntax=docker/dockerfile:1
# torrent-play-poc — app image.
# Build context is the REPOSITORY ROOT (see docker-compose.yml) so that both
# app/ and web/ can be copied into the image.
#
# The image carries the PLAYER only: python + ffmpeg + web/. Real-time pt-BR
# translation lives in the stack as a service, so this container calls it over
# HTTP (`TRANSLATOR_MODE=http`, `POST {TRANSLATOR_URL}/cues`) and ships no
# model. Build with `--build-arg WITH_LOCAL_TRANSLATION=1` when the PoC must
# run standalone, with the Argos model inside the image.
#
# Static ffmpeg/ffprobe (~80 MB) replace the apt ffmpeg package (~457 MB),
# following the media-stack translator pattern: a disposable fetch stage that
# downloads the tarball and a COPY of the binaries into the runtime image.
FROM debian:bookworm-slim AS fetch
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl xz-utils ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ARG FFMPEG_URL=https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz
RUN mkdir -p /out/bin && curl -sSL --retry 3 -o /tmp/ff.tar.xz "$FFMPEG_URL" \
  && tar -xJf /tmp/ff.tar.xz -C /tmp \
  && cp "$(find /tmp -maxdepth 2 -type f -name ffmpeg  | head -1)" /out/bin/ffmpeg \
  && cp "$(find /tmp -maxdepth 2 -type f -name ffprobe | head -1)" /out/bin/ffprobe \
  && chmod +x /out/bin/ffmpeg /out/bin/ffprobe && rm -rf /tmp/ff.tar.xz

FROM python:3.12-slim

ARG WITH_LOCAL_TRANSLATION=0
ARG ARGOS_MODEL_URL=https://argos-net.com/v1/translate-en_pb-1_9.argosmodel

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

# ffmpeg is required to remux the partially downloaded file into fMP4/HLS.
# It (and ffprobe) now arrive as static binaries from the fetch stage; only
# ca-certificates remains in apt for HTTPS calls to the translator service.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=fetch /out/bin/ffmpeg /out/bin/ffprobe /usr/local/bin/

# Non-root runtime user, uid/gid 1000 — matches PUID/PGID of the transmission
# container so both can write ./data/downloads.
RUN groupadd -g 1000 app \
    && useradd -u 1000 -g 1000 -M -d /app -s /usr/sbin/nologin app \
    && mkdir -p /tmp/hls \
    && chown 1000:1000 /tmp/hls

WORKDIR /app

# Local translation is opt-in. With the default (0) nothing is installed and
# nothing is downloaded: the player is python + ffmpeg + web/, and translation
# comes from the stack's translator service.
# With 1 the historical bundle is restored: the Argos en->pt-BR model runs on
# CTranslate2 with sentencepiece only (no torch, no spacy, no stanza), and the
# model is fetched once at build time because argos-net.com answers 403 to a
# `Python-urllib` User-Agent (the build sends `curl/8`).
RUN if [ "$WITH_LOCAL_TRANSLATION" = "1" ]; then \
        set -eu; \
        pip install --no-cache-dir "ctranslate2>=4,<5" "sentencepiece>=0.2,<0.3"; \
        mkdir -p /app/models; \
        python -c "import urllib.request, zipfile; \
req = urllib.request.Request('${ARGOS_MODEL_URL}', headers={'User-Agent': 'curl/8'}); \
open('/tmp/argos.argosmodel', 'wb').write(urllib.request.urlopen(req, timeout=120).read()); \
zipfile.ZipFile('/tmp/argos.argosmodel').extractall('/app/models')"; \
        rm -f /tmp/argos.argosmodel; \
        test -f /app/models/translate-en_pb-1_9/sentencepiece.model; \
    else \
        echo "WITH_LOCAL_TRANSLATION=0: player only (no Argos model, no ctranslate2) — use TRANSLATOR_MODE=http"; \
    fi

COPY app/ /app/app/
COPY web/ /app/web/
# The player UI bundle (built by scripts/gate.sh / npm run build in
# packages/player-ui) is served under /static/liveplay/, so the image
# carries the generated artifact instead of a copy inside web/.
COPY packages/player-ui/dist/ /app/packages/player-ui/dist/
# The two numbers /api/health reports (CONTRACT.md > Versionamento) land next
# to `app/`, which is where main.py looks for them at boot.
COPY VERSION CONTRACT /app/
# No test/ in the image: the suite runs from a checkout (`node scripts/gate.sh`
# on the host) and test/ alone is ~50 MB of fixtures.

# The HLS bind mount (./data/hls) is created on the host by the operator; it
# must be writable by uid 1000. /tmp/hls above only covers the no-mount case.
USER 1000:1000

EXPOSE 8080

CMD ["python", "app/main.py"]
