# Contrato

Contrato declarativo do motor de estados: schemas JSON, charts de referência e
vetores compartilhados entre JS e Python.

- `statechart.schema.json` — schema JSON do chart (`id`, `version`, `initial`,
  `events`, `channels`, `guards`, `states`, `transitions`), estado, transição,
  efeito declarativo e guardas `eq`/`ne`/`exists`/`in`.
- `protocol.schema.json` — schema JSON de `State`, `Event`, `Effect`,
  `Decision`, `Rejected` e dos envelopes de transporte `RequestEnvelope`,
  `CancelEnvelope` e `ResponseEnvelope` (protocolo v1).
- `charts/client-player.json` — chart de referência `clientPlayer` v1.
- `charts/server-delivery.json` — chart de referência `serverDelivery` v1.
- `vectors/` — vetores e fixtures JSON compartilhados; formato em `vectors/README.md`.
- Lint determinístico: `node packages/state-engine/scripts/check-contract.mjs`
  (sai 0 e imprime `contract: ok charts=2 schemas=2 vectors=12`).
