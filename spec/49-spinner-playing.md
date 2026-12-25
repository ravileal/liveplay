# 49 — anel de loading nunca gira com o vídeo tocando

Leia /home/ravi/AGENTS-DEVELOPMENT.md inteiro antes de comecar.

## Problema medido

Relato do operador: "Ao carregar um trecho, o círculo de loading do player às
vezes continua girando mesmo quando o EP está tocando corretamente sem pausa."

O anel é pintado por `chrome.setLoading` (`packages/player-ui/src/chrome.js:334-362`),
chamado só por `refreshLoading()` (`engine.js`). Três caminhos medidos mantêm o
anel ligado com o `<video>` tocando (`paused=false`, `readyState=4`,
`currentTime` avançando):

1. **`seekPending` tem prioridade incondicional** (`engine.js` `refreshLoading`:
   `if (state.seekPending) { loading = true; ... }`). Enquanto o `seekguard`
   responde `wait`/`retry` para um alvo além da fronteira produzida — ou um
   `hold` da pill de abertura — o anel fica ligado mesmo com o vídeo tocando.
   A demanda de produção da 0.6.19 mantém a fronteira crescendo, então o guard
   não expira e o estado dura dezenas de segundos (medido em harness com o
   `dist/player-ui.js`: anel ligado 179 de 180 s simulados com o playhead indo
   de 120→300 s; `hold` 80→162 s: anel ligado 41 de 42 s).
2. **Seek para trás preso em `retry`** (`seekguard.js` `reached`): a regra
   `forward && pos > goal + near` não vale para trás. Um seek para trás é
   aplicado (`video.currentTime = goal`), o vídeo toca e no tick seguinte
   (~1 s depois) a posição já está em `goal + ~1 s`, fora da tolerância de
   0,5 s; o guard devolve `retry` de novo, re-aplicando o seek e rebobinando o
   vídeo periodicamente, com `seekPending` ligado. Medido: seek −10 s com o
   vídeo tocando (`paused=false`, `readyState=4`) → anel girando 15 s e 6
   re-seeks (1, 3, 6, 10, 15 s); a 400 ms do tick o mesmo seek landa e o anel
   nunca aparece — daí o "às vezes".
3. **Latches obsoletos** (`mediaGap`/`seekSlow`): `seekSlow` só sai por
   `seeked` (`engine.js` `seekOver`); um `seeked` perdido/abortado depois de
   `seeking` deixa `seekSlow=true` com o vídeo avançando (reproduzido no
   harness: `seeking` sem `seeked`, vídeo 10,3→15,3 s em 5 s com
   `playing`/`canplay`, anel preso). `retry()`/`scheduleRetry()` também não
   resetam esses latches.

O contrato já documentado em `README.md` ("Anel de carregamento") diz:
"aparece antes do primeiro frame, durante um stall ou num seek/pausa em trecho
sem dados; pausa com dados já em buffer não mostra nada, e com o vídeo tocando
ele **nunca** aparece, qualquer que seja o percentual do torrent." O código
atual viola essa última cláusula.

## Contrato

### Anel (`packages/player-ui/src/engine.js`)

- O anel significa "esperando dados". Com o vídeo tocando de fato — não pausado,
  não `ended`, `readyState >= 2`, sem `mediaGap`/`seekSlow`, sem seek em curso e
  sem o overlay `state.waiting` — o anel DEVE ficar oculto
  (`#seek-ring.hidden === true`, sem `is-spinning`), mesmo com
  `state.seekPending` verdadeiro. O overlay `state.waiting` (quadro parado por
  `WAIT_MS` sem `waiting`/`stalled`, aberto por `showWaiting`) mantém o anel
  visível/girando junto com a pill; quando o quadro volta a tocar ou avança
  (`playing`/avanço do tick), os dois ficam ocultos (S6).
- `seekPending` sozinho não liga o anel: um seek pendente só mostra o anel se o
  quadro não está avançando (`video.seeking`/`seekSlow`, `mediaGap`,
  `readyState < 2`, ou pausado sem dados à frente com download incompleto). O
  alvo do guard, a demanda de produção (`POST .../hls/seek` a cada 2 s) e a pill
  "Aguardando abertura…" continuam funcionando sem mudança.
- Os estados positivos continuam: com o vídeo tocando e `readyState < 2`;
  `waiting`/`stalled` (latch `mediaGap`) enquanto o quadro não volta; seek lento
  (`seeking` por mais de `SLOW_SEEK_MS`) sem dados; pausa em trecho sem dados à
  frente com download incompleto. Pausado com dados em buffer (download completo
  ou não) NÃO mostra o anel, mesmo com latch obsoleto `mediaGap`/`seekSlow`
  (semântica base: pausado só com `!done && ahead < RING_MIN_S`; pausado com
  download completo não mostra o anel nem antes do primeiro frame). O percentual
  e o label não mudam.
- Latches obsoletos não sobrevivem ao vídeo avançando: quando o quadro avança
  (`playing`/`canplay` ou `currentTime` avançando > 0,05 s entre ticks) e não há
  seek ativo, `mediaGap`/`seekSlow` são limpos e o timer de `seekSlow` é
  cancelado; `retry()`/`scheduleRetry()` também limpam `mediaGap`, `seekSlow` e
  `seekTimer`.

### Seek guard (`packages/player-ui/src/seekguard.js`)

- Seek para frente continua como está (landa na tolerância ou por já ter
  passado do alvo).
- Seek para trás: antes de qualquer `retry`, o playhead estar além do alvo NÃO
  conta como landed (teste existente preservado). Depois que o guard devolveu
  `retry` (o engine aplicou `video.currentTime = goal`), um tick posterior com
  o playhead em/à frente do alvo dentro do avanço normal de reprodução
  (`pos >= goal - tolerance` e `pos <= goal + tolerance + elapsed_s * 1.5`)
  retorna `landed` e limpa o alvo, em vez de re-aplicar o seek para sempre.
- Se o elemento ignorou o seek e continua muito à frente do alvo, o guard
  continua devolvendo `retry` na cadência normal (sem landed falso).

### Testes

- `test/seekguard.test.mjs`:
  - **G1 (RED/GREEN)** seek para trás `arm(600, 0, 900)` → tick em posição 700
    devolve `retry`; depois do seek aplicado e ~1,3 s de reprodução
    (posição ~601,3) devolve `landed` e `target()` vira `null` (no código atual
    devolve `retry`).
  - **G2 (negativo)** o mesmo cenário com a posição ainda em 700 (seek ignorado)
    continua devolvendo `retry`, não `landed`.
  - **G3 (negativo)** com `retryMs: 5000`, `arm(600, 0, 900)` → tick em 700
    devolve `retry`; ticks de 1 s em posições 610/611/612/613/614 (seek
    ignorado, ~10 s à frente) nunca retornam `landed` e o alvo segue 600; com a
    janela antiga de 4x, 612 em 3 s landaria falsamente.
- `test/spinner-playing.test.mjs` (novo, ou casos equivalentes em
  `test/ring-spinning.test.mjs`), montando o bundle real com dom-stub e
  `seekable`/`currentTime` que clampam na fronteira:
  - **S1 (RED/GREEN)** seek além da fronteira (300 s com fronteira 120 s) com o
    vídeo tocando (`paused=false`, `readyState=4`, `currentTime` avançando
    120→122 s): o anel fica oculto e sem `is-spinning` em todos os ticks,
    enquanto o alvo do guard segue vivo e a demanda de produção continua; quando
    a fronteira cobre o alvo o playhead landa em 300 s e o anel segue oculto.
  - **S2 (RED/GREEN)** pill de abertura em `hold` (intro 78–162 s, fronteira
    120 s) com o vídeo tocando na fronteira: a pill diz "Aguardando abertura…"
    e o anel fica oculto; se o vídeo pausa/fica sem dados, o anel aparece.
  - **S3 (positivo)** seek pendente com o quadro parado/sem dados (pausado ou
    `readyState < 2`/`seeking`) continua mostrando o anel girando.
  - **S4a–S4c (RED/GREEN)** `seeking` sem `seeked` com `seekSlow` ligado: o
    vídeo voltando a tocar (`playing`), o avanço de `currentTime` entre ticks
    e `retry()` limpam o latch e desligam o anel/spin sem depender do `seeked`.
  - **S4d–S4e (RED/GREEN)** latch `mediaGap` armado por `waiting`/`stalled` é
    limpo por `canplay` e pelo avanço de `currentTime` entre ticks.
  - **S4f (pin)** `canplay` durante `video.seeking` não limpa latch nem esconde
    estado positivo de seek (`pendingSeek`/`seekSlow` seguem visíveis/girando
    até o `seeked`).
  - **S5** seek para trás coberto com o vídeo tocando: depois de um único
    `retry`, o guard landa, o playhead não é rebobinado a cada tick e o anel
    fica oculto.
  - **S6** quadro congelado em `readyState=2` por `WAIT_MS` sem evento
    `waiting`/`stalled`: o overlay `#pl-waiting` aparece e o anel fica
    visível/girando; `playing`/avanço do tick oculta os dois.
  - **S7–S8** pausado com download 100% e 88 s em buffer à frente: oculto após
    latch `waiting` (S7) e após `seekSlow` de seek abortado sem `seeked` (S8).
- Regressão: `node --test test/seekguard.test.mjs test/ring-spinning.test.mjs
  test/seek-demand.test.mjs test/skip-intro.test.mjs test/spinner-playing.test.mjs`
  verde; `node --test test/*.mjs` verde; `pytest test/ -q` verde.

### Documentação

- `CONTRACT.md`: registrar a regra do anel (com o vídeo tocando nunca aparece;
  `seekPending` não força o anel; latches obsoletos limpos pelo avanço; seek para
  trás landa após o retry) junto da seção do player/`seekguard`, sem bump de
  `CONTRACT` (continua 1).
- `README.md` já afirma o contrato correto; só ajustar se algum detalhe novo
  ficar sem correspondência.

## Owner paths

- `packages/player-ui/src/engine.js`
- `packages/player-ui/src/seekguard.js`
- `packages/player-ui/dist/player-ui.js` (reconstruído com esbuild)
- `test/seekguard.test.mjs`
- `test/spinner-playing.test.mjs` (novo) e/ou `test/ring-spinning.test.mjs`
- `CONTRACT.md`
- `spec/49-spinner-playing.md`
- `TODO.md`

## Critério de aceite

1. Testes RED antes do fix: `G1` falha pelo motivo esperado (`retry` em vez de
   `landed`) e `S1`/`S2`/`S4` falham com o anel visível/girando com o vídeo
   tocando; depois GREEN. `S3`/`G2` são pins negativos/positivos.
2. `node --test test/seekguard.test.mjs test/ring-spinning.test.mjs
   test/seek-demand.test.mjs test/skip-intro.test.mjs test/spinner-playing.test.mjs`
   verde, e `node --test test/*.mjs` sem regressão.
3. Gate completo:
   `LIVEPLAY_GATE_NO_SCOPE=1 ESBUILD_BIN=/home/ravi/projects/couple-finance/node_modules/.bin/esbuild bash scripts/gate.sh`
   imprime `GATE: PASS`.
4. `CONTRACT.md` atualizado no mesmo commit do fix; `dist/` reconstruído e
   incluído.
5. Prova real (gestor): Chromium real com o bundle/dist, mídia com
   `currentTime` avançando e `seekable` clampado na fronteira: seek além da
   fronteira e seek para trás mostram o anel oculto enquanto o vídeo avança, sem
   rebobinações repetidas; pausa/stall mostram o anel girando; print/medidas
   registrados no `TODO.md`.
6. Commits na branch `fix/spinner-playing` (worktree
   `~/projects/.worktrees/liveplay-spinner-fix`), paths explícitos, sem
   push/merge/tag/deploy.

## Ban-list

- Não alterar `app/stream.py`, `app/main.py`, rotas `/hls/seek`, throttle,
  playlist, legendas, thumbs, lifecycle, `VERSION`, `packages/player-ui/package.json`
  ou a versão do `CONTRACT`.
- Não mudar textos, CSS, layout ou teclas; a única mudança de UI é o anel
  deixar de aparecer/possuir `is-spinning` quando o vídeo está tocando.
- Não tocar em `/home/ravi/projects/AniDeck` nem em prod/host; não usar
  `git add -A`; preservar as worktrees `liveplay-item4`/`liveplay-item5`.
