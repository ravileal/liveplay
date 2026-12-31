# Vetores do contrato

Vetores JSON compartilhados entre as implementações JavaScript e Python. São a
fonte única de entradas e saídas esperadas para os testes cruzados; nenhum dos
lados pode gerar o próprio vetor em tempo de teste.

## Formato por família

- `fixtures/*.json` (Task 1.1) — charts inválidos/válidos com `id`, `chart` (objeto
  do chart) ou `raw` (texto JSON cru para casos de parse, como JSON malformado ou
  chave duplicada) e `expect` (`[]` para chart válido, `{ "code": "...", "path":
  "..." }` ou lista de erros), usados pelos testes de validação nos dois lados.
- `reducer-matrix.json` (Tasks 1.2/1.3) — array JSON com os vetores
  `{ "id", "chart", "state", "event", "expect" }`; `state` é
  `{ "value", "context", "epochId" }`, `event` é
  `{ "type", "epochId"?, "payload"? }` e `expect` traz `state`, `effects` e
  `rejected` opcional (`{ "code", "from", "event" }`).
  - Cobre 100% dos pares `(estado declarado, evento declarado)` dos dois charts:
    228 vetores (`clientPlayer`: 13 estados × 12 eventos = 156;
    `serverDelivery`: 8 estados × 9 eventos = 72), com estados compostos
    incluídos (ex.: `ready`, `producing`), `state` inicial `epochId: 0` e
    `context: {}`.
  - Pares válidos esperam transição (sem `rejected`) com estado de destino e
    efeitos ordenados (`exit`, `entry`, transição), `epochId` novo quando o
    chart marca `startsEpoch: true`; pares proibidos esperam
    `rejected.code = "INVALID_TRANSITION"`, estado de origem inalterado e
    `effects: []`.
  - Payload dos eventos é escolhido por par para exercitar guardas e `keyFrom`
    do chart (ex.: `SEEK` leva `payload.position`; `FAILED` leva
    `payload.transient: true` e, ao sair de `seeking`, `payload.position`;
    eventos do chart `serverDelivery` levam `payload.segment`). O arquivo é
    gerado deterministicamente a partir dos charts por
    `scripts/generate-vectors.mjs` (`--check` falha se divergir; não editar à
    mão).
  - Estados malformados não entram na matriz: o reducer os rejeita com
    `INVALID_STATE`, devolvendo o state de entrada inalterado (mesmo
    valor/shape) e `effects: []`. `epochId` numérico integral (`2.0`) é aceito
    e normalizado para inteiro (`2`); não-integral, negativo, NaN/Infinity,
    booleano ou string são rejeitados (ver `docs/state-engine/protocol.md`).
- `protocol.json` (Task 2.4) — lista de vetores
  `{ "id", "kind", "envelope" | "raw", "expect" }` para os envelopes `request`
  (`{channel, key, epochId, event}`), `cancel` (`{channel, epochId?}`) e
  `response` (`{event}`). Envelopes válidos esperam `{"valid": true, "value":
  <cópia normalizada>}` (epoch integral em float vira inteiro); inválidos
  esperam `{"valid": false, "code", "path"}` com os códigos estáveis
  `INVALID_ENVELOPE`, `MISSING_FIELD`, `UNKNOWN_FIELD`, `INVALID_FIELD`,
  `INVALID_JSON` ou `DUPLICATE_KEY`. Vetores com `raw` exercitam parse JSON
  estrito (malformado, chave duplicada, conteúdo extra). A serialização
  canônica é JSON compacto com chaves ordenadas recursivamente e números no
  formato ECMAScript (`Number::toString`/`JSON.stringify`, ex.: `0.000001`,
  `1e20`, `1e-7`, `1e+21`, `-0` → `0`, inteiros grandes). Vetores numéricos
  podem trazer `serialized` com a string canônica esperada (usada no lugar do
  cálculo genérico para fixar a paridade byte a byte JS↔Python).
- `scenarios` de jornada ficam em `test-harness/scenarios/`, não aqui.

## Regras de serialização

- UTF-8, JSON estrito (sem comentários, sem vírgula final), uma indentação de
  2 espaços e quebra de linha final.
- Chaves em ordem estável (ordem declarada no arquivo); números de epoch são
  inteiros `>= 0`; `payload`/`context`/`args` são objetos JSON.
- Campos opcionais são omitidos quando ausentes; `null` não substitui omissão.
- O teste cruzado compara a serialização canônica da decisão (JSON compacto
  com chaves ordenadas recursivamente) depois de normalizar os mesmos campos
  nos dois lados.
- `scripts/check-coverage.mjs` imprime
  `coverage: states=<n> transitions=<n> forbidden=<n> covered=<n> missing=0` e
  `journeys: scenarios=<n> transitions_required=<m> transitions_covered=<k> missing=0`
  (catálogo de jornadas em `test-harness/scenarios/catalog.json`).
- `version` do chart aceita apenas `1` numérico (`1.0` é aceito como `1`;
  booleano/string/não finito rejeitados); números em `keyFrom` são formatados
  como `String(number)` do ECMAScript nos dois lados.

## Códigos estáveis do lint de contrato v1

- `INVALID_CHART` — estrutura/tipo inválido, campo desconhecido ou versão
  diferente de `1` (o schema exige `const: 1`).
- `MISSING_INITIAL` — chart sem `initial` ou estado com `substates` sem
  `initial`.
- `UNKNOWN_STATE` — `initial`, `from` ou `initial` de subestado aponta para
  estado inexistente.
- `UNKNOWN_TARGET` — `target` de transição não existe no chart.
- `UNKNOWN_EVENT` — evento da transição não está em `events`.
- `UNKNOWN_CHANNEL` — efeito usa canal fora de `channels`.
- `UNKNOWN_GUARD` — transição referencia guarda não declarada em `guards`.
- `INVALID_GUARD` — guarda fora de `eq`/`ne`/`exists`/`in`, com campos
  incompatíveis ou com `eval`.
- `MISSING_EFFECT_OP` — efeito sem `op` (ou `op` vazio).
- `MISSING_EFFECT_KEY` — efeito sem `key` e canal sem `keyFrom` (ou payload
  sem o valor apontado por `keyFrom` na resolução da chave).
- `DUPLICATE_EVENT` — evento repetido em `events`.
- `DUPLICATE_TRANSITION` — mais de uma transição com mesmo `from` + `event` +
  `guard` (guarda ausente conta como a mesma chave; guardas distintas para o
  mesmo par `from`/`event` continuam válidas).
- `HIERARCHY_CYCLE` — estado com o mesmo nome de um ancestral ou grafo de
  `substates` cíclico em memória.
- `INVALID_JSON` — texto JSON malformado no parse do loader.
- `DUPLICATE_KEY` — chave repetida no objeto JSON do chart (ex.: `initial`).
- `DUPLICATE_CHART_ID` — mais de um chart com o mesmo `id` na definição.
- `UNKNOWN_CHART` — `statePath`/`state_path` consulta chart inexistente.
- `MISSING_CONTRACT_FILE` — diretório/arquivo obrigatório ausente no loader.
- Efeitos em canal com `keyFrom` (por exemplo `payload.segment` ou
  `payload.position`) omitem `key` e derivam a chave do payload do evento
  (`resolveEffectKey`/`resolve_effect_key`).

O lint completo do diretório `contract/` é rodado por
`node packages/state-engine/scripts/check-contract.mjs`.
