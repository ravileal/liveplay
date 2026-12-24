# 47 — seek além do trecho produzido (demanda de produção no throttle)

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Problema medido

Com o throttle do item 5 ligado, o ffmpeg é parado com `SIGSTOP` quando o
buffer produzido fica `HLS_THROTTLE_AHEAD` (30) segmentos à frente do último
segmento pedido pelo cliente. Quando o viewer arrasta a barra ou aperta
`ArrowRight` para um ponto muito à frente do prefixo já produzido:

1. o `<video>` clampa `currentTime` no fim do range *seekable* (fronteira de
   produção), porque hls.js não conhece segmentos que ainda não existem;
2. o teste de navegador com o fixture (`skip_fixture.js`, fronteira 30
   segmentos, clique em 40 % de 1422 s) mostra que hls.js **não pede nenhum
   segmento novo** nesse seek clampado — só recarrega `index.m3u8`;
3. sem `hls_path` de segmento novo, `requested_segment` não muda; o throttle
   continua parado (`SIGSTOP`) e a fronteira nunca avança;
4. o `seekguard` espera a produção cobrir o alvo, a fronteira fica congelada e
   após `STALL_MS` (20 s) o alvo de um seek comum expira: o playhead fica
   preso no ponto já carregado e não avança mais.

Log de produção (`anime2-player`, ep. 7 do Dragon Ball Z, 18:29): pausa em
`30 segments ahead` (produzido ~44, pedido ~13); depois disso só `index.m3u8`
e nenhum segmento novo.

O `seekguard` já funciona quando a fronteira avança (o fixture gradual ou em
salto chegou ao alvo em `568.8 s`); falta o servidor saber que o viewer quer
mais produção à frente.

## Contrato

### Backend — `app/stream.py` (dono único da decisão continua `_update_throttle_locked`)

- Constante canônica `HLS_SEGMENT_SECONDS = 4.0`, usada também no argv do
  ffmpeg (`-hls_time`) e na conversão segundos → índice de segmento.
- Novo método do `StreamEngine`:
  ```python
  def hls_seek_demand(self, hash_str: str, file_index: int, seconds) -> bool
  ```
  - valida `seconds`: número finito `>= 0`; inválido (`TypeError`,
    `ValueError`, `NaN`, `inf`, negativo) levanta `ValueError`;
  - deriva `target = int(seconds // HLS_SEGMENT_SECONDS)`;
  - com `_lock` segurado, se existir entrada viva em `self._hls` para
    `(hash, index)`: atualiza `entry.last_access = time.monotonic()`, define
    `entry.requested_segment = target` (valor **exato** do alvo, não `max`: um
    seek para trás cancela a produção antecipada), chama o dono único
    `self._update_throttle_locked(key, entry)` e devolve `True`;
  - sem sessão registrada devolve `False` sem criar sessão nem sinalizar;
  - não altera playlist, argv, segmentador de legenda nem toca em
    `_update_throttle_locked`/`hls_path`.

### Backend — `app/main.py` (rotas de demanda)

- `POST /api/torrents/{hash}/{index}/hls/seek`
  - body JSON `{"seconds": <number >= 0>}`; resposta `200 {"ok": true}`;
  - `400 {"error":"invalid json"}` / `{"error":"invalid seconds"}` para body
    inválido; token gate igual às demais rotas `/api/*`;
  - chama `ENGINE.hls_seek_demand(hash, index, seconds)`; sem sessão viva é
    no-op idempotente (`200 {"ok": true}`).
- `POST /api/local/hls/seek?ref=…`
  - mesmo body/resposta;
  - ref validado como `POST /api/local/translate`/`DELETE /api/local/hls`
    (`400 ref required`, `400 invalid ref`, `403 outside_library`,
    `404 not_found`), resolve o `key` com `_local_source(ref)` e chama
    `ENGINE.hls_seek_demand(key, 0, seconds)`.
- Nenhum outro ponto de decisão de throttle nasce: as rotas só alimentam
  `hls_seek_demand`.

### Player — `packages/player-ui/src/engine.js`

- O `seekTo` continua mandando o alvo absoluto para o `seekguard` como hoje.
- Quando o alvo (`next`) está além da fronteira produzida (`producedFrontier()`,
  com folga de 0,25 s; ou quando ainda não há fronteira), o engine avisa o
  servidor por `POST` no caminho da sessão:
  - local: `/api/local/hls/seek?ref=<ref>`;
  - torrent: `/api/torrents/<hash>/<index>/hls/seek`;
  - body `{"seconds": next}` via `api.post(...)` (token/baseUrl já aplicados),
    falha ignorada (best effort, nunca derruba o player).
- Enquanto o `seekguard` responder `wait` (alvo ainda à frente da produção), a
  demanda é reenviada no máximo uma vez a cada 2 s (`SEEK_DEMAND_MS = 2000`),
  para cobrir sessão ainda não registrada / restart / request perdido.
- `seekBy`, clique/arraste na barra, capítulos e pill de abertura passam todos
  por `seekTo` e ganham a demanda sem caminho paralelo.
- Sem mudança de UI, texto, CSS ou teclas; `dist/` reconstruído com
  `ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild`.

## Estados e transições (antes/durante/depois, asserção dupla)

| # | Transição | Antes (deve existir / NÃO deve) | Durante | Depois |
|---|---|---|---|---|
| D1 | throttle pausado → rodando (seek além do produzido) | `throttled=True`, `requested_segment=0`, único SIGSTOP, proc ausente de segmento alvo | `hls_seek_demand(..., 30.0)` com 6 produzidos: `requested_segment=7`, dono único avalia | exatamente um SIGCONT, `throttled=False`, sem SIGSTOP novo; `last_access` renovado |
| D2 | throttle pausado → pausado (seek atrás do produzido) | `throttled=True`, 10 produzidos | `hls_seek_demand(..., 4.0)`: `requested_segment=1`, `ahead=8 > resume=1` | segue pausado, zero sinais, `requested_segment` exato = 1 |
| D3 | throttle desligado + demanda | `HLS_THROTTLE=False`, 10 produzidos | `hls_seek_demand(..., 40.0)` + tick | zero sinais, `throttled=False`, `requested_segment` atualizado |
| D4 | sessão ausente / inválida | sem entrada em `_hls` | `hls_seek_demand(..., 30.0)` → `False`; `seconds=-1`/`nan`/`"x"` → `ValueError` | nenhuma entrada criada, zero sinais, sem exceção no caminho de sessão ausente |
| R1 | rota torrent aceita demanda | handler sem sessão/token ok | `POST /api/torrents/<hash>/0/hls/seek` body `{"seconds": 30}` | `200 {"ok": true}`, engine chamado com `(hash, 0, 30.0)`; body inválido/segundo negativo → `400`, engine não chamado; sem token (quando configurado) → `401` |
| R2 | rota local valida ref e encaminha | ref válida de arquivo da biblioteca | `POST /api/local/hls/seek?ref=<ref>` body `{"seconds": 30}` | `200 {"ok": true}`, engine chamado com `(key, 0, 30.0)`; ref ausente/inválida → `400`, fora da biblioteca → `403`, arquivo ausente → `404`; engine não chamado nos erros |
| P1 | player em seek além da fronteira pede produção | seek common/barra/tecla com fronteira 120 s | `seekTo(300)` → POST no caminho certo com `{"seconds": 300}`, token aplicado; alvo no guard | nenhum erro não tratado; guard mantém 300; POST único nesse instante |
| P2 | player em seek coberto não pede produção | seek para 60 s com fronteira 120 s | `seekTo(60)` | zero POST de demanda; comportamento de seek inalterado |
| P3 | player esperando produção reenvia demanda | guard em `wait` para 300 s, fronteira 120 s congelada | 2 s de ticks | novo POST com `{"seconds": 300}`, sem mais de um por janela de 2 s; ao cobrir a fronteira, para de pedir e o retry do guard aterrissa |
| P4 | player cancelando alvo para de pedir | `wait` ativo | `cancelSeek()` / `destroy()` | nenhum POST novo depois |

## Owner paths

- `app/stream.py`
- `app/main.py`
- `packages/player-ui/src/engine.js`
- `packages/player-ui/dist/player-ui.js` (artefato reconstruído)
- `test/test_hls_throttle.py`
- `test/test_hls_seek_demand.py` (novo; rotas + integração com engine)
- `test/seek-demand.test.mjs` (novo; player com dom-stub + fetch stub)
- `CONTRACT.md`
- `spec/47-seek-beyond-produced.md`
- `TODO.md`

## Critério de aceite

1. Teste RED antes do fix: `test/test_hls_throttle.py` (D1/D2/D3/D4) e
   `test/test_hls_seek_demand.py` (R1/R2) falhando pelo motivo esperado
   (método/rota ausentes), depois GREEN.
2. Teste RED/GREEN do player em `test/seek-demand.test.mjs` (P1–P4), com
   dom-stub e fetch stub contando POSTs por caminho/body, importando o
   `dist/player-ui.js` reconstruído.
3. Reprovação de regressão: `python3 -m pytest test/test_hls_throttle.py
   test/test_hls_seek_demand.py -q` verde; `node --test test/seek-demand.test.mjs
   test/seekguard.test.mjs test/skip-intro.test.mjs` verde.
4. Gate do repo verde:
   `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh`
   imprime `GATE: PASS`.
5. `CONTRACT.md` documenta método do engine, rotas novas e o comportamento do
   player (demanda de seek além do prefixo produzido) no mesmo commit.
6. Prova real (gestor): servidor local + ffmpeg real com arquivo local completo,
   throttle pausa em ~30 segmentos à frente, seek do browser/curl no meio do
   arquivo além da fronteira → `SIGCONT` e fronteira avança até o alvo (sem
   SIGSTOP imediato), e o player landa no alvo.

## Ban-list

- Não alterar `HLS_THROTTLE_AHEAD`/`HLS_THROTTLE_RESUME` defaults, argv do
  ffmpeg além da constante, playlist servida, playback HLS normal, legendas,
  thumbs, sessão lifecycle (item 4) ou worktrees `liveplay-item4`/
  `liveplay-item5`.
- Não tocar em `/home/ravi/projects/AniDeck` nem em prod/host (deploy só pela
  pipeline do hub depois do gate/review).
- Sem commit em `main` direto; commits na branch `fix/seek-demand`, paths
  explícitos (`git add <paths>`, nunca `-A`).
