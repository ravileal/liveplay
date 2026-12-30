# AGENTS.md — liveplay

## Docs técnicas

- `docs/hls-seek-and-remux.md` — como o liveplay entrega HLS/remux e a causa raiz/correção do bug de seek para trás por gap de segmentos.

## Regra (seek HLS)

- Bugs de seek HLS devem ser validados com repro real no player/stack.
- Cliente e servidor são partes separadas: um sintoma de seek pode exigir correção nos dois.
