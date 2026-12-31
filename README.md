# torrent-play-poc

PoC standalone: cole um magnet → o Transmission baixa → assista ao vídeo **enquanto ele ainda está baixando**.
Vive fora do `anime-tracker`, sem automação no host: tudo roda em `docker compose` e os dados ficam em `./data`.

## Como rodar

```bash
cd ~/projects/torrent-play-poc
mkdir -p data/downloads data/transmission data/hls   # o app roda como uid 1000 e escreve em data/hls
docker compose up -d --build
```

O seed `data/transmission/settings.json` já vem pronto (veja abaixo) e é ele que faz o Transmission gravar os
arquivos direto em `/downloads`, sem as subpastas `complete/` e `incomplete/` — é esse layout que o app espera.

- UI: <http://localhost:8099>
- RPC do Transmission (só para debug): <http://localhost:9099>
- Logs: `docker compose logs -f app` · estado: `docker compose ps` (os dois serviços têm healthcheck)

Se as pastas de `./data` forem criadas pelo próprio Docker como `root`, o app não consegue escrever em `data/hls`;
nesse caso rode `sudo chown -R 1000:1000 data` e suba de novo.

### Imagem: só o player

A imagem padrão leva o player e mais nada — python 3.12 + ffmpeg + `app/` + `web/` + bundle do player
(`packages/player-ui/dist`) + módulo/contrato do state-engine (copiado mas só usado com a flag). Saíram o
modelo Argos (83 MB), as wheels de `ctranslate2`/`sentencepiece` (234 MB) e `test/` (49,8 MB): de 356 MB
comprimidos (1,32 GB em disco) para 215 MB (808 MB em disco).

- Quem traduz é o serviço `translator` do stack: `TRANSLATOR_MODE=http` + `TRANSLATOR_URL=http://translator:8080`.
  Nada de modelo é baixado no build.
- Para rodar standalone com o modelo dentro da imagem (comportamento antigo):
  `WITH_LOCAL_TRANSLATION=1 TRANSLATOR_MODE=local docker compose up -d --build` (volta a ~1,3 GB).
- `TRANSLATOR_MODE=local` numa imagem slim não vira 500: o boot grava um erro explícito dizendo o que falta e
  `POST …/translate` responde **409 `local_translator_unavailable`**.
- `test/` não entra na imagem (`.dockerignore`): a suíte roda do checkout com `node scripts/gate.sh`.

### Seed do Transmission

O padrão da imagem esconde o arquivo enquanto baixa: ele vai para `/downloads/complete`, para
`/downloads/incomplete` e ainda ganha sufixo `.part` (o app procura `/downloads/<torrent>/<arquivo>`).
O `settings.json` que fica em `data/transmission/` desliga esses três comportamentos e já liga o
`sequential_download` na sessão. Se você apagar `./data`, recrie o seed antes de subir:

```bash
docker run --rm --entrypoint cat lscr.io/linuxserver/transmission:latest /defaults/settings.json \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); d.update({"download-dir":"/downloads","incomplete-dir-enabled":False,"rename-partial-files":False,"sequential_download":True}); json.dump(d,open("data/transmission/settings.json","w"),indent=4)'
```

## Como testar com um magnet

Cole o magnet no campo da página e clique em **Adicionar** (Enter também envia). Pela API:

```bash
curl -s -X POST http://localhost:8099/api/torrents -H 'Content-Type: application/json' \
  -d '{"magnet":"magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337"}'
```

Para *ver* o streaming acontecendo, limite a banda antes de clicar em play (senão o arquivo baixa em segundos):

```bash
docker exec torrent-play-transmission transmission-remote --downlimit 500   # KiB/s
```

Depois acompanhe em `GET /api/torrents` ou na própria UI (atualiza a cada 1,5 s): progresso, velocidades, peers,
ETAs e a lista de arquivos. Clique no arquivo de vídeo para abrir o player (HLS por padrão, ou **Direto**).
`transmission-remote --downlimit 0` volta a liberar a banda.

## Como o streaming funciona

1. **Download sequencial**: ao adicionar o magnet o app liga `sequential_download` no torrent via RPC
   (`torrent-set`), então as peças chegam em ordem e o começo do arquivo fica completo antes do resto.
2. **Leitor bloqueante por peça**: o servidor lê o bitfield `pieces` (base64) do `torrent-get`, calcula a peça
   de cada offset e espera ela existir no disco (poll de 250 ms, backoff para 1 s) antes de devolver bytes.
   Por isso `/stream/{hash}/{index}` nunca entrega buraco, e range requests funcionam no meio do download.
   A rota HLS usa a mesma espera: um segmento cujas peças ainda não chegaram fica **até 25 s**
   (`SEGMENT_WAIT_TIMEOUT`) esperando, com `priority-high` no arquivo e `sequential_download` ligado via
   RPC, e responde **503 + `Retry-After: 2`** se o prazo estourar — o hls.js tenta de novo em vez de
   morrer. Várias requisições do mesmo segmento compartilham uma única espera. A playlist `EVENT` só lista
   segmentos que já existem no disco, então o player nunca pede algo que o ffmpeg não vai produzir.
3. **Remux HLS**: o ffmpeg lê esse mesmo endpoint HTTP e remuxa para fMP4 (segmentos de 4 s, playlist
   crescente) em `HLS_DIR`. O vídeo continua em stream copy (`-c:v copy`), sem recodificação; o áudio é
   sempre convertido para **AAC estéreo 160k** (`-c:a aac -ac 2`). Isso não é capricho: o MSE do
   Chrome/Edge/Firefox recusa MP3 e AC3 dentro de MP4 fMP4 (`MediaSource.isTypeSupported(...) === false`),
   e o player fica parado com a playlist carregada — medido com o Big Buck Bunny (H.264 + MP3).
   Se o remux morre, o app tenta de novo com backoff (3 s → 30 s) enquanto o arquivo não estiver completo.
4. **Modo direto**: o `<video>` consome `/stream` com range requests, útil quando o remux não é possível
   (mas o navegador ainda precisa decodificar o codec original).

### Motor de estados no servidor (flag `LIVEPLAY_STATE_ENGINE`)

O servidor traz o motor de estados isolado (`packages/state-engine/`) atrás de uma flag **desligada por padrão**:

- `LIVEPLAY_STATE_ENGINE` vazia/unset, `0`, `false`, `no` ou `off` (após strip/lowercase) usa o caminho legado; o módulo nem é importado.
- Qualquer outro valor não vazio liga (incluindo `1`/`true`/`yes`/`on`) e instancia o `StateEngineAdapter`
  (`app/state_engine_adapter.py`), que traduz `ensure_hls`, `hls_seek_demand`, `hls_ready_file`, `_coalesce` e
  `stop_session` para o chart `serverDelivery` (eventos/estados/efeitos do contrato) com o `ServerBridge`:
  single-flight por chave, epoch e cancelamento. Restarts de seek não têm entrada própria no adapter: rodam dentro
  do worker de `hls_seek_demand` via `_restart_at_locked_impl` (dono único). O throttle só é observado em
  `hls_path`/tick do reaper (`producing.running` ↔ `producing.throttled`); a decisão de `SIGSTOP`/`SIGCONT`, o
  argv do ffmpeg, a playlist composta e o restart continuam no `StreamEngine`. Chaves de operação são esquecidas
  (`forget`/`RESET`) ao terminar/cancelar/timeout; `StreamEngine.close()` encerra o reaper, mata sessões e fecha o
  adapter.
- As rotas, payloads, `/api/health`, `VERSION` e `CONTRACT` não mudam com a flag. A imagem já leva
  `packages/state-engine/{python/state_engine,contract}`; o `docker-compose.yml` ainda não repassa a variável, então
  o stack sobe legado por padrão.
- **Rollback**: desligue a flag (`LIVEPLAY_STATE_ENGINE=0`, `false`/`no`/`off`, ou remova a variável) e reinicie o
  processo/container; volta ao caminho legado do engine sem migração e sem mexer em `HLS_DIR`, dados ou rotas. O
  bugfix de timeline `_gap_duration` (absorção do drift no GAP seguinte) é aplicado incondicionalmente nos dois
  caminhos, então o rollback não é byte-a-byte em relação ao código anterior a esse fix. A flag é lida no boot do
  `StreamEngine`, então a troca exige restart.
- **Limites atuais**: sem fila de prioridade nem worker pool (só single-flight por chave/canal no `ServerBridge` e
  serialização por segmento no adapter); a integração do player (`stateEngine`) é independente e também default off;
  fechar uma conexão TCP crua no meio de uma espera não é sinal de cancelamento nem no legado nem com a flag — o
  cancelamento do contrato é o stop explícito (`DELETE /api/local/hls?ref=…` ou `DELETE /api/torrents/{hash}/{index}/hls`).
  As flags do servidor e do player ficam desligadas por padrão até decisão explícita de rollout.
- **Como rodar os testes do servidor com a flag**:

  ```bash
  python3 -m pytest test/test_state_engine_adapter.py test/test_state_engine_server_parity.py test/test_state_engine_server_e2e.py -q
  bash packages/state-engine/scripts/test-all.sh
  # gate completo (esbuild no PATH ou ESBUILD_BIN apontando para o binário)
  LIVEPLAY_GATE_NO_SCOPE=1 bash scripts/gate.sh
  ```

  O E2E (`test_state_engine_server_e2e.py`) precisa de `ffmpeg`/`ffprobe` externos (é pulado sem eles) e sobe
  `app/main.py` real como subprocesso com `LIVEPLAY_STATE_ENGINE=1`: play inicial, seek dentro/além da fronteira,
  gap para trás, throttle real (estado `T`) e cancelamento/limpeza. O mapeamento completo estado ↔ remux/HLS,
  chaves, rollback, limites e evidências medidas estão em `docs/state-engine/integration-liveplay.md`; o contrato do
  servidor está em `CONTRACT.md` (“State engine”).

### Motor de estados no player (flag `stateEngine`)

O cliente também pode rodar sobre o motor de estados, atrás de uma opção **desligada por padrão** no `mount()`:

- `stateEngine` default `false` (ausente ou qualquer outro valor); liga com `true`, `1`, `'1'`, `'true'`, `'on'`
  ou `'yes'`. A biblioteca não lê `location`/`history`: `?stateEngine=1` é só o mapa do host de desenvolvimento/E2E
  (o harness de Chromium traduz o parâmetro para a opção); não é contrato de produção. Falha HLS transitória em
  `loading` agenda o auto-retry legado e fica em `loading.buffering` (terminal vai a `error`); em `ready`/`seeking`/
  `stalled` o mapeamento anterior continua.
- **Flag desligada**: o caminho legado fica intocado, nenhum adapter é criado (`player.stateEngine === null`) e o
  bundle é o mesmo; é a referência de paridade. **Flag ligada**: `packages/player-ui/src/state-engine-adapter.js`
  usa o chart real `clientPlayer` (`createDefinition`/`createRuntime`/`createStrategies`/`playerStrategies`) e
  delega os cinco efeitos às funções existentes (`loadSource`, `startLoad`, `sendSeekDemand`, `refreshLoading`,
  `stopSession`). Estados: `idle`, `loading.*`, `ready.playing`/`ready.paused`, `seeking.requesting`/`waiting`,
  `stalled`, `ended`, `error`; eventos `LOAD`/`MANIFEST_READY`/`PLAY`/`PAUSE`/`SEEK`/`SEGMENT_PENDING`/
  `SEGMENT_READY`/`BUFFER_EMPTY`/`BUFFER_READY`/`FAILED`/`ENDED`/`DISPOSE`; cancelamento por canal (`seek` aborta o
  `fetch`/`cancelSeek`, `manifest` chama `hls.stopLoad`) e resposta velha rejeitada por epoch (`STALE_EPOCH`).
  `destroy()` cancela canais, limpa observers/timers e emite exatamente um `stop-session` (`DELETE` da sessão).
- O chart vem do contrato (`packages/state-engine/contract/charts/client-player.json`): lido com `node:fs` em Node
  >= 18 e injetado como define no build do bundle (sem cópia do chart no código); definição/strategies só são
  criadas com a flag ligada. O bundle não usa `Object.hasOwn` (ES2019).
- **Rollback**: desligar `stateEngine` (opção `false`, omitida ou default) volta ao caminho legado sem migração; a
  flag é independente de `LIVEPLAY_STATE_ENGINE` e `CONTRACT`/`VERSION` não mudam.
- **Dívidas conhecidas com a flag ligada** (pinadas em teste; pré-6.2): `seekTo()` de `loading`/`ended`/`error` é
  rejeitado pelo chart (legado aplica); `retry()` de `stalled` cai em `startHls` e o chart fica `stalled` até o
  próximo `BUFFER_READY`; `cancelSeek()` avulso mantém o adapter em `seeking.requesting`/`seekView().pending` até
  o próximo `SEEK`/`ENDED`/`DISPOSE`; `clientPlayer` v1 não tem evento/mapeamento de `PREFETCH` (J11 permanece
  capacidade genérica coberta por charts mínimos de teste; a produção v1 não tem path de prefetch).
  `chrome.setLoading(false)` passou a remover `is-unknown` do anel oculto também com a flag desligada (DOM
  observável do elemento oculto, sem mudança visual/layout). Detalhes em `docs/state-engine/integration-liveplay.md`.
- **Como rodar os testes do player com a flag** (comparação off × on e E2E real):

  ```bash
  node --test test/state-engine-adapter.test.mjs test/state-engine-journey.test.mjs
  node --test test/state-engine-player-parity.test.mjs
  node --test test/*.mjs
  bash packages/state-engine/scripts/test-all.sh

  # E2E real Chromium + app/main.py + ffmpeg/ffprobe (duas execuções ~2 min)
  cd test/browser
  npm install puppeteer-core@23      # uma vez; node_modules é ignorado
  node state_engine_e2e.js           # SE_E2E_ONLY=gap-backward SE_E2E_MODES=on para recorte
  ```

  O E2E sobe o servidor real com `LIVEPLAY_STATE_ENGINE=1` e roda os 8 cenários nos dois modos do player
  (`stateEngine=1` e `0`: play inicial, seek dentro/além da fronteira, gap 4:22, arraste de 40 passos,
  pausa/retomada com throttle, storm de 12 seeks e destroy pendente), medindo antes/durante/depois com asserção
  positiva e negativa. O mapeamento completo, paridade, evidências medidas, limites e rollback estão em
  `docs/state-engine/integration-liveplay.md`; o contrato do player está em `CONTRACT.md` (“Motor de estados no
  player”).

### Legendas

O app extrai **uma** faixa de legenda de texto embutida com um ffmpeg dedicado, só de legenda: converte em
WebVTT, corta em segmentos de ~4 s (`vtt00000.vtt`, `vtt00001.vtt`… na mesma pasta do HLS) e escreve uma lista
`index_vtt.csv` com nome e tempo de cada segmento. A playlist `index_vtt.m3u8` é montada a partir dessa lista,
então existe desde o primeiro segmento e cresce junto com o arquivo. Separar do remux do vídeo é obrigatório:
o muxer hls do ffmpeg só escreve rendição de legenda junto de um stream de áudio/vídeo, e o remux de vídeo
termina assim que cobre o arquivo — o caso normal de um torrent já baixado, em que ninguém mais escreveria
legenda nenhuma.

A faixa padrão é a de português quando existe (pela tag de idioma ou pelo título da faixa); senão a primeira
faixa não-forced. O player carrega uma playlist mestre gerada pelo app — o ffmpeg 7.1 não escreve
`#EXT-X-MEDIA TYPE=SUBTITLES` sozinho — e mostra um seletor **Legenda** com a opção **Desligada**. Enquanto o
primeiro segmento não sai, as playlists de legenda respondem uma playlist EVENT vazia (nunca 404: o hls.js trata
esse 404 como fatal e derruba a faixa).

Limite: converter ASS para WebVTT perde posicionamento e tipografia (letreiro vira fala normal, karaokê
some); negrito e itálico sobrevivem. Legendas de imagem (PGS/VobSub) são ignoradas.

### Tradução em tempo real (inglês → pt-BR)

Quando a faixa escolhida não é português e é inglesa, o app publica uma segunda faixa, **Português (auto)**,
ao lado da original **Inglês**. Nada é gravado em disco e nenhum ffmpeg extra roda: a playlist
`index_vtt_pt.m3u8` é montada da mesma lista de segmentos, com as URIs trocadas para `vtt00000.pt.vtt`,
`vtt00001.pt.vtt`…, e cada segmento é traduzido na hora em que o player pede (cache em memória por versão do
arquivo). Quem traduz é o serviço `translator` do stack (`TRANSLATOR_MODE=http`, `POST /cues`): a imagem do
player não carrega modelo nenhum. Rodando standalone com `WITH_LOCAL_TRANSLATION=1`, a tradução volta a ser o
modelo Argos `en→pb` em CPU com CTranslate2 — sem torch, sem GPU, sem VRAM.

Cada fala é traduzida inteira (as linhas são unidas) e dividida em frases antes de ir para o modelo, porque
ele come frases curtas no começo da linha ("Don't you dare!" desaparecia). O tempo e a quantidade de falas de
cada segmento ficam idênticos ao original; itálico/negrito sobrevivem. Custo medido: 20–90 ms por segmento de
4 s (primeira vez) e menos de 1 ms quando já está em cache — o gargalo continua sendo o ffmpeg, não a tradução.

O player carrega primeiro o bloco de segmentos ao redor do playhead e só então pinta a legenda traduzida;
enquanto o bloco não fica pronto, a camada mostra `Traduzindo…` em estado de loading, nunca o texto original.
Depois de exibir o bloco, ele continua traduzindo os próximos segmentos em segundo plano enquanto o trecho
atual é apresentado; o documento inteiro traduzido, quando chega, assume e encerra o prefetch. Fragmentos ao
vivo têm prioridade sobre o passe do documento inteiro, que cede a vez enquanto há pedido recente de
`.pt.vtt` e retoma quando eles ficam ociosos.

Um segmento não traduzível — fonte já em pt-BR ou tradução que volta igual à origem (letra, nome próprio,
interjeição) — é servido como 200 com o corpo da fonte e cacheado, sem 503 eterno nem retry infinito; falha
real do tradutor continua 503 transitório e não é cacheada. Se a falha persistir, o player mostra o aviso
durável e só então pode voltar à legenda original.

- `SUB_TRANSLATE=auto` (padrão) liga, `off` desliga e mantém só a faixa original.
- `SUB_SOURCE_LANG=en` (debug) força a faixa de origem, útil para testar um arquivo que já tem legenda PT.
- Se a faixa escolhida já é português, não existe tradução: a playlist mestre tem uma faixa só.
- Qualidade: é tradução automática offline. Ela acerta o grosso do diálogo, mas erra termos da obra,
  interjeições e placas/letreiros — o mesmo Argos já medido no `sub-translator`, com F1 0,647 contra legenda
  oficial. Serve para assistir agora; não substitui legenda revisada.

A imagem do Transmission não tem variável de ambiente para nada disso: o `sequential_download` de sessão vem do
seed de `settings.json` e o app reforça por torrent (`torrent-set`). Para conferir:

```bash
docker exec torrent-play-transmission transmission-remote --session-info | grep -i sequential
```

## Home: vitrine e estante

A tela inicial tem três modos, no seletor do cabeçalho (**Grade**, **Lista**,
**Controle**), guardados em `localStorage` (`tp.view`):

- **Grade** (padrão no navegador): cartões com miniatura 16:9 extraída do
  próprio arquivo (`/thumb/<hash>/<índice>?t=45&w=560`, com recuo 45 → 12 → 3 s
  e nova tentativa a cada 15 % baixados), selo de tamanho ou porcentagem e
  barra de download no pé da imagem. **Um clique/toque já dá play** no maior
  vídeo do torrent. O "⋯" abre a ficha técnica do cartão no lugar.
- **Lista**: a ficha técnica completa (peers, taxa, mapa de peças, arquivos).
- **Controle**: a estante de dez pés — sem campo de magnet, sem seletor, só
  mídia. As **setas** movem um cursor de cartão em cartão (↑/↓ pulam uma linha
  inteira, contando as colunas reais da grade), **OK/Enter** abre o episódio em
  foco e o **voltar do controle (461)** fecha o player devolvendo o cursor ao
  cartão. O cartão em foco ganha contorno branco + halo azul e mostra o play.

**Na TV a estante é a única interface**: `?tv=1` (o shell do webOS sempre usa)
ou o user agent `Web0S/webOS` travam o modo, escondem o seletor e o campo de
magnet, e o **X do canto do player não existe** — sai-se pelo voltar do
controle.

## Configurações (legendas)

**Não portado nesta etapa.** O modal de ajustes de legenda (presets, tamanho, cor, sombra, posição e fonte,
com a navegação de controle remoto descrita na versão anterior deste README) vivia em `web/settings.js` +
`web/settings.css` e não foi trazido para o pacote: ele depende de um estado de UI que o host hoje não tem
(foco próprio do controle dentro do player, que a lib entrega ao host via `handleKey`). A legenda do pacote
usa o estilo fixo do player — branca, sombra preta em camadas, `clamp()` por altura de tela e a camada
própria sobre o vídeo (a única forma de a legenda aparecer no celular, onde a caixa nativa nasce no pé do
`<video>` e fica atrás do chrome). As fontes em `web/fonts/` ficaram no repositório para quando o modal
voltar; nenhuma folha as declara hoje.

## Pacote do player (`@ravileal/liveplay-player`)

A UI do player é um **pacote npm** em `packages/player-ui/`, com uma única fonte de código: a página
`web/` não tem mais markup nem script de player — ela monta o pacote como qualquer outro host (um app
React, por exemplo) faria. Isso é o que permite a mesma UI rodar dentro da árvore de outra aplicação e,
na TV, no mesmo documento (tecla de controle não atravessa fronteira de iframe).

```js
import { mount } from '@ravileal/liveplay-player';
import '@ravileal/liveplay-player/player-ui.css';

const player = mount(containerElement, {
  baseUrl: 'http://host:8498',       // origem do liveplayer server
  token: '…',                        // token das rotas protegidas (opcional)
  target: { kind: 'torrent', hash, index },   // ou { kind: 'local', ref }
  autoplay: true,
  translate: false,                  // liga o pt-BR automático antes de listar as faixas
  onClose: () => {},                 // botão X e Esc: quem age é o host (sem ele, o botão não existe)
  onReport: ({ position, duration }) => {},   // a cada 15 s de play e em pause/ended
});

player.handleKey('ArrowDown');   // true = o player consumiu a tecla
player.destroy();                // remove DOM, listeners e timers
```

- **Zero efeito global**: nada de `window.fetch` sequestrado (as chamadas passam por um `api()` interno
  que aplica `baseUrl`/`token`), nada de `location`/`history` (o alvo vem em `target`, o fechamento em
  `onClose`) e nenhum listener em `window` — teclas entram por `handleKey()`, e o único `keydown` próprio
  fica no elemento raiz do player, para o desktop funcionar sem o host fazer nada.
- **CSS escopado**: tudo sob `.lp-root` (o `mount()` cria esse wrapper), sem `body.*`, `* { }` nem
  `:root`. Cores por custom property com fallback (`var(--accent, #4ea1ff)`), então o tema do host manda.
- **Build**: `npm run build` no pacote (esbuild como devDependency) gera `dist/player-ui.js` (ESM) e
  `dist/player-ui.css`. O `hls.js` 1.7.4 vai empacotado no bundle (`packages/player-ui/vendor/`), nunca
  por CDN. O `scripts/gate.sh` roda esse build antes dos testes, sem rede.
- **A página serve o bundle**, não uma cópia: `index.html` carrega `/static/liveplay/player-ui.css` e
  `/static/liveplay/player-ui.js`, que o app entrega de `packages/player-ui/dist/`.

Na TV e no desktop é a **mesma UI** — muda só quem roteia as teclas (o host) e o fato de o player ser
uma rota de tela cheia, não um modal.

## Player

A reprodução abre em tela cheia ocupando toda a viewport (a página trava o scroll) com o chrome do
pacote, sem `controls` nativo: scrims em gradiente, título limpo (nome do arquivo sem resolução/codec,
o nome cru fica em `title`), barra de progresso com trecho já baixado, tempos e botões redondos de
−10 s / play / +10 s.

- **HUD**: recolhe sozinho **5 s** depois da última interação e volta com mouse, tecla, toque ou pausa.
  O prazo vale igual com o foco num botão (controle remoto): ao recolher, o foco é solto para que o próximo
  OK não acione um botão invisível — a primeira tecla só traz a HUD de volta. Respeita `prefers-reduced-motion`.
- **Clique no vídeo** alterna play/pause; **←/→** busca ±10 s, **↓** entra nos controles, setas caminham
  entre eles (retroceder, play, avançar, volume, legenda, tela cheia, fechar), Enter/Espaço alternam,
  **voltar do webOS (461)** e **Esc** fecham.
- **Descida contínua**: quem chega à barra **descendo** (da pill ou de uma HUD oculta) desce de novo para o
  **play/pause**; quem chegou à barra **subindo** de um botão volta para esse botão. São dois caminhos
  diferentes de propósito: a coluna é uma escada, não um elevador.
- **Pé do painel de sessões na borda**: com capítulos no arquivo, os 12 px da base do painel (≈5 % de um
  cartão) aparecem colados na **borda de baixo da tela**, dentro dos 30 px de folga da barra. O pé é uma
  **tira por sessão** que fica **atrás da HUD** (z-index 2 contra 3 da barra; só a faixa aberta, 20, passa na
  frente), alinhada com os cartões da faixa (mesma caixa, centrada quando cabe) e mostrando o
  **topo da thumb** de cada uma, com o mesmo respiro de 20 px que o painel aberto deixa acima da thumb — a
  gaveta entreaberta. Sem borda branca e com o mesmo degradê do painel (transparente na borda de cima). Nasce
  **só quando a animação de fechar termina**, nunca durante. Some com a HUD oculta.
- **A porta da gaveta**: o pé é clicável, a roda do mouse sobre o vídeo desce para a gaveta e, na TV, **↓**
  no botão de volume abre a faixa (↓ na barra de progresso continua descendo para os botões). Não existe mais
  barra de capítulos acima do slider: a gaveta é a única superfície de capítulos, e o pé é o convite.
- **A faixa é uma gaveta**: abre subindo (`translateY(100%)` → 0, 260 ms ease-out) com os cartões em cascata
  de 34 ms, e fecha descendo em 210 ms ease-in — o nó só é removido quando a animação acaba. O fundo é um
  degradê que dissolve no vídeo na borda de cima: **sem borda, sem sombra e sem blur**; os cartões também não têm
  contorno em repouso — a única borda é a azul da seleção.
- **Na TV** o player não tem botão de tela cheia nem X (a volta do controle é do app) e as setas **não** mexem
  no volume: ↑/↓ percorrem pill → barra → botões e ←/→ andam dentro da fileira.
- **A coluna do controle remoto** (de cima para baixo): **pill** de pular abertura/próximo episódio →
  **barra de progresso** → **fileira de botões**. ↑ da barra sobe para a pill; ↑ da pill (ou da barra, quando
  não há pill) **recolhe a HUD inteira**, pills incluídas; ↓ com a HUD oculta mostra tudo já com a pill
  selecionada e, sem pill na tela, com a barra selecionada. Ao recolher, o foco é solto — nada fica
  selecionado num botão invisível.
- **A barra de progresso é um destino do D-pad**: **↑** com qualquer botão em foco move a seleção para ela,
  que ganha uma placa escura, contorno claro, trilha mais alta e bolinha de 22 px (antes o `@media (hover:
  none)` da TV cancelava justamente o feedback de foco — era o motivo de "não aparecer nada"). Com ela em
  foco, ←/→ buscam, OK/Espaço alternam play, ↓ volta para os botões e ↑ abre a lista de capítulos.
- **Saltos seguidos somam**: as setas guardam o ponto de partida da rajada (1,5 s) e o contador mostra o
  total — quatro toques em → viram "40 s »" e movem o playhead 40 s, não quatro saltos de 10 s defasados.
- **O menu de legendas pinta acima de tudo**: ao abrir, a barra inteira sobe para `z-index: 30` (as pills de
  pular abertura vivem em outro contexto de empilhamento, em `6`) — a lista nunca fica atrás de um botão.
- **Legenda**: com a tradução automática publicada (o par original + `Português (auto)`), **OK** no botão
  alterna **original ↔ PT-BR**; sem esse par, OK abre a lista como sempre. Passar por ele com ↑/↓ não faz
  nada (as setas andam pela HUD) e o clique/toque abre a lista. A lista abre **na faixa que está na tela** (o
  `app.js` é a fonte: o `<select>` pode estar defasado quando a escolha foi automática), o foco acompanha as
  setas e a caixa **rola para manter o item centrado** — numa lista de dez faixas o foco sairia da janela na
  quarta seta. O `aria-label` do botão é em PT-BR (`Legenda: alternar original e PT-BR`).
- **Pill de pular abertura / próximo episódio**: quando aparece, ela **recebe o foco** — basta um OK para
  confirmar. Vale só com a HUD na tela e sem o menu de legendas aberto.
- **Volume**: o ícone de mudo é um alto-falante com **X**; o botão de volume fica na linha e o slider abre num
  popover **à direita do botão**, centrado na altura dele — escondido por padrão, aparece
  só ao clicar no botão por 3 s (e no hover onde existe ponteiro de verdade), com um balão mostrando a
  porcentagem escolhida. O botão **zera** o nível (slider em 0 e som mudo) e o próximo clique restaura o
  nível anterior; se não houver anterior, entra em 20 %. No controle remoto o botão é **só um interruptor**:
  OK silencia/descala e as quatro setas andam pela HUD — nada de mexer no nível sem querer ao navegar. Nível em `localStorage`, restaurado a cada abertura; mudo é estado separado e desmutar volta ao
  nível anterior.
- **Seleção sem borda**: o item em foco na HUD cresce 8 % e triplica o fundo translúcido (medido: 77 → 114
  de luminância média nos botões), sem anel/contorno — inclusive nas pills e nos cartões de capítulo. A
  exceção é a barra de progresso, que precisa ser lida de longe e ganha a placa descrita acima.
- **Retomada por episódio**: a posição é gravada a cada 5 s, no pause e ao fechar a página
  (`tp.pos.<hash>:<índice>` + a fração em `tp.pct.…`). Ao abrir, o player volta a esse segundo; passando de
  **93 %** o episódio conta como concluído, a marca é apagada e ele reabre do começo.
- **Progresso para o stack (`&report=<url absoluta>`)**: o player faz `POST` nessa URL a cada **15 s de
  reprodução** e no `pause`/`ended`/`pagehide`, com `Content-Type: application/json`, corpo
  `{positionSeconds, durationSeconds}` e `X-Player-Token` (o mesmo da query). A duração é a do probe
  (`/markers`, e `/markers/local/<ref>` para arquivo da biblioteca), nunca a do buffer da playlist EVENT.
  Falha de rede é silenciosa — nada de report quebra o play (`web/report.js`, testado com `node --test`).
- **Barra de progresso na miniatura**: a fração assistida é a faixa **do pé da miniatura** (5 px, largura
  inteira), com a barra de download logo acima. Some quando o episódio é concluído.
- **Legenda por tela**: numa TV (≥1200 px de largura ou ≥700 px de altura) o corpo sobe para
  `clamp(24px, 3.4vh, 52px)` — 37 px em 1080p, contra 26 px antes. Em paisagem de celular (palco < 480 px) a
  legenda fica **26 px** acima do pé em vez de 6 px, que a colava na borda.
- **Tela cheia**: botão no topo direito só quando não é a TV. Usa a Fullscreen API onde existe e cai no
  `video.webkitEnterFullscreen()` no iPhone/iPad (onde a API de elemento não existe); o ícone segue os
  eventos do navegador, inclusive quando o iOS sai da tela cheia pelos próprios controles.
- **Mobile**: HUD compacta (botões de 38 px, título 13 px, slider de 5 px com faixa de toque de 25 px),
  toque na imagem dá play/pause com a HUD **oculta** (o play/pause não pode trazer a barra de volta), toque
  na superfície da HUD a esconde sem dar play, toque nos **35% de baixo** ou nos **20% de cima** da tela com a
  HUD oculta mostra a HUD, um **segundo toque em até 2 s** também mostra a HUD (sem dar play de novo) e, com a
  HUD à mostra, um segundo toque na mesma janela de 2 s a esconde, um **botão central de play/pause fica
  visível mesmo com o resto da HUD oculta quando o vídeo está pausado** (e não captura o toque: quem manda
  no gesto é a máquina de toque),
  **duplo toque no meio mostra a HUD**, **duplo toque nas laterais retrocede/avança 10 s** — o par vale
  para toques com até **0,5 s** entre eles e, quando o primeiro toque já alternou o vídeo, essa alternância é
  desfeita, então um duplo toque lento busca sem deixar o filme pausado —, com um aviso curto dos segundos
  **do lado do gesto** (retroceder à esquerda, avançar à direita, ambos deslocados para perto do centro), e o **swipe para cima com a HUD oculta só traz a HUD** — a faixa de secções
  abre no swipe seguinte, com a HUD já visível; em tela cheia — paisagem inclusive — a HUD encolhe para
  botões de 38 px
  (~29% da altura da tela), safe-area de notch/home indicator,
  slider de volume vira só o botão de mudo abaixo de 420 px, menu de legenda com 44 px por item e scroll,
  arrastar o dedo **para cima** abre a faixa de capítulos e **para baixo** fecha (gesto por Pointer Events,
  com o palco dono do eixo vertical, para o navegador não cancelar o arrasto), mesmo gesto que o scroll do
  mouse e as setas fazem no desktop. Sem highlight azul de toque, sem seleção de texto e sem menu de
  contexto ao segurar um controle — no player e na tela inicial.
- **HLS é o único modo**: o seletor HLS/Direto saiu da interface. O caminho direto continua existindo
  apenas como fallback interno, sem botão, para quando `window.Hls` não estiver disponível.
- **A legenda nunca cobre o botão central**: o botão fica na tela com o vídeo pausado, e a legenda mora
  embaixo; se um bloco muito alto fosse encostar nele, a fonte encolhe (até 13 px) e, no limite, a camada
  para na borda do botão (medido: 10 linhas viram 13 px e caem de y 232 a 384, com o botão em 166-224).
- **Nenhum `backdrop-filter` sobre o vídeo**: desfoque de fundo sobre um `<video>` pausado faz o Chromium
  pintar blocos pretos no lugar do desfoque. Botão central, pills e faixa de capítulos usam fundo
  translúcido sólido.
- **Legenda acompanha a HUD**: com a HUD oculta (o estado normal enquanto o filme corre) ela desce até
  **6 px** da borda inferior; quando a HUD entra, ela sobe para a folga acima da barra, com transição de
  180 ms — sem pular de um lugar para o outro.
- **Anel de carregamento**: anel em volta do botão central, com o percentual do torrent. Ele significa
  "carregando", não "baixando": aparece antes do primeiro frame, durante um stall ou num seek/pausa em
  trecho sem dados; pausa com dados já em buffer não mostra nada, e com o vídeo tocando ele **nunca**
  aparece, qualquer que seja o percentual do torrent.
- **Duração total desde o primeiro frame**: o tempo do episódio vem do `ffprobe` (`/markers`), não da
  playlist que cresce, então o total já aparece completo e a barra mapeia o episódio inteiro; o sombreado
  claro continua mostrando o que já está em cache.
- **Sem mapa de peças no player**: a linha de pontos acima do slider foi removida — sobre um arquivo já baixado
  ela lia como barra de download. Os cards da vitrine continuam mostrando o bitfield.
- **Mapa de peças nos cards**: fora do player cada torrent mostra de novo o bitfield em barrinhas
  (10 no celular, 20 a partir de 560 px) com o rótulo "N de M peças", atualizado a cada 3 s só enquanto o
  torrent está incompleto. O aviso "aguardando dados do torrent…" vive no card, nunca dentro do player.
- **Prévia no slider**: a miniatura aparece no hover, enquanto o arrasto acontece (segue o dedo/mouse
  mesmo fora da barra) e também depois de qualquer salto por teclado ou pelos botões ±10 s. O card é só
  a imagem; o tempo selecionado fica numa etiqueta **abaixo** da barra.
- **Capítulos**: marcas brancas de 3 px no slider, vindas dos capítulos do próprio arquivo (`/markers`).
- **Snap para capítulo**: um arrasto que termine a até 2,5 % da duração (mínimo 5 s, máximo 25 s) de uma
  marca vai exatamente para ela. Os passos discretos de ±10 s (setas e botões) só são capturados se a
  marca estiver a menos de 2,5 s, e nunca voltam para a marca em que o playhead já está.
- **Faixa de capítulos (estilo Plex)**: seta ↓ com o foco na linha de baixo, ou scroll para baixo, abre uma
  faixa sobreposta à HUD, estilo Plex (a barra fica atrás, coberta), com miniatura + tempo + nome de
  cada seção; **um clique** na miniatura já fecha a faixa e pula para a seção, e o salto sai do carimbo de
  tempo daquele cartão (nunca do índice da lista, que muda quando a lista é filtrada ou reordenada). Fecha
  com ↑, Esc, scroll para cima ou clique no vídeo. Um capítulo que começa em 0:00 é o próprio início do
  episódio e não entra na faixa — não é uma seção para onde pular.
- **Pular abertura / Próximo episódio**: derivados dos capítulos nomeados, e só quando o capítulo também
  parece com um: no máximo **15% da duração** do episódio e na metade certa do filme — abertura na
  primeira metade (`Opening`, `OP1`, `Intro`), encerramento na segunda (`Ending`, `Credits`, `ED`,
  com espaço para um capítulo anterior, tipo `Preview`). Nada é inventado: release que não nomeia a
  abertura simplesmente não recebe o botão (a janela fixa de 90 s que existia antes foi removida — ela
  aparecia em episódio cuja abertura tem 15 s e desaparecia nos que têm 2 min). O próximo episódio sai do mesmo torrent quando há
  mais de um arquivo, senão procura o episódio seguinte da mesma série em outro torrent da lista.
- **Legenda**: desenhada em camada própria, branca, sem caixa de fundo, com sombra preta em camadas; o seletor é um botão redondo só com ícone CC que abre um dropdown
  escuro próprio e espelha a escolha no `<select>` nativo escondido.
- **hls.js 1.7.4 vai empacotado no bundle do pacote** (`packages/player-ui/vendor/hls.min.js`), não por
  CDN: a TV não tem rota para o jsdelivr.

## Limites conhecidos

- **Vídeo é copiado ou recodificado conforme o codec**: H.264 8-bit 4:2:0 continua em stream copy
  (`-c:v copy`), sem perda de qualidade e com CPU desprezível; HEVC, AV1 e Hi10P/4:2:2/4:4:4 são
  recodificados automaticamente para H.264 8-bit (`libx264 veryfast`, CRF 21), com custo de CPU
  proporcional ao tamanho do arquivo. Se o codec não puder ser lido (arquivo ainda nascendo, ffprobe
  falhando), a escolha é recodificar: copiar um HEVC às cegas deixa o player preto no PC, mesmo
  funcionando no celular. `HLS_VIDEO_TRANSCODE=off` desliga a recodificação e
  `force` recodifica sempre.
- **Áudio é sempre recodificado para AAC estéreo 160k**, então AC3, DTS, FLAC e MP3 tocam em qualquer
  navegador. O custo é CPU baixo (só o áudio), mas não é bit-exact.
- **MP4 sem faststart** (`moov` depois do `mdat`, como o Sintel.mp4) não tem nada decodificável até o fim
  do arquivo chegar: o ffmpeg pede o `moov` no fim, o `/stream` segura a conexão até a peça existir e o
  HLS só começa perto de 100%. O log mostra
  `mp4 without faststart: ffmpeg will block until the moov atom is downloaded`. **MKV não tem esse
  problema** (Matroska é streamável) — e MKV é o formato da biblioteca de anime.
- **Seek além da janela baixada** bloqueia até a peça chegar — é o comportamento esperado, não um erro.
- **HLS começa do início** do arquivo e não tem seek fino; a janela cresce conforme o download avança.
- Magnet sem seeders fica em 0%: sem peer saudável não há o que servir.
- **Sem autenticação**: o RPC do Transmission fica aberto e as portas são publicadas no host — é PoC local,
  não exponha isso na internet.

## Publicação / release

Desenvolvimento e build local não mudam: `docker compose up -d --build` sobe a stack local (imagem local,
sem publicar) e `node scripts/gate.sh` roda o gate. Publicação de release é pela **pipeline do hub**
(`nrv pipeline run` / API), não por GitHub Actions.

- **Build comum** (branch/commit/PR) fica só local — sem push e sem `latest`.
- **Release estável ou pré-release**: a pipeline roda gates (incluindo o alinhamento `VERSION` ×
  `packages/player-ui/package.json`), build local com `WITH_LOCAL_TRANSLATION=0` e labels OCI
  `version`/`revision`/`liveplay.contract`, publish apenas da tag exata imutável `v$VERSION` ou
  `v$VERSION-beta.N` usando `GHCR_TOKEN` do ambiente do hub (nunca no repo), smoke da imagem publicada
  (`scripts/smoke_published_image.py`) e promoção **separada** de `latest` somente para release estável
  depois de smoke verde — pré-release nunca move `latest`.
- `.github/workflows/release.yml` é **referência histórica** desligada (`workflow_dispatch` +
  `if: false`): não há publish automático em push/tag, o antigo disparo por tag foi removido e nenhuma
  tag mutável (`sha-*`, `beta`, `latest`) é empurrada pelo workflow. GitHub Actions está desligado neste
  repo.
- `scripts/release.sh` é apenas helper local (dry-run por padrão; `--tag` cria a tag anotada local
  `v$VERSION`) — nunca faz push nem publica imagem.

## Teste de fumaça

```bash
bash test/smoke.sh
```

Roda o fluxo E2E contra a stack já no ar: health (valida `version`/`contract` no body e nos headers contra
`VERSION`/`CONTRACT` da release; `EXPECTED_VERSION`/`EXPECTED_CONTRACT` podem sobrescrever) → POST do magnet
do Big Buck Bunny → espera `percentDone > 2%` → escolhe o maior vídeo → range de 1 MiB em `/stream` (espera
206) → playlist HLS com `#EXTINF` + primeiro segmento não vazio. Imprime uma tabela PASS/FAIL com o tempo e
o `percentDone` de cada passo e sai com código ≠ 0 em caso de falha. `BASE_URL` e `MAGNET` podem ser
sobrescritos por variável de ambiente.

Smoke isolado do player com ffmpeg externo (sem magnet, sem rede, sem publicar nada):

```bash
bash test/smoke-player.sh
```

Sobe `app/main.py` com `FFMPEG_BIN`/`FFPROBE_BIN` apontando para wrappers que comprovam o uso dos binários
externos e exercita over HTTP: `/api/health` (positivo e negativo de versão/contrato), thumb JPEG real,
HLS (master/playlist/segmento), lifecycle (`DELETE /api/local/hls` mata o ffmpeg em segundos e preserva a
saída) e throttle real (SIGSTOP em estado `T` com buffer cheio e SIGCONT sob demanda). É o mesmo arquivo
rodado pela suíte (`pytest test/test_player_smoke.py -q`).

Smoke da **imagem publicada** (o mesmo caminho do estágio de smoke da pipeline do hub, sem publicar nada):

```bash
python3 scripts/smoke_published_image.py \
  --repo ghcr.io/ravileal/liveplay \
  --digest sha256:<64 hex> --tag v0.6.17 \
  --version 0.6.17 --contract 1 \
  --ffmpeg-dir /caminho/com/ffmpeg-e-ffprobe-estaticos
```

Puxa a imagem pela tag/digest exata (`docker pull repo@digest`), confirma `RepoDigests`/tag→digest e os
labels OCI (`version` e `liveplay.contract`), sobe o container com ffmpeg/ffprobe externos montados e roda
health/versão/contrato, thumb JPEG, HLS, throttle (SIGSTOP/SIGCONT no processo ffmpeg do container) e
lifecycle stop. Qualquer divergência sai `SMOKE: FAIL <check>: <motivo>` com código ≠ 0.
