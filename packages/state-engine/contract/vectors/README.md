# Vetores do contrato

Vetores JSON compartilhados entre as implementações JavaScript e Python. São a
fonte única de entradas e saídas esperadas para os testes cruzados; nenhum dos
lados pode gerar o próprio vetor em tempo de teste.

## Formato por família

- `fixtures/*.json` (Task 1.1) — charts inválidos/válidos com `id` e `expect`
  (`{ "code": "...", "path": "..." }` ou lista de erros), usados pelos testes de
  validação nos dois lados.
- `reducer-matrix.json` (Tasks 1.2/1.3) — cada vetor tem os campos
  `{ "id", "chart", "state", "event", "expect" }`; `state` é
  `{ "value", "context", "epochId" }`, `event` é
  `{ "type", "epochId"?, "payload"? }` e `expect` traz `state`, `effects` e
  `rejected` opcional (`{ "code", "from", "event" }`).
- `protocol.json` (Task 2.4) — envelopes de request, cancel e response, válidos
  e inválidos, com o código estável esperado.
- `scenarios` de jornada ficam em `test-harness/scenarios/`, não aqui.

## Regras de serialização

- UTF-8, JSON estrito (sem comentários, sem vírgula final), uma indentação de
  2 espaços e quebra de linha final.
- Chaves em ordem estável (ordem declarada no arquivo); números de epoch são
  inteiros `>= 0`; `payload`/`context`/`args` são objetos JSON.
- Campos opcionais são omitidos quando ausentes; `null` não substitui omissão.
- O teste cruzado compara a serialização canônica da decisão (chaves ordenadas)
  depois de normalizar os mesmos campos nos dois lados.

## Códigos estáveis do lint de contrato v1

- `INVALID_CHART` — estrutura/tipo inválido, campo desconhecido ou versão fora
  de `1`.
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
- `MISSING_EFFECT_KEY` — efeito sem `key` e canal sem `keyFrom`.
- `DUPLICATE_EVENT` — evento repetido em `events`.

O lint completo do diretório `contract/` é rodado por
`node packages/state-engine/scripts/check-contract.mjs`.
