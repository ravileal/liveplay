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

COPY app/ /app/app/
COPY web/ /app/web/

# The HLS bind mount (./data/hls) is created on the host by the operator; it
# must be writable by uid 1000. /tmp/hls above only covers the no-mount case.
USER 1000:1000

EXPOSE 8080

CMD ["python", "app/main.py"]
