# Item 5 — throttle do transcode no playback

Leia `/home/ravi/AGENTS-DEVELOPMENT.md` inteiro antes de começar.

## Contrato

- Owner path: `app/stream.py` (somente a frente 2; nada da worktree `liveplay-item4`).
- Teste: `test/test_hls_throttle.py`.
- Problema: com o arquivo completo, o spawn não usa `-re`
  (`input_args` em `_spawn_locked`), então o ffmpeg transcodifica o episódio
  inteiro a ~100% de CPU mesmo quando o cliente já tem buffer de sobra.
- Requisito: pausar o encode quando o buffer produzido está muito à frente do
  consumido e retomar sob demanda quando um segmento novo é pedido.

## Mecanismo (dono único da decisão)

- Um único método de avaliação/thread decide e aplica a transição
  (`SIGSTOP`/`SIGCONT` no processo do remuxer); os pontos de chamada só o
  alimentam:
  1. tick do reaper existente (produção sem pedido novo), e
  2. pedido de segmento em `hls_path` (demanda nova do cliente).
- `buffer cheio` = segmentos produzidos (arquivos `segNNNNN.m4s` não vazios no
  out_dir) além do maior índice de segmento já pedido pelo cliente
  (`requested_segment`) >= `HLS_THROTTLE_AHEAD` (default 30 segmentos ≈ 120 s).
- Retoma quando: (a) o cliente pede um segmento ainda não produzido
  (pedido sob demanda), ou (b) o adiantamento cai a
  `HLS_THROTTLE_RESUME` (default 10 segmentos ≈ 40 s) — histerese contra flap.
- `HLS_THROTTLE=off` desliga (mesmo idioma de `HLS_WARM`).
- Matar um remuxer pausado (`_kill_locked`, caminho canônico único) envia
  `SIGCONT` antes de `SIGTERM`: processo parado não atende SIGTERM até retomar.
- Nada muda no argv do ffmpeg, na playlist servida, nem no segmentador de
  legendas (subtitle ffmpeg fica fora do throttle).

## Estados e transições (antes/durante/depois, asserção dupla)

| # | Transição | Antes (must exist / must NOT) | Durante | Depois |
|---|---|---|---|---|
| T1 | running → paused (ahead >= limite) | proc vivo sem sinal; `throttled` False | reaper avalia com ahead >= 30 | exatamente um SIGSTOP; `throttled` True; sem SIGCONT |
| T2 | paused → paused (ahead ainda alto) | `throttled` True | ticks/pedidos de playlist repetidos | nenhum SIGSTOP duplicado; segue parado |
| T3 | paused → running (pedido de segmento não produzido) | `throttled` True; segmento ausente | cliente pede `segNNNNN.m4s` além do produzido | exatamente um SIGCONT; `throttled` False; arquivo pode ser esperado pelo wait existente |
| T4 | paused → running (ahead cai ao resume) | `throttled` True; ahead > resume | cliente consome segmentos produzidos até ahead <= resume | SIGCONT uma vez; `throttled` False |
| T5 | running → running (ahead < limite) | proc vivo | ticks com ahead baixo | zero sinais; `throttled` False |
| T6 | paused → morto (`_kill_locked`) | `throttled` True | kill | SIGCONT antes do SIGTERM, nesta ordem |
| T7 | pedido não-segmento não resume | `throttled` True; ahead alto | pedido de `init.mp4`/playlist | sem SIGCONT; `requested_segment` intacto |
| T8 | throttle desligado | proc vivo; ahead alto | ticks | zero sinais mesmo com ahead alto |

## Critério de aceite (prova-alvo do item 5)

1. Buffer cheio: processo em estado T (parado) no `/proc/<pid>/status` e tempo
   de CPU (`utime+stime`) sem avançar enquanto pausado; volta a avançar após
   SIGCONT.
2. Segmento novo pedido: retomada por T3 sem travar o fluxo — o pedido entra
   no wait existente (`hls_ready_file`) com o encode já retomado.
3. RED antes / GREEN depois, asserções T1–T8 medindo antes/durante/depois.
4. Suíte do repo verde no gate (`scripts/gate.sh`), exceto falha pré-existente
   nomeada com prova.

## Ban-list

- Sem ciclo de vida de sessão (item 4 é do executor-1), sem pin/bump/deploy,
  sem merge/push, sem mexer no `master` nem na worktree do executor-1.
- Item E7 do BACKLOG (mux ffmpeg no tradutor) fora de escopo.
