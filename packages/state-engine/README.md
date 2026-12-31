# State Engine (isolado)

Motor de estados client-server do player, extraível como biblioteca independente.
Implementa a arquitetura em 5 camadas (definição declarativa, núcleo puro com
epoch, ponte cliente, ponte servidor com single-flight e strategies) antes de
qualquer integração com o runtime do liveplay.

- Spec: `spec/56-state-engine.md`
- Plano: `docs/plans/2026-12-30-state-engine.md`

## Estrutura

- `contract/` — schemas, charts de referência, vetores e fixtures compartilhados (`vectors/fixtures/*.json`).
- `js/` — pacote `@ravileal/state-engine` (ESM, sem dependências runtime).
- `python/` — pacote `state-engine` / `state_engine` (stdlib apenas).
- `test-harness/` — relógio virtual, deferred, observer/transporte falsos, fake server protocolado, fake worker/recording client Python, runner de jornadas JS/Python (`journey-harness.js`/`journey_harness.py`), loopback stdio (`js/stdio-transport.js` + `python/server_stdio.py`), `scenarios/catalog.json` e cenários cliente `client-*.json` (J1–J11), servidor `server-*.json` (J2–J11) e loopback `loopback-*.json` (J1/J4/J5/J6/J10; formato em `docs/state-engine/journeys.md`).
- `scripts/test-all.sh` — roda pytest e `node --test` do módulo e imprime a linha final com contagens reais.
- `scripts/verify-isolation.sh` — varre o núcleo por imports/relógio proibidos e roda `test-all.sh` numa cópia temporária do módulo.

## Comandos

```bash
bash packages/state-engine/scripts/test-all.sh
bash packages/state-engine/scripts/verify-isolation.sh
node packages/state-engine/scripts/check-contract.mjs
node packages/state-engine/scripts/check-coverage.mjs
node packages/state-engine/scripts/generate-vectors.mjs --check
```

`test-all.sh` sai 0 somente com as duas suítes verdes e termina com
`STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)`. `check-coverage.mjs`
imprime `coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0`
e `journeys: scenarios=33 transitions_required=34 transitions_covered=34 missing=0`
(valida catálogo, cenários reais, J1–J11, critério crítico derivado dos charts e evidência de steps/expect por transição);
`generate-vectors.mjs --check` confirma que a matriz commitada é reproduzível
a partir dos charts.
`verify-isolation.sh` falha nomeando `forbidden import` (entre outras
categorias) quando o núcleo cita `app.`, `packages/player-ui`, `test/`,
`/home/`, `liveplay`, `time`/`random`/`Math.random` ou timers.

## Fronteiras

O código em `js/src/` e `python/state_engine/` não importa `app.*`,
`packages/player-ui/*`, `test/*`, DOM, HTTP nem ffmpeg, e não usa relógio ou
random global. O reducer é puro e síncrono; I/O e timers ficam no runtime/bridge
e chegam de volta como eventos filtrados por `epochId`.
