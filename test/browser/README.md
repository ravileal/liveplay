# Testes de navegador

Puppeteer contra o app de verdade em `http://127.0.0.1:8099` (o mesmo Chromium
do host, sem download de browser). Eles provam o que o teste de unidade não
alcança: gesto de dedo, layout medido, miniatura servida, HUD e legendas.

# O player é um pacote desde a 0.3.0: `lib_mount.js` é o harness do pacote (monta a lib na
# página real, num documento em branco e dentro de um iframe) e `lib_chrome.js` é a prova das
# quatro peças que voltaram na 0.3.1 (pills de abertura/próximo, faixa de capítulos, mapa de
# peças e modal de legenda). Os scripts abaixo são a história da UI anterior (globais
# window.LP/LPChrome, faixa de capítulos, modal de configurações) e não valem mais como prova.
```bash
cd test/browser
npm install puppeteer-core@23     # uma vez; node_modules fica no .gitignore

# a lib: página real + documento em branco + iframe
PLAYER_BASE=http://127.0.0.1:8498 PLAYER_TOKEN=<token do infra/sandbox/.env> \
  LOCAL_REF=<base64url> node lib_mount.js

# o chrome novo: arquivo real da biblioteca, com os markers que o engine devolve
PLAYER_BASE=http://127.0.0.1:8498 PLAYER_TOKEN=<token> \
  PLAYER_LOCAL_PATH="/mnt/hdd/animes/Show/Season 1/Ep.mkv" \
  PLAYER_HASH=<hash de um torrent em /api/torrents> node lib_chrome.js

node smoke.js                    # invariantes do player (15 checagens)
node waiting_layout.js           # "aguardando dados" (peers, velocidade) abaixo do ringue de loading,
                                 # medido em 1920x1080, 1280x720 e 390x844
node waiting_once.js             # o percentual aparece UMA vez (no anel) no estado is-waiting real,
                                 # depois de dois tiques, em 1920x1080 e 1280x720
node ringspin.js                 # o anel GIRA enquanto carrega (delta de pixels entre dois frames de
                                 # 300 ms) e para quando toca; percentual desconhecido gira sem número;
                                 # 1920x1080, 1280x720 e prefers-reduced-motion

# o caminho REAL de buffering: HLS de verdade + rede estrangulada por CDP
PLAYER_UPSTREAM=http://172.21.0.7:8080 PLAYER_TOKEN=<token> \
  PLAYER_LOCAL_REF=<base64url do caminho no container> node ring_live.js
                                 # seek para 900 s com 600 ms/120 kB/s: o anel do meio fica PINTADO e
                                 # girando durante a espera (delta > 0) e some quando volta a tocar.
                                 # PLAYER_TORRENT_HASH=<40 hex> finge um torrent com percentual para
                                 # provar o número dentro do anel (o HLS continua real).

# a página do produto: http://anime.localhost/series/20, "▶ Assistir", mesmo throttle, seek 900 s
RING_PROD_BASE=http://anime.localhost node ring_prod.js
                                 # mede DUAS coisas: a página publicada (e diz se o bundle dela já traz
                                 # este player) e ESTE build montado na mesma página, mesmo backend,
                                 # mesmo stream — anel pintado e girando (delta > 0), 0 px com o quadro
                                 # congelado ao voltar a tocar. Falha enquanto a página servir um player
                                 # antigo: o tracker embute vendor/liveplay-player-*.tgz no build.
node home_v1.js                  # vitrine: grade, miniatura, play, modo lista
node home_add.js                 # colar magnet -> cartão na grade (API mockada)
node tv_v1.js                    # controle remoto: foco na barra, HUD em 5 s, legenda na TV
node tv_v2.js                    # estante (?tv=1) e modo Controle opcional nas outras plataformas
node tv_v3.js                    # retomada, barra de visualização, menu de legenda e foco das pills
node tv_v4.js                    # coluna do controle: pill <-> barra <-> botões e HUD oculta
node tv_v5.js                    # descida até o play, peek das sessões, barra da thumb e menu centrado
node tv_v6.js                    # pé do painel na borda e menu de legendas acima da HUD
node tv_v7.js                    # gaveta animada, thumbs no pé do painel e o pé voltando
node tv_v8.js                    # modal de configurações de legenda: pausa, aplica, presets e persiste
node tv_v9.js                    # alinhamento do pé das sessões e slider de volume à direita
node tv_v10.js                   # modal: presets no carrossel, HUD escondida, fontes do host, degradês
node tv_v11.js                   # painel sem borda, reset na linha dos presets, X só fora da TV
node tv_v12.js                   # modal navegável em modo TV (sem cabeçalho, foco no primeiro preset)
node tv_v13.js                   # pé das sessões atrás da HUD, só a faixa aberta passa na frente

# Pacote 0.3.x (UI montada, sem globais):
PLAYER_BASE=http://127.0.0.1:8099 PLAYER_LOCAL_PATH=/animes/<arquivo>.mkv node hud_v1.js
                                 # ícones únicos, sem mapa de peças, menu de legendas acima das pills,
                                 # pé + gaveta de sessões e modo TV sem X/tela cheia com setas navegando
node nav_v1.js                   # &tv=1: ↓ da fileira de baixo abre a gaveta e um ↓ só foca o slider;
                                 # telefone: arrastar abre/fecha a gaveta e 20 px não abrem
node deeplink_v1.js              # deep link ?hash=&index=&autoplay=1: abre no arquivo, espera ~30 s
node local_v1.js                 # arquivo da biblioteca (?local=<ref>) e o Fechar escondido no iframe
node report_v1.js                # &report= (POST a cada 15 s, pause, pagehide) e &translate=1 + OK alternando

# Pular abertura com o arquivo ainda baixando (fixture próprio, não precisa do app):
bash skip_fixture_media.sh       # 1422 s de HLS fMP4 em $TMPDIR/liveplay-skip-fixture (~1 min)
node skip_intro_target.js        # 10 apertos com a produção parada + 10 com a produção
                                 # chegando depois + arquivo completo; imprime o JSON medido

`lib_mount.js`, `lib_chrome.js` e `local_v1.js` rodam contra o **sandbox** (o token sai de
`infra/sandbox/.env`, em `PLAYER_TOKEN`) e precisam de um player com `LIBRARY_ROOT` apontando para uma biblioteca
que tenha o arquivo (`LOCAL_PATH`, padrão: o episódio de Tokyo Revengers do sandbox)
e do token do sandbox:

```bash
PLAYER_BASE=http://127.0.0.1:8498 PLAYER_TOKEN=<token> node local_v1.js
```
```

`smoke.js` mocka `/markers` para ter capítulos previsíveis; `home_add.js` mocka
`POST/GET /api/torrents` para não sujar o Transmission. Cada arquivo imprime
`TODOS OS CHECKS OK` ou a lista de falhas com os valores medidos.
