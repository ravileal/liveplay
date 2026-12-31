# Protocolo v1 — charts, eventos, efeitos e decisões

Contrato declarativo compartilhado entre JavaScript e Python. Os arquivos de
referência ficam em `packages/state-engine/contract/`:

- `statechart.schema.json` — schema JSON (draft 2020-12) do chart;
- `protocol.schema.json` — schema JSON dos objetos de protocolo;
- `charts/client-player.json` — chart `clientPlayer` v1;
- `charts/server-delivery.json` — chart `serverDelivery` v1;
- `vectors/` — vetores compartilhados; formato em `vectors/README.md`.

Lint determinístico do contrato:

```bash
node packages/state-engine/scripts/check-contract.mjs
# contrato válido: contract: ok charts=2 schemas=2 vectors=12
# inválido:        contract: FAIL <CODE> <path> (<file>)
```

## Chart (`statechart` v1)

Objeto JSON com chaves conhecidas apenas (`additionalProperties: false`):

| Campo | Tipo | Regra |
|---|---|---|
| `id` | string | não vazio, único entre charts |
| `version` | número | exatamente `1` (`const: 1`; `1` e `1.0` são aceitos como o mesmo número `1`; booleano, string, não finito e qualquer outro número — inclusive inteiro gigante — é rejeitado) |
| `initial` | string | caminho de estado existente |
| `events` | array de strings | nomes não vazios, únicos, pelo menos 1 |
| `channels` | objeto | nome do canal → `{}` ou `{ "keyFrom": "payload.<campo>" }` |
| `guards` | objeto (opcional) | nome da guarda → definição de guarda |
| `states` | objeto | pelo menos 1 estado; chaves são nomes de estado |
| `transitions` | array | pelo menos 1 transição |

Estado:

| Campo | Tipo | Regra |
|---|---|---|
| `initial` | string | obrigatório quando há `substates` e deve apontar para um subestado |
| `history` | booleano | opcional |
| `entry` | array de efeitos declarativos | opcional |
| `exit` | array de efeitos declarativos | opcional |
| `substates` | objeto de estados | opcional, não vazio; caminhos viram `pai.filho` |

Transição:

| Campo | Tipo | Regra |
|---|---|---|
| `from` | string | caminho de estado existente |
| `event` | string | precisa estar em `events` |
| `guard` | string | opcional; precisa existir em `guards` |
| `target` | string | caminho de estado existente |
| `startsEpoch` | booleano | opcional; `true` incrementa `epochId` na transição |
| `effects` | array de efeitos declarativos | opcional |

Efeito declarativo (dentro de `entry`/`exit`/`effects`):

```json
{ "op": "send-seek-demand", "channel": "seek", "key": "position:42", "args": {} }
```

- `op`: string não vazia (obrigatória);
- `channel`: string não vazia e declarada em `channels` (obrigatória);
- `key`: string não vazia; pode ser omitida somente quando o canal tem
  `keyFrom` (a chave é derivada do payload do evento);
- `args`: objeto JSON opcional.

Canal:

```json
{ "seek": { "keyFrom": "payload.position" } }
```

`keyFrom` segue o padrão `^payload(\.[A-Za-z0-9_]+)+$` e aponta um caminho
dentro do payload do evento que originou o efeito. Na resolução da chave
(`resolveEffectKey` em JS, `resolve_effect_key` em Python), o valor do payload
precisa ser string não vazia ou número finito e vira string; caso contrário o
erro é `MISSING_EFFECT_KEY` com `path = "key"`. Números finitos usam a
formatação canônica de `String(number)` do ECMAScript nos dois lados
(`1.0` → `"1"`, `1e-5` → `"0.00001"`, `1e-7` → `"1e-7"`, `1e21` → `"1e+21"`,
inteiros acima de `2^53` arredondam como `Number`).

Guarda:

| `op` | Campos obrigatórios | Campos proibidos |
|---|---|---|
| `eq` | `path`, `value` | `values` |
| `ne` | `path`, `value` | `values` |
| `exists` | `path` | `value`, `values` |
| `in` | `path`, `values` (array) | `value` |

`path` é string não vazia. Guardas v1 são declarativas; não existe `eval`.

### Charts de referência

**`clientPlayer`** (`charts/client-player.json`):

- `initial: "idle"`; estados de topo `idle`, `loading`, `ready`, `seeking`,
  `stalled`, `ended`, `error`.
- Subestados: `loading.{manifest,buffering}` (inicial `manifest`),
  `ready.{playing,paused}` (inicial `playing`),
  `seeking.{requesting,waiting}` (inicial `requesting`).
- Eventos: `LOAD`, `MANIFEST_READY`, `PLAY`, `PAUSE`, `SEEK`,
  `SEGMENT_PENDING`, `SEGMENT_READY`, `BUFFER_EMPTY`, `BUFFER_READY`, `FAILED`,
  `ENDED`, `DISPOSE`.
- Canais: `manifest`, `seek` (`keyFrom: payload.position`), `playback`,
  `prefetch` (`keyFrom: payload.segment`), `session`.
- Guardas: `hasSeekTarget` (`exists payload.position`), `isTransientFailure`
  (`eq payload.transient true`), `isTerminalFailure`
  (`ne payload.transient true`).
- Transições de nova intenção com `startsEpoch: true`: `LOAD` (de `idle`,
  `ended`, `error`), `SEEK` (de `ready`, `seeking`, `stalled`, guarda
  `hasSeekTarget`). `SEEK` cancela o canal `seek`, emite
  `send-seek-demand` nesse canal e atualiza o canal `playback`. `DISPOSE` leva a
  `idle` com efeito `stop-session` no canal `session`.
- `entry`/`exit` de `loading`, `stalled`, `ended`, `error` e `seeking` mantêm os
  efeitos declarados de carregamento e cancelamento correspondentes.

**`serverDelivery`** (`charts/server-delivery.json`):

- `initial: "idle"`; estados `idle`, `checking`, `producing`, `serving`,
  `cancelled`, `failed`; subestados `producing.{running,throttled}` (inicial
  `running`).
- Eventos: `REQUEST`, `CHECK_READY`, `CHECK_MISSING`, `THROTTLE_PAUSE`,
  `THROTTLE_RESUME`, `SEGMENT_READY`, `CANCEL`, `FAIL`, `RESET`.
- Canais: `check`, `produce`, `serve`, todos com `keyFrom: payload.segment`.
- Sem guardas declaradas (`guards: {}`).
- `REQUEST` em qualquer estado leva a `checking` com `startsEpoch: true` e
  efeito `check-segment` (canal `check`); `CHECK_READY` → `serving` com
  `serve-segment`; `CHECK_MISSING` → `producing` com `produce-segment`;
  `THROTTLE_PAUSE`/`THROTTLE_RESUME` alternam `producing.throttled`/`producing.running`
  com `pause-worker`/`resume-worker`; `SEGMENT_READY` → `serving`;
  `CANCEL` → `cancelled` com `cancel-worker`; `FAIL` → `failed`; `RESET` → `idle`.
- `exit` de `checking`, `producing` e `serving` cancela o canal correspondente.

## Objetos de protocolo

Definidos em `contract/protocol.schema.json` (`$defs`):

### State

```json
{ "value": "ready.playing", "context": {}, "epochId": 1 }
```

- `value`: caminho de estado não vazio;
- `context`: objeto JSON;
- `epochId`: inteiro `>= 0`; o estado inicial do chart nasce com `epochId = 0`.

### Event

```json
{ "type": "SEEK", "epochId": 1, "payload": { "position": 42 } }
```

- `type`: string não vazia (obrigatória);
- `epochId`: inteiro `>= 0` opcional; respostas assíncronas carregam o
  `epochId` do efeito que as originou;
- `payload`: objeto JSON opcional.

### Effect

```json
{ "op": "send-seek-demand", "channel": "seek", "key": "42", "args": {}, "epochId": 1 }
```

- `op`, `channel`, `args`, `epochId` são obrigatórios no schema; `key` é uma
  string não vazia quando presente;
- todo efeito emitido tem `channel` e `key` resolvidos (explícita ou derivada de
  `keyFrom`), além do `epochId` corrente;
- `op` é interpretado por um registry injetado no runtime/bridge; o reducer
  nunca executa I/O.

### Decision e Rejected

```json
{
  "state": { "value": "seeking.requesting", "context": {}, "epochId": 1 },
  "effects": [
    { "op": "send-seek-demand", "channel": "seek", "key": "42", "args": {}, "epochId": 1 }
  ]
}
```

```json
{
  "state": { "value": "seeking.requesting", "context": {}, "epochId": 1 },
  "effects": [],
  "rejected": {
    "code": "STALE_EPOCH",
    "from": "seeking.requesting",
    "event": { "type": "SEGMENT_READY", "epochId": 0, "payload": {} }
  }
}
```

- `Decision` exige `state` e `effects` (array); `rejected` é opcional.
- `Rejected` exige `code`, `from` (caminho do estado de origem) e `event` (o
  objeto `Event` completo, conforme `protocol.schema.json`).
- Em rejeição, `state` é o estado de origem inalterado e `effects` é vazio.

### Envelopes de transporte (`RequestEnvelope`, `CancelEnvelope`, `ResponseEnvelope`)

Definidos no mesmo `protocol.schema.json` e usados pelo runtime cliente e pela
ponte servidor:

```json
{ "channel": "seek", "key": "42", "epochId": 2, "event": { "type": "send-seek-demand", "payload": { "position": 42 } } }
{ "channel": "seek", "epochId": 2 }
{ "event": { "type": "SEGMENT_READY", "epochId": 2, "payload": { "position": 42 } } }
```

- `request`: exige `channel`/`key` strings não vazias, `epochId` inteiro `>= 0`
  e `event` no formato `Event`; nenhum campo extra.
- `cancel`: exige `channel` string não vazia e aceita `epochId` inteiro `>= 0`
  opcional; nenhum campo extra (em particular, não aceita `key`).
- `response`: exige apenas `event` no formato `Event`.
- Validação, parse e serialização vivem em `js/src/protocol.js` e
  `python/state_engine/protocol.py`: `validateRequest/Cancel/Response`,
  `parseRequest/Cancel/Response`, `serializeRequest/Cancel/Response` e
  equivalentes Python; erros são `ProtocolError { code, path, message }`.
- Códigos estáveis: `INVALID_ENVELOPE`, `MISSING_FIELD`, `UNKNOWN_FIELD`,
  `INVALID_FIELD`, `INVALID_JSON` e `DUPLICATE_KEY`. `path` aponta o campo
  (`channel`, `epochId`, `event.type`, `event.payload`, ...) e `$` para o
  envelope/JSON inválido.
- `parse` usa JSON estrito (rejeita JSON malformado, conteúdo extra e chave
  duplicada); `serialize` valida e emite JSON compacto canônico (chaves
  ordenadas recursivamente, UTF-8) para paridade JS↔Python byte a byte.
  Números em `payload` seguem `Number::toString`/`JSON.stringify` do
  ECMAScript nos dois lados: `0.000001` → `0.000001`, `1e20` →
  `100000000000000000000`, `1e-7` → `1e-7`, `1e21` → `1e+21`, `-0` → `0`,
  inteiros grandes arredondam como `double`; o Python reutiliza `_format_number`
  de `definition.py`. `parse(serialize(x))` preserva todos os campos
  normalizados (com `-0` normalizado a `0` no JSON).
- Vetores: `contract/vectors/protocol.json` (válidos e inválidos para os três
  envelopes, incluindo JSON cru inválido/duplicado), executados pelos testes
  `contract-protocol.test.mjs` e `test_contract_protocol.py` com comparação
  cruzada JS↔Python. Detalhes de fluxo/cancelamento/single-flight em
  `docs/state-engine/runtime-and-bridge.md`.

## Rejeições

Códigos de rejeição da decisão do reducer:

| Código | Quando | Estado | Efeitos |
|---|---|---|---|
| `INVALID_STATE` | estado malformado: não-objeto, `value` vazio/não-string, `context` não-objeto ou `epochId` inválido (não numérico integral `>= 0`, negativo, NaN/Infinity ou booleano) | copiado inalterado (mesmo valor/shape) | nenhum |
| `INVALID_TRANSITION` | evento sem transição válida no estado atual (evento não permitido, guarda falsa ou evento inválido) | inalterado | nenhum |
| `STALE_EPOCH` | evento assíncrono com `epochId` diferente do `state.epochId` | inalterado | nenhum |

- Ordem das guardas de entrada: `INVALID_STATE` primeiro (estado malformado
  nunca é mascarado por `STALE_EPOCH`/transição), depois `STALE_EPOCH`, antes
  de qualquer resolução de transição, guarda ou efeito.
- Eventos de intenção sem `epochId` não são respostas assíncronas: não passam
  pela checagem de epoch e seguem a resolução normal de transições.
- `STALE_EPOCH` é verificado antes de qualquer transição ou geração de efeito
  (dupla barreira com o cancelamento ativo do runtime/bridge).
- Evento malformado/transição proibida nunca derruba o motor: devolve
  `Decision` com `rejected` estável, sem mudança silenciosa de estado.
- Estado rejeitado com `INVALID_STATE` volta com o mesmo valor/shape da entrada
  (cópia profunda para objeto/lista; primitivos como `null`, string ou número
  voltam como o mesmo valor). `epochId` aceita número integral `>= 0`,
  normalizado para inteiro (`2.0` → `2`), em JS e Python.

### Semântica do reducer v1

- Estado sempre `{ value, context, epochId }` com `value` em caminho pontuado;
  `createInitialState`/`initial_state` resolvem o `initial` do chart até a
  folha (ex.: `loading` → `loading.manifest`) com `context: {}` e `epochId: 0`.
- `epochId` é numérico integral `>= 0` nas duas linguagens: `2.0` é aceito e
  normalizado para `2`; não-integral, negativo, NaN/Infinity, booleano ou
  string são rejeitados (`INVALID_STATE` no estado; `STALE_EPOCH` no evento).
- Ordem das guardas de entrada: `INVALID_STATE` é verificado primeiro, depois
  `STALE_EPOCH` antes de qualquer resolução de transição, guarda ou efeito.
  `epochId` presente no evento precisa ser igual ao do estado; ausente é evento
  de intenção e segue normalmente.
- Resolução de transição: parte do caminho exato do estado e sobe para os
  ancestrais (path exato tem precedência sobre o pai); no primeiro nível com
  transições para o evento, vence a primeira na ordem declarada cuja guarda
  passa. Evento desconhecido/malformado, guarda falsa ou ausência de transição
  rejeita `INVALID_TRANSITION`.
- `target` composto resolve pelo `initial` até a folha. Efeitos saem na ordem:
  `exit` do estado mais interno ao mais externo até o ancestral comum
  (exclusivo), depois `entry` do mais externo ao mais interno abaixo do
  ancestral comum, depois `effects` da transição; cada lista preserva a ordem
  declarada. Transição para o mesmo estado não sai nem reentra nele.
- `startsEpoch: true` incrementa `epochId` (`bumpEpoch`/`bump_epoch`) antes de
  montar efeitos; todos os efeitos da decisão carregam o `epochId` novo. Todo
  efeito tem `op`, `channel`, `key` (explícita ou derivada por `keyFrom` do
  payload do evento), `args` e `epochId`.
- Guardas `eq`/`ne`/`exists`/`in` resolvem `path` contra
  `{ type, epochId?, payload, context }` (`payload.*` e `context.*`); `exists`
  exige caminho presente e valor não nulo; `eq` com caminho ausente é falso e
  `ne` com caminho ausente é verdadeiro. Igualdade é estrutural em JSON e não
  confunde booleano com número.
- Evento malformado, payload sem o campo exigido por `keyFrom` ou alvo inválido
  não lançam exceção: a transição é rejeitada atomicamente com
  `INVALID_TRANSITION`, estado copiado inalterado e `effects: []`.
  `Decision.state` é sempre cópia profunda e a entrada nunca é mutada.

Códigos estáveis da validação de chart v1 (`lintStatechart`/`lint_statechart`,
reportados como `StatechartError { code, path, message }` e `{ code, path }` na
lista de lint):

| Código | Causa |
|---|---|
| `INVALID_CHART` | estrutura/tipo inválido, campo desconhecido ou `version` diferente do número `1` (`1`/`1.0` aceitos; booleano/string/não finito/outro número, inclusive inteiro gigante, rejeitados) |
| `MISSING_INITIAL` | chart sem `initial` ou estado com `substates` sem `initial` |
| `UNKNOWN_STATE` | `initial`, `from` ou `initial` de subestado aponta estado inexistente |
| `UNKNOWN_TARGET` | `target` de transição não existe no chart |
| `UNKNOWN_EVENT` | evento da transição não está em `events` |
| `UNKNOWN_CHANNEL` | efeito usa canal fora de `channels` |
| `UNKNOWN_GUARD` | transição referencia guarda não declarada em `guards` |
| `INVALID_GUARD` | guarda fora de `eq`/`ne`/`exists`/`in`, com campos incompatíveis ou com `eval` |
| `MISSING_EFFECT_OP` | efeito sem `op` (ou `op` vazio) |
| `MISSING_EFFECT_KEY` | efeito sem `key` e canal sem `keyFrom` (ou chave não derivável na resolução) |
| `DUPLICATE_EVENT` | evento repetido em `events` |
| `DUPLICATE_TRANSITION` | mais de uma transição com mesmo `from` + `event` + `guard` (guarda ausente conta como a mesma chave; guardas distintas para o mesmo par continuam válidas) |
| `HIERARCHY_CYCLE` | estado com nome de ancestral ou `substates` cíclico em memória |
| `INVALID_JSON` | JSON malformado no parse do loader |
| `DUPLICATE_KEY` | chave repetida no objeto JSON (ex.: `initial`) |
| `DUPLICATE_CHART_ID` | chart com `id` repetido em `createDefinition`/`load_definition` |
| `UNKNOWN_CHART` | `statePath`/`state_path` em chart inexistente |
| `MISSING_CONTRACT_FILE` | diretório `charts`/arquivo ausente no loader |

Definição carregada (`Definition`): `createDefinition({ charts, guards })` em JS e
`create_definition(charts, guards=None)`/`load_definition(contract_dir)` em Python
validam os charts (mapa ou lista; `guards` compartilhadas opcionais são mescladas
ao `guards` de cada chart, sem mutar a entrada) e expõem `charts` indexado por
`id`, `guards` e `contractVersion`/`contract_version = 1` (objeto congelado em
JS; dataclass frozen em Python). `statePath(def, chartId, path)` e
`state_path(definition, chart_id, path)` resolvem um caminho pontuado e devolvem
`{ chartId/chart_id, path, state, parent, initial, children }`, ou lançam
`UNKNOWN_CHART`/`UNKNOWN_STATE`. `loadDefinition`/`load_definition` só leem
`<contract_dir>/charts/*.json`; parse usa `parseStatechartJson`/`parse_chart_json`
(estrito: JSON inválido → `INVALID_JSON` em `$`, chave repetida → `DUPLICATE_KEY`).

Núcleo puro (Task 1.2): `createReducer(definition, chartId?)`/`create_reducer(definition, chart_id=None)`
devolvem o reducer `(state, event) => Decision`; sem `chartId` o chart é
inferido pelo estado (e desempatado por evento declarado/transição aplicável).
`createInitialState`/`initial_state`, `bumpEpoch`/`bump_epoch` e
`isCurrentEpoch`/`is_current_epoch` completam a API. O reducer é puro e
síncrono: não acessa relógio, random, timer, rede ou arquivo; o vetor de
referência `contract/vectors/reducer-matrix.json` cobre 100% dos pares
estado × evento dos dois charts (228 vetores: 156 `clientPlayer`, 72
`serverDelivery`).

Códigos adicionais do lint do diretório de contrato
(`scripts/check-contract.mjs`): `MISSING_CONTRACT_FILE`, `INVALID_SCHEMA`,
`INVALID_JSON`, `DUPLICATE_CHART_ID`, `MISSING_CHART_ID` e `INVALID_ARGUMENT`
(uso incorreto de `--contract-dir`).

## Cobertura e proveniência dos vetores

A matriz `contract/vectors/reducer-matrix.json` é gerada de forma determinística
a partir dos charts por `scripts/generate-vectors.mjs`:

```bash
node packages/state-engine/scripts/generate-vectors.mjs          # regenera a matriz
node packages/state-engine/scripts/generate-vectors.mjs --check  # falha se a matriz commitada divergir
node packages/state-engine/scripts/check-coverage.mjs            # cobertura + validação da matriz
```

O gerador percorre cada chart em ordem estável (`id` do chart, estados em
pré-ordem, eventos na ordem declarada), monta o payload determinístico a partir
das guardas e canais `keyFrom` do chart (valores de amostra fixos em
`SAMPLE_PAYLOAD_VALUES`, com caminhos multi-segmento montados como objetos
aninhados) e calcula `expect` com o reducer JS puro. A resolução de
transição/guardas/alvo/ordem `exit`/`entry` é a mesma função pura interna
`js/src/transition.js` importada pelo reducer e pelo gerador; um teste de
consistência compara `resolveTransition` contra o reducer nos 228 pares estado
× evento. O gerador não usa relógio, `random` nem rede. `check-coverage.mjs` recalcula a matriz esperada e
compara cada vetor commitado, então qualquer vetor ausente, extra, duplicado ou
divergente do chart falha o comando. A linha estável de saída é:

```text
coverage: states=<n> transitions=<n> forbidden=<n> covered=<n> missing=0
```

- `states`: total de estados declarados nos dois charts, incluindo compostos
  (`21`);
- `transitions`: pares estado × evento cobertos com transição válida (`95`);
- `forbidden`: pares cobertos rejeitados explicitamente (`133`);
- `covered`: total de vetores válidos que casam com a matriz derivada (`228` =
  `transitions + forbidden`);
- `missing`: pares estado × evento esperados sem vetor válido (`0` no gate).

Os testes de contrato JS e Python também comparam a serialização canônica da
`Decision` (JSON compacto com chaves ordenadas recursivamente) entre as duas
implementações para os 228 vetores, além de validarem cada decisão contra o
`expect` do vetor.

## Serialização JSON

Regras compartilhadas mais em `contract/vectors/README.md`:

- UTF-8, JSON estrito (sem comentários, sem vírgula final);
- indentação de 2 espaços e quebra de linha final nos arquivos do contrato;
- chaves em ordem estável (ordem declarada no arquivo);
- `epochId` é inteiro `>= 0`; `payload`, `context` e `args` são objetos JSON;
- campos opcionais são omitidos quando ausentes; `null` não substitui omissão;
- na comparação cruzada JS ↔ Python, a decisão é serializada de forma canônica
  (JSON compacto, chaves ordenadas recursivamente, números no formato
  ECMAScript) depois de normalizar os mesmos campos nos dois lados;
- vetores são a fonte única de entradas e saídas esperadas; nenhum lado gera o
  próprio vetor em tempo de teste. Famílias: `fixtures/*.json` (task 1.1),
  `reducer-matrix.json` (tasks 1.2/1.3) e `protocol.json` (task 2.4, envelopes
  request/cancel/response).
