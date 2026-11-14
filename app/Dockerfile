# syntax=docker/dockerfile:1
# torrent-play-poc — app image.
# Build context is the REPOSITORY ROOT (see docker-compose.yml) so that both
# app/ and web/ can be copied into the image.
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

# ffmpeg is required to remux the partially downloaded file into fMP4/HLS.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Non-root runtime user, uid/gid 1000 — matches PUID/PGID of the transmission
# container so both can write ./data/downloads.
RUN groupadd -g 1000 app \
    && useradd -u 1000 -g 1000 -M -d /app -s /usr/sbin/nologin app \
    && mkdir -p /tmp/hls \
    && chown 1000:1000 /tmp/hls

WORKDIR /app

# Real-time subtitle translation: the Argos en->pt-BR model runs on CTranslate2
# with sentencepiece only (no torch, no spacy, no stanza). The model bundle is
# the same one `argostranslate` installs, downloaded once at build time.
RUN pip install --no-cache-dir "ctranslate2>=4,<5" "sentencepiece>=0.2,<0.3"
ARG ARGOS_MODEL_URL=https://argos-net.com/v1/translate-en_pb-1_9.argosmodel
RUN mkdir -p /app/models \
    && python -c "import urllib.request, zipfile; \
req = urllib.request.Request('${ARGOS_MODEL_URL}', headers={'User-Agent': 'curl/8'}); \
open('/tmp/argos.argosmodel', 'wb').write(urllib.request.urlopen(req, timeout=120).read()); \
zipfile.ZipFile('/tmp/argos.argosmodel').extractall('/app/models')" \
    && rm -f /tmp/argos.argosmodel \
    && test -f /app/models/translate-en_pb-1_9/sentencepiece.model

COPY app/ /app/app/
COPY web/ /app/web/
# The two numbers /api/health reports (CONTRACT.md > Versionamento) land next
# to `app/`, which is where main.py looks for them at boot.
COPY VERSION CONTRACT /app/
# Tests ship with the image so `python -m unittest discover -s /app/test` works
# inside the running container (the documented way to run them).
COPY test/ /app/test/

# The HLS bind mount (./data/hls) is created on the host by the operator; it
# must be writable by uid 1000. /tmp/hls above only covers the no-mount case.
USER 1000:1000

EXPOSE 8080

CMD ["python", "app/main.py"]
