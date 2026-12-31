# Decisões de arquitetura e empacotamento

Registro das decisões (ADR-style) que explicam por que o motor de estados tem
duas implementações pequenas guiadas por um contrato JSON, como o pacote é
empacotado e o que foi descartado. Complementa `architecture.md`, `api.md` e
`spec/56-state-engine.md`.

## ADR-1 — Duas implementações + contrato JSON como fonte única

**Decisão.** O comportamento é definido em dados versionados em
`contract/` (`statechart.schema.json`, `protocol.schema.json`,
`charts/*.json`, `vectors/*.json`) e implementado duas vezes sem dependências
externas:

- **JS ESM** (`js/src`, pacote `@ravileal/state-engine`): definição, núcleo puro,
  protocolo, runtime cliente, cancelamento, observer e strategies.
- **Python stdlib** (`python/state_engine`, pacote `state-engine`): definição,
  núcleo puro, protocolo, single-flight, cancelamento, server bridge e
  strategies.

O contrato é a fonte única de estados, eventos, canais, guardas, transições,
efeitos e envelopes de transporte. Os mesmos vetores JSON são executados pelos
dois lados; os códigos de erro, `path` e a serialização canônica são idênticos
byte a byte.

**Por que não uma biblioteca única.**

- O cliente roda no browser (`packages/player-ui`, ESM) e o servidor roda em
  Python (`app/stream.py`, stdlib). Uma linguagem só obrigaria a embutir a outra
  no processo: subprocesso/IPC, bridge HTTP/stdio, WASM/Pyodide, binding nativo
  ou um serviço Node auxiliar.
- Qualquer uma dessas opções adiciona dependência de runtime, latência,
  superfície de falha e packaging ao módulo, contra o requisito de ser
  extraível com zero deps e testável de forma determinística (`spec/56`).
- O modelo depende de decisão síncrona e pura dentro do processo (reducer,
  epoch, cancelamento ativo) e de cancelamento real do worker no servidor
  Python; atravessar uma fronteira de linguagem no meio do caminho quebraria a
  barreira dupla e a simplicidade do single-flight.
- Duas implementações pequenas são aceitáveis porque a semântica não é
  reescrita de memória: é derivada do contrato e pinada por matriz estado ×
  evento (228 vetores), vetores de protocolo, vetores numéricos, jornadas
  espelhadas J1–J11 e loopback cruzado JS↔Python via stdio.

**Consequências.**

- Toda mudança de comportamento exige alterar `contract/` primeiro (charts,
  schemas, vetores gerados por `scripts/generate-vectors.mjs`) e depois as duas
  implementações; divergência aparece como falha de contrato/paridade.
- `contractVersion: 1` identifica a geração do contrato e do protocolo; o
  `Definition` expõe `contractVersion`/`contract_version = 1` nos dois lados.
- O custo de duplicação é contido pelo núcleo pequeno, por `check-coverage.mjs`
  (matriz 100%) e pelo `verify-isolation.sh`.

## ADR-2 — Opções descartadas

| Opção | Por que foi descartada |
|---|---|
| Uma lib Python com bridge HTTP/stdio para o browser | Latência e roundtrip por transição/efeito; processo extra no cliente; impossível garantir cancelamento ativo/epoch síncronos no browser sem duplicar estado; piora extração |
| Uma lib JS/Node para o servidor | `liveplay` é Python; exigiria Node no servidor/coordenação com ffmpeg e single-flight; processo/serviço extra e dependência de runtime |
| WASM/Pyodide | Payload/toolchain pesados no cliente e no servidor; deps de build/runtime; não elimina a necessidade de ponte de I/O e cancelamento no host |
| Geração de código a partir do JSON para JS/Python | Ferramenta extra de build, código gerado difícil de depurar; ainda seria preciso implementar runtime, epoch, cancelamento, single-flight e protocolo; contrato já garante paridade via vetores |
| Extensão nativa/bindings (C/Rust/N-API/PyO3) | Matriz de build por plataforma, ABI e empacotamento; dependência de toolchain; contra `zero deps` e extração simples |
| Biblioteca externa de FSM (ex.: XState) | Dependência de runtime, semântica própria para guardas/efeitos/epoch/cancelamento/single-flight; contrato JSON e códigos de erro deixariam de ser fonte única |
| Um único pacote poliglota (mesmo diretório com `package.json` + `pyproject.toml`) | Mistura ciclos de vida de build/publicação, testes e consumidores; dois pacotes finos sobre o mesmo `contract/` são mais extraíveis e publicáveis de forma independente |
| Guardar estado de UI/servidor no contrato dinâmico | Estado é dado de execução; o contrato descreve estados/transições, não instâncias; manter estado fora evita acoplar protocolo a runtime |

## ADR-3 — Contrato JSON, versionamento e serialização

- **Schemas + charts + vetores** em `contract/` viajam junto com o módulo na
  extração; não há leitura de arquivos do repositório do `liveplay` fora de
  `contract/`.
- **`contractVersion: 1`** cobre charts, envelopes de protocolo e códigos
  estáveis. Mudança incompatível em chart, envelope, erro ou serialização exige
  novo `contractVersion` (e decisão explícita de migração), não um bump silencioso.
- **Erros estáveis:** `StatechartError { code, path }` e
  `ProtocolError { code, path }` com ordem determinística; rejeições de reducer
  são dados (`INVALID_STATE`, `INVALID_TRANSITION`, `STALE_EPOCH`), nunca
  exceções silenciosas.
- **Serialização canônica:** JSON compacto, chaves ordenadas recursivamente,
  UTF-8 sem escape ASCII, números formatados como `Number::toString` do
  ECMAScript nos dois lados. Vetores numéricos (incluindo `0.000001`, `1e-7`,
  `1e+21`, `-0`, inteiros grandes) pinam paridade byte a byte.
- **Por que vetores e não só testes unitários:** os mesmos JSONs são a prova
  cruzada de que duas implementações independentes concordam em estado, efeitos
  e rejeições; `generate-vectors.mjs --check` garante que a matriz commitada é
  reproduzível a partir dos charts.
- **Jornadas e cobertura:** `test-harness/scenarios/catalog.json` liga J1–J11 a
  transições críticas derivadas dos charts; `check-coverage.mjs` falha se uma
  transição crítica ou evidência de passo/asserção sumir. J11 (prefetch) usa
  charts mínimos de teste e não tem path na produção v1 (capacidade genérica);
  fica fora da cobertura de produção até uma decisão futura de incluí-lo no
  contrato v1.

## ADR-4 — Fronteiras de camadas e dono único da decisão

- **Definição (camada 1):** validação, loader, `statePath`/`state_path` e
  `StatechartError` são o único lugar que decide se um chart é válido e quais
  são seus metadados. `loadDefinition`/`load_definition` é a única leitura de
  arquivo do módulo.
- **Núcleo puro (camada 2):** reducer e helpers de epoch são o único lugar que
  decide transição, guardas, ordem `exit`/`entry`/transição, incremento de epoch
  e efeitos. Não faz I/O nem muta entrada; retorna `Decision` com rejeição
  explícita. `transition.js`/lógica equivalente interna é detalhe do núcleo, não
  API pública.
- **Protocolo (camada 3b):** validação/parse/serialização de envelopes é o
  único lugar que decide formato de fio e códigos de protocolo; runtime e
  server bridge consomem esse contrato, não reimplementam JSON.
- **Ponte cliente (camada 3):** runtime, observer e registry de cancelamento são
  o único lugar que decide fila serializada, notificação, aborto por canal e
  tratamento de `op: "cancel"`/`DISPOSE`/`ENDED`; nunca decidem transição.
- **Ponte servidor (camada 4):** single-flight, waiters, cancelamento de worker
  e emissão condicionada a key/epoch atuais são o único lugar que decide
  compartilhamento de trabalho; o chart `serverDelivery` continua dono da
  transição.
- **Consumo (camada 5):** strategies só descrevem `view`/`intents`; não chamam
  reducer nem decidem transição; caminho desconhecido é erro explícito.

## ADR-5 — Empacotamento, API congelada e extração

- **JS:** `js/package.json` declara `name: "@ravileal/state-engine"`,
  `version: "0.1.0"`, `type: "module"`, `exports: { ".": "./src/index.js" }`,
  `contractVersion: 1`, `engines.node >= 18` e **nenhuma** dependência
  (`dependencies`/`devDependencies`/`peerDependencies` ausentes). O entrypoint
  `src/index.js` usa exports nomeados explícitos; não há `export default` nem
  barrel interno.
- **Python:** `python/pyproject.toml` declara `state-engine` `0.1.0`,
  `requires-python >= 3.12`, `dependencies = []`, pacote `state_engine` e
  `tool.state-engine.contractVersion = 1`. `setuptools>=61` aparece só em
  `[build-system]` (build-only); o runtime é stdlib. `__init__.py` define
  `__all__` explícito; submódulos são internos.
- **API congelada:** a superfície pública é exatamente o conjunto listado em
  `api.md`, no `README.md` e ratificado abaixo; testes de API pública comparam o
  conjunto exato de exports e documentos, e um import em processo limpo (cwd
  fora do repositório, `node -e` com `import` dinâmico e `PYTHONPATH` para
  Python) confirma que o pacote funciona extraído. Qualquer símbolo novo entra
  junto com `api.md`, `README.md`, `decisions.md` e os dois testes de API.

### API pública congelada ratificada (`contractVersion: 1`)

A revisão da Task 4.1 encontrou um achado Important de expansão não aprovada da
superfície (o brief enumerava 10 funções JS e "Python equivalentes", enquanto o
commit congelava 26 exports JS e 36 símbolos Python). **Ruling do controller:
ratificar a superfície expandida sob `contractVersion: 1`; não podar.** A
superfície aprovada é exatamente a lista abaixo, agrupada por camada.

- **Definição (camada 1):**
  - JS: `validateStatechart`, `createDefinition`, `loadDefinition`, `statePath`, `StatechartError`.
  - Python: `validate_statechart`, `create_definition`, `load_definition`, `state_path`, `Definition`, `StatechartError`.
- **Núcleo puro (camada 2):**
  - JS: `createInitialState`, `createReducer`, `bumpEpoch`, `isCurrentEpoch`.
  - Python: `initial_state`, `create_reducer`, `bump_epoch`, `is_current_epoch`.
- **Ponte cliente (camada 3) e cancelamento:**
  - JS: `createObserver`, `createRuntime`, `createCancellationRegistry`.
  - Python: `CancellationRegistry`, `CancellationToken`, `create_cancellation_registry`.
- **Protocolo de transporte (camada 3b):**
  - JS: `ProtocolError`, `validateRequest`, `validateCancel`, `validateResponse`, `parseRequest`, `parseCancel`, `parseResponse`, `serializeRequest`, `serializeCancel`, `serializeResponse`.
  - Python: `ProtocolError`, `validate_request`, `validate_cancel`, `validate_response`, `parse_request`, `parse_cancel`, `parse_response`, `serialize_request`, `serialize_cancel`, `serialize_response`.
- **Ponte servidor, single-flight e cancelamento de trabalho (camada 4):**
  - Python: `SingleFlight`, `Ticket`, `SingleFlightCancelled`, `SingleFlightClosed`, `create_single_flight`, `ServerBridge`, `create_server_bridge`.
  - JS: sem equivalente nesta camada (o servidor do liveplay é Python).
- **Consumo por strategy (camada 5):**
  - JS: `createStrategies`, `StrategyNotFound`, `playerStrategies`, `serverStrategies`.
  - Python: `create_strategies`, `Strategy`, `Strategies`, `StrategyNotFound`, `player_strategies`, `server_strategies`.

**Motivo da ratificação.** As cinco camadas são APIs públicas documentadas
(`api.md`, `protocol.md`, `runtime-and-bridge.md`, `architecture.md`) e são
necessárias às integrações das ondas 5 (servidor) e 6 (cliente): protocolo
canônico compartilhado, loader/erros, strategies de referência e as pontes de
runtime/servidor/single-flight/cancelamento. Deep imports de
`js/src/*.js`/`python/state_engine/*.py` devem permanecer internos; congelar
apenas um subconjunto obrigaria consumidores a importar módulos internos ou
duplicar protocolo/serialização/erros, quebrando o dono único da decisão. A
expansão é explícita (sem `export default`, sem barrels internos,
`__all__` fechado) e continua pinada por allowlists exatas nos dois testes de
API pública.

**Por que o brief era representativo e não exaustivo.** A linha de Interfaces
da Task 4.1 listava os 10 nomes JS principais como representantes das camadas
("JS `validateStatechart`, ..., `createStrategies`; Python equivalentes"):
não enumerava protocolo, loader/erros, strategies de referência nem as classes
de cancelamento/single-flight/servidor Python (que não têm equivalente JS).
A leitura literal como lista exaustiva deixaria as ondas 5/6 sem via pública
para essas camadas; a ratificação registra a interpretação aprovada sem mudar
exports nem allowlists.

**Consequência de contrato.** Sob `contractVersion: 1`, a lista exata de 26
exports JS e 36 símbolos Python acima (com `__all__` e superfícies em
`api.md`/`README.md`) é a superfície pública congelada; qualquer adição exige
atualizar `api.md`, `README.md`, esta seção e os dois testes de API, e remoção
ou renomeação é mudança incompatível que exige novo `contractVersion`/maior
versão. Consumidores importam somente a entrada do pacote; submódulos
permanecem detalhe interno.
- **Versão:** ambos os pacotes começam em `0.1.0` (pré-1.0, API ainda em
  endurecimento na Onda 4) e `contractVersion: 1`. Não há publicação, tag,
  release ou workflow de publish neste módulo; release/deploy do liveplay é
  somente pela pipeline do hub com ok explícito do operador.
- **Extração:** `contract/`, `js/` e `python/` são autocontidos; copiá-los para
  outro repositório preserva imports, testes, contrato e loaders. `test-harness/`
  e `scripts/` são de teste/verificação e não são importados pela produção.
  `verify-isolation.sh` varre imports/paths proibidos (`app.*`,
  `packages/player-ui`, `test/`, caminhos absolutos, `liveplay`),
  relógio/random/timers, valida metadados sem dependências externas
  (`forbidden dependency`) e roda a suíte numa cópia temporária fora do
  repositório com ambiente sanitizado, reprovando escrita no repo
  (`forbidden repo write`). Passo a passo em `docs/state-engine/extraction.md`.
- **Docs:** português para prosa e decisões; identificadores, eventos, efeitos,
  flags e nomes de testes em inglês. `docs/state-engine/api.md` é o contrato de
  assinaturas/erros/garantias; `architecture.md`, `protocol.md`,
  `runtime-and-bridge.md`, `testing.md` e `journeys.md` detalham o restante.

## ADR-6 — Consequências e riscos aceitos

- Duas implementações exigem disciplina de contrato; mitigado por vetores
  cruzados, matriz 100%, jornadas espelhadas, loopback JS↔Python e testes de
  API/packaging.
- O loader lê arquivos do contrato (`loadDefinition`/`load_definition`), mas o
  núcleo puro permanece sem I/O; `verify-isolation.sh` não acusa o loader porque
  ele só lê JSON do contrato e não conhece o repositório do `liveplay`.
- `state-engine` ainda não é publicado; consumidores usam cópia/path até decisão
  explícita de release. Se no futuro uma lib única for necessária, a decisão
  deve revisitar esta ADR com números de custo/packaging e manter o contrato
  JSON como fonte de verdade.
