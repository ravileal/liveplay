#!/usr/bin/env bash
# smoke.sh — teste de fumaça E2E do torrent-play-poc.
#
#   1. espera /api/health (até 60 s), valida versão/contrato no body e nos
#      headers contra VERSION/CONTRACT da release (EXPECTED_VERSION/
#      EXPECTED_CONTRACT sobrescrevem)
#   2. POST do magnet do Big Buck Bunny em /api/torrents e captura do hash
#   3. poll de /api/torrents até percentDone > 0.02 (até 180 s, progresso a cada 5 s)
#   4. escolhe o maior arquivo de vídeo do torrent
#   5. range request de 1 MiB em /stream/{hash}/{index} -> 206 + 1 MiB
#   6. /hls/{hash}/{index}/index.m3u8 com #EXTINF (até 120 s) e primeiro segmento > 0 bytes
#   7. tabela PASS/FAIL com tempos e percentDone observado em cada passo
#
# Sintel.mp4 não serve para este teste: o moov fica depois do mdat e o HLS só começa no fim do download.
#
# Uso:  bash test/smoke.sh
# Env:  BASE_URL (default http://localhost:8099), MAGNET, OUT_BIN (/tmp/smoke.bin),
#       EXPECTED_VERSION, EXPECTED_CONTRACT
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
BASE_URL="${BASE_URL:-http://localhost:8099}"
MAGNET="${MAGNET:-magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=udp%3A%2F%2Ftracker.empire-js.us%3A1337&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F}"
OUT_BIN="${OUT_BIN:-/tmp/smoke.bin}"
EXPECTED_VERSION="${EXPECTED_VERSION:-$(tr -d '[:space:]' < "$ROOT/VERSION")}"
EXPECTED_CONTRACT="${EXPECTED_CONTRACT:-$(tr -d '[:space:]' < "$ROOT/CONTRACT")}"
RANGE_SIZE=1048576

TMP_DIR="$(mktemp -d)"
TORRENTS_JSON="$TMP_DIR/torrents.json"
HASH=""
INDEX=""
FILE_LEN=""
ROWS=()

cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

now() { date +%s; }
ms() { date +%s%3N; }
secs_between() { # ms_start -> "12.345"
  local d=$(($(ms) - $1))
  printf '%d.%03d' $((d / 1000)) $((d % 1000))
}

record() { ROWS+=("$1|$2|$3|$4|$5"); }

print_table() {
  echo
  printf '%-6s | %-32s | %9s | %7s | %s\n' "STATUS" "PASSO" "TEMPO(s)" "DONE%" "DETALHE"
  printf '%s\n' "---------|----------------------------------|-----------|---------|------------------------------"
  local row status step secs pct detail
  for row in "${ROWS[@]}"; do
    IFS='|' read -r status step secs pct detail <<<"$row"
    printf '%-6s | %-32s | %9s | %7s | %s\n' "$status" "$step" "$secs" "$pct" "$detail"
  done
  echo
}

die_with_table() { # status step secs pct detail
  record "$@"
  print_table
  echo "RESULTADO: FAIL"
  exit 1
}

get_torrents() { curl -fsS --max-time 15 "$BASE_URL/api/torrents" -o "$TORRENTS_JSON"; }

percent_done() { # imprime percentDone (fração, 6 casas) do HASH; vazio se ausente
  python3 - "$TORRENTS_JSON" "$HASH" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
h = sys.argv[2].lower()
for t in data.get("torrents", []):
    if str(t.get("hash", "")).lower() == h:
        print("%.6f" % float(t.get("percentDone") or 0))
        sys.exit(0)
sys.exit(1)
PY
}

pct_label() { # 0.051234 -> "5.12"
  if [ -z "${1:-}" ]; then echo "?"; return; fi
  python3 -c 'print("%.2f" % (float(__import__("sys").argv[1]) * 100))' "$1"
}

pct_gt() { # frac > limiar ?
  python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) > float(sys.argv[2]) else 1)' "$1" "$2"
}

refresh_pct() { # atualiza a variável global PCT (fração) a partir do servidor
  local p=""
  if get_torrents 2>/dev/null; then
    p="$(percent_done || true)"
  fi
  PCT="${p:-${PCT:-}}"
}

PCT=""
START_ALL=$(ms)

echo "== torrent-play-poc / smoke test =="
echo "   serviço: $BASE_URL"
echo "   magnet : ${MAGNET:0:80}..."
echo

# ---------------------------------------------------------------------------
# 1. health
# ---------------------------------------------------------------------------
HEALTH_JSON="$TMP_DIR/health.json"
HEALTH_HEADERS="$TMP_DIR/health.headers"
T0=$(ms)
DEADLINE=$(($(now) + 60))
while ! curl -fsS --max-time 5 -D "$HEALTH_HEADERS" -o "$HEALTH_JSON" "$BASE_URL/api/health"; do
  if [ "$(now)" -ge "$DEADLINE" ]; then
    die_with_table FAIL "1. /api/health" "$(secs_between "$T0")" "?" "sem resposta em 60 s"
  fi
  sleep 1
done
if ! HEALTH_ERR=$(python3 - "$HEALTH_JSON" "$HEALTH_HEADERS" "$EXPECTED_VERSION" "$EXPECTED_CONTRACT" 2>&1 <<'PY'
import json, sys

path, headers_path, expected_version, expected_contract = sys.argv[1:5]
try:
    with open(path, encoding="utf-8") as fh:
        payload = json.load(fh)
except Exception as exc:
    print("health não é JSON: %s" % exc)
    sys.exit(1)
if not isinstance(payload, dict):
    print("health não é objeto JSON")
    sys.exit(1)
if payload.get("ok") is not True:
    print("ok=%r (esperado true)" % (payload.get("ok"),))
    sys.exit(1)
if payload.get("version") != expected_version:
    print("version=%r (esperado %r)" % (payload.get("version"), expected_version))
    sys.exit(1)
contract = payload.get("contract")
try:
    expected_int = int(expected_contract)
except ValueError:
    print("EXPECTED_CONTRACT inválido: %r" % expected_contract)
    sys.exit(1)
if isinstance(contract, bool) or not isinstance(contract, int) or contract != expected_int:
    print("contract=%r (esperado %d)" % (contract, expected_int))
    sys.exit(1)
headers = {}
with open(headers_path, encoding="utf-8", errors="replace") as fh:
    for line in fh:
        if ":" in line:
            key, value = line.split(":", 1)
            headers[key.strip().lower()] = value.strip()
if headers.get("x-player-version") != expected_version:
    print("X-Player-Version=%r (esperado %r)"
          % (headers.get("x-player-version"), expected_version))
    sys.exit(1)
if headers.get("x-player-contract") != str(expected_int):
    print("X-Player-Contract=%r (esperado %d)"
          % (headers.get("x-player-contract"), expected_int))
    sys.exit(1)
PY
); then
  die_with_table FAIL "1. /api/health" "$(secs_between "$T0")" "?" \
    "health/contrato divergente: $(printf '%s' "$HEALTH_ERR" | head -c 160)"
fi
HEALTH_S=$(secs_between "$T0")
record PASS "1. /api/health" "$HEALTH_S" "n/a" "versão $EXPECTED_VERSION, contrato $EXPECTED_CONTRACT, headers ok"
echo "   [1] health OK ($EXPECTED_VERSION / contrato $EXPECTED_CONTRACT) em ${HEALTH_S}s"

# ---------------------------------------------------------------------------
# 2. POST do magnet
# ---------------------------------------------------------------------------
T0=$(ms)
PAYLOAD=$(python3 -c 'import json,sys; print(json.dumps({"magnet": sys.argv[1]}))' "$MAGNET")
RESP_FILE="$TMP_DIR/post.json"
HTTP_CODE=$(curl -sS --max-time 90 -X POST -H 'Content-Type: application/json' \
  --data "$PAYLOAD" -o "$RESP_FILE" -w '%{http_code}' "$BASE_URL/api/torrents") && CURL_RC=0 || CURL_RC=$?
CODE="$HTTP_CODE"
if [ "$CURL_RC" -ne 0 ]; then
  die_with_table FAIL "2. POST /api/torrents" "$(secs_between "$T0")" "?" "curl falhou (rc=$CURL_RC)"
fi
if [ "$CODE" != "200" ] && [ "$CODE" != "201" ]; then
  die_with_table FAIL "2. POST /api/torrents" "$(secs_between "$T0")" "?" "HTTP $CODE: $(head -c 200 "$RESP_FILE" 2>/dev/null)"
fi
HASH=$(python3 - "$RESP_FILE" <<'PY'
import json, sys
try:
    print(json.load(open(sys.argv[1]))["hash"])
except Exception as exc:
    sys.exit("resposta sem hash: %s" % exc)
PY
) || die_with_table FAIL "2. POST /api/torrents" "$(secs_between "$T0")" "?" "resposta inválida"
NAME=$(python3 - "$RESP_FILE" <<'PY'
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("name") or "?")
except Exception:
    print("?")
PY
)
POST_S=$(secs_between "$T0")
record PASS "2. POST /api/torrents" "$POST_S" "0.00" "hash ${HASH:0:12}… ($NAME)"
echo "   [2] magnet aceito em ${POST_S}s — hash=$HASH"

# ---------------------------------------------------------------------------
# 3. progresso > 2 %
# ---------------------------------------------------------------------------
T0=$(ms)
STEP_START=$(now)
DEADLINE=$((STEP_START + 180))
NEXT_REPORT=$((STEP_START + 5))
PCT=""
while :; do
  refresh_pct
  if [ -n "$PCT" ] && pct_gt "$PCT" 0.02; then break; fi
  if [ "$(now)" -ge "$DEADLINE" ]; then
    die_with_table FAIL "3. percentDone > 2%" "$(secs_between "$T0")" "$(pct_label "$PCT")" "timeout de 180 s"
  fi
  if [ "$(now)" -ge "$NEXT_REPORT" ]; then
    printf '   [3] %ss — percentDone=%s%%\n' "$(( $(now) - STEP_START ))" "$(pct_label "$PCT")"
    NEXT_REPORT=$(($(now) + 5))
  fi
  sleep 2
done
PROGRESS_S=$(secs_between "$T0")
PCT_LABEL=$(pct_label "$PCT")
record PASS "3. percentDone > 2%" "$PROGRESS_S" "$PCT_LABEL" "baixando"
echo "   [3] percentDone=${PCT_LABEL}% em ${PROGRESS_S}s"

# ---------------------------------------------------------------------------
# 4. maior arquivo de vídeo
# ---------------------------------------------------------------------------
T0=$(ms)
get_torrents || die_with_table FAIL "4. maior arquivo de vídeo" "0.000" "$PCT_LABEL" "GET /api/torrents falhou"
PICK=$(python3 - "$TORRENTS_JSON" "$HASH" <<'PY'
import json, sys
VIDEO = (".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v", ".ts", ".mpg", ".mpeg")
data = json.load(open(sys.argv[1]))
h = sys.argv[2].lower()
for t in data.get("torrents", []):
    if str(t.get("hash", "")).lower() != h:
        continue
    files = t.get("files") or []
    vids = [f for f in files if str(f.get("name", "")).lower().endswith(VIDEO)]
    if not vids:
        sys.exit("nenhum arquivo de vídeo entre %d arquivos" % len(files))
    best = max(vids, key=lambda f: int(f.get("length") or 0))
    print("%s %s %s" % (best["index"], int(best.get("length") or 0), best.get("name", "?")))
    break
else:
    sys.exit("torrent %s não encontrado" % h)
PY
) || die_with_table FAIL "4. maior arquivo de vídeo" "$(secs_between "$T0")" "$PCT_LABEL" "seleção falhou"
read -r INDEX FILE_LEN FILE_NAME <<<"$PICK"
record PASS "4. maior arquivo de vídeo" "$(secs_between "$T0")" "$PCT_LABEL" "index=$INDEX $(basename "$FILE_NAME") $((FILE_LEN / 1048576)) MiB"
echo "   [4] arquivo index=$INDEX ($FILE_NAME, $FILE_LEN bytes)"

# ---------------------------------------------------------------------------
# 5. range request de 1 MiB
# ---------------------------------------------------------------------------
T0=$(ms)
refresh_pct
PCT_LABEL=$(pct_label "$PCT")
EXPECT=$RANGE_SIZE
if [ "$FILE_LEN" -lt "$EXPECT" ]; then EXPECT=$FILE_LEN; fi
HTTP_CODE=$(curl -sS --max-time 180 -r 0-1048575 -o "$OUT_BIN" -w '%{http_code}' \
  "$BASE_URL/stream/$HASH/$INDEX") && CURL_RC=0 || CURL_RC=$?
CODE="$HTTP_CODE"
GOT=$(stat -c %s "$OUT_BIN" 2>/dev/null || echo 0)
if [ "$CURL_RC" -ne 0 ]; then
  die_with_table FAIL "5. /stream range 0-1048575" "$(secs_between "$T0")" "$PCT_LABEL" \
    "curl rc=$CURL_RC, $GOT/$EXPECT bytes (corpo truncado)"
fi
if [ "$CODE" != "206" ]; then
  die_with_table FAIL "5. /stream range 0-1048575" "$(secs_between "$T0")" "$PCT_LABEL" "HTTP $CODE (esperado 206)"
fi
if [ "$GOT" != "$EXPECT" ]; then
  die_with_table FAIL "5. /stream range 0-1048575" "$(secs_between "$T0")" "$PCT_LABEL" "$GOT bytes (esperado $EXPECT)"
fi
record PASS "5. /stream range 0-1048575" "$(secs_between "$T0")" "$PCT_LABEL" "206, $GOT bytes"
echo "   [5] range OK: 206, $GOT bytes em $(secs_between "$T0")s"

# ---------------------------------------------------------------------------
# 6. HLS: playlist com #EXTINF + primeiro segmento não vazio
# ---------------------------------------------------------------------------
T0=$(ms)
PLAYLIST="$TMP_DIR/index.m3u8"
URL="$BASE_URL/hls/$HASH/$INDEX/index.m3u8"
DEADLINE=$(($(now) + 120))
while :; do
  if curl -fsS --max-time 10 "$URL" -o "$PLAYLIST" 2>/dev/null && grep -q '^#EXTINF' "$PLAYLIST"; then
    break
  fi
  if [ "$(now)" -ge "$DEADLINE" ]; then
    die_with_table FAIL "6. HLS playlist" "$(secs_between "$T0")" "$(pct_label "$PCT")" "sem #EXTINF em 120 s"
  fi
  sleep 2
done
HLS_S=$(secs_between "$T0")
SEG=$(grep -v '^#' "$PLAYLIST" | tr -d '\r' | grep -v '^[[:space:]]*$' | head -n1)
if [ -z "$SEG" ]; then
  die_with_table FAIL "6. HLS playlist" "$HLS_S" "$(pct_label "$PCT")" "playlist sem segmento"
fi
SEG_FILE="$TMP_DIR/seg.bin"
SEG_CODE=$(curl -sS --max-time 60 -o "$SEG_FILE" -w '%{http_code}' \
  "$BASE_URL/hls/$HASH/$INDEX/$SEG") && SEG_RC=0 || SEG_RC=$?
SEG_SIZE=$(stat -c %s "$SEG_FILE" 2>/dev/null || echo 0)
SEGS=$(grep -c '^#EXTINF' "$PLAYLIST" || true)
if [ "$SEG_RC" -ne 0 ] || [ "$SEG_CODE" != "200" ] || [ "$SEG_SIZE" -le 0 ]; then
  die_with_table FAIL "6. HLS segmento" "$HLS_S" "$(pct_label "$PCT")" "$SEG HTTP $SEG_CODE rc=$SEG_RC, $SEG_SIZE bytes"
fi
record PASS "6. HLS playlist + segmento" "$HLS_S" "$(pct_label "$PCT")" "$SEGS segmento(s), $SEG=$SEG_SIZE bytes"
echo "   [6] HLS OK: $SEGS segmento(s), $SEG com $SEG_SIZE bytes"

# ---------------------------------------------------------------------------
# 7. tabela final
# ---------------------------------------------------------------------------
record PASS "7. total" "$(secs_between "$START_ALL")" "$(pct_label "$PCT")" "playback com download em curso"
print_table
echo "RESULTADO: PASS"
echo "bin do range preservado em $OUT_BIN ($(stat -c %s "$OUT_BIN") bytes)"
exit 0
