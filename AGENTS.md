# AGENTS.md — liveplay

## Docs técnicas

- `docs/hls-seek-and-remux.md` — como o liveplay entrega HLS/remux e a causa raiz/correção do bug de seek para trás por gap de segmentos.
- `spec/56-state-engine.md` — contrato do motor de estados client-server isolado (`packages/state-engine/`), em ondas antes da integração no liveplay.
- `docs/state-engine/architecture.md` — arquitetura em 5 camadas, fronteiras, canais/epoch e extração do motor de estados.
- `docs/state-engine/protocol.md` — formato do chart, evento, efeito e decisão, rejeições e serialização JSON do contrato v1.
- `docs/state-engine/testing.md` — pirâmide de testes, antes/durante/depois, matriz estado × evento, jornadas e determinismo.
- `docs/state-engine/integration-liveplay.md` — integração do servidor atrás da flag `LIVEPLAY_STATE_ENGINE` (mapeamento estado ↔ remux/HLS, rollback, limites e E2E).
- `docs/plans/2026-12-30-state-engine.md` — plano executável em ondas/fases com testes, docs e provas de saída.

## Regra (seek HLS)

- Bugs de seek HLS devem ser validados com repro real no player/stack.
- Cliente e servidor são partes separadas: um sintoma de seek pode exigir correção nos dois.
