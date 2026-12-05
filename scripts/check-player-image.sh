#!/usr/bin/env bash
# check-player-image.sh — verificação reproduzível da spec 01 (ffmpeg estático).
# Uso: scripts/check-player-image.sh [caminho-do-Dockerfile]
# Sem argumento, usa app/Dockerfile na raiz da worktree/repo.
set -uo pipefail

DOCKERFILE="${1:-app/Dockerfile}"
fail=0

pass() { printf 'PASS: %s\n' "$1"; }
bad()  { printf 'FAIL: %s\n' "$1"; fail=1; }

if [ ! -r "$DOCKERFILE" ]; then
  bad "Dockerfile legível: $DOCKERFILE"
  exit 1
fi

# Lê uma vez para funcionar também com process substitution (<(git show HEAD:...)).
content=$(cat "$DOCKERFILE")
normalized=$(printf '%s\n' "$content" | awk '{ if (sub(/\\$/, "")) printf "%s ", $0; else print $0 }')
fetch=$(printf '%s\n' "$content" | awk '
  /^[[:space:]]*FROM[[:space:]].*[[:space:]]AS[[:space:]]+fetch([[:space:]]|$)/ { in_fetch=1 }
  in_fetch && /^[[:space:]]*FROM[[:space:]]/ && $0 !~ /AS[[:space:]]+fetch/ { in_fetch=0 }
  in_fetch { print }
')

if printf '%s\n' "$content" | grep -Eq '^[[:space:]]*FROM[[:space:]].*[[:space:]]AS[[:space:]]+fetch([[:space:]]|$)'; then
  pass "estágio fetch presente (FROM ... AS fetch)"
else
  bad "estágio fetch ausente (FROM ... AS fetch)"
fi

if printf '%s\n' "$content" | grep -Eq '^[[:space:]]*ARG[[:space:]]+FFMPEG_URL=https://.*ffmpeg-release-amd64-static\.tar\.xz'; then
  pass "FFMPEG_URL HTTPS aponta para o tarball amd64-static"
else
  bad "FFMPEG_URL HTTPS do tarball amd64-static ausente"
fi

if printf '%s\n' "$fetch" | grep -Eq '(^|[[:space:]])curl([[:space:]]|$)'; then
  pass "download no estágio fetch usa curl"
else
  bad "curl ausente no estágio fetch"
fi

if printf '%s\n' "$fetch" | grep -Eq '(^|[[:space:]])tar[[:space:]]+-[a-zA-Z]*J'; then
  pass "extração no estágio fetch usa tar"
else
  bad "tar -xJ ausente no estágio fetch"
fi

if printf '%s\n' "$content" | grep -E 'COPY[[:space:]]+--from=fetch' | grep -Eq 'ffmpeg.*ffprobe.*/usr/local/bin/'; then
  pass "COPY --from=fetch copia ffmpeg e ffprobe para /usr/local/bin/"
else
  bad "COPY --from=fetch dos binários para /usr/local/bin/ ausente"
fi

if printf '%s\n' "$normalized" | grep -E 'apt-get[[:space:]]+install' | grep -Eq '(^|[[:space:]])ca-certificates([[:space:]]|$)'; then
  pass "ca-certificates continua instalado via apt"
else
  bad "ca-certificates não está mais no apt"
fi

if printf '%s\n' "$normalized" | grep -E 'apt-get[[:space:]]+install' | grep -Eq '(^|[[:space:]])ffmpeg([[:space:]]|$)'; then
  bad "apt-get install ainda instala ffmpeg"
else
  pass "nenhum apt-get install instala ffmpeg"
fi

if [ "$fail" -eq 0 ]; then
  printf 'OK: spec 01 verificada (7/7 itens).\n'
  exit 0
fi

printf 'RESULTADO: verificacao falhou.\n'
exit 1
