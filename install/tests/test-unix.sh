#!/usr/bin/env bash
# Behaviour tests for install/install.sh and the librechat command, with a stand-in for Docker
# (stub-docker.py). Usage: test-unix.sh [1/2 | 2/2 | name-pattern]
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd -P)"
SCRIPT="${INSTALL_SH:-$REPO/install/install.sh}"
PIN_ENV="$REPO/install/pin.env"
SELECT="${1:-*}"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/lc-tests.XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
trap 'chmod -R u+rwx "$ROOT" 2>/dev/null; rm -rf "$ROOT"' EXIT
PASSED=0 FAILED=0 TEST=""

ok() { PASSED=$((PASSED + 1)); }
bad() {
  FAILED=$((FAILED + 1))
  printf 'FAIL %s: %s\n' "$TEST" "$1" >&2
  printf '%s\n' "${OUT:-}" | tail -n 25 | sed 's/^/    | /' >&2
}
eq() { if [ "$1" = "$2" ]; then ok; else bad "$3 (got: $1, expected: $2)"; fi; }
has() { case "$OUT" in *"$1"*) ok ;; *) bad "the output does not say: $1" ;; esac; }
hasnt() { case "$OUT" in *"$1"*) bad "the output says: $1" ;; *) ok ;; esac; }
yes() { local text="$1"; shift; if "$@" >/dev/null 2>&1; then ok; else bad "$text"; fi; }
no() { local text="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$text"; else ok; fi; }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print $1}'; }
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
val() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

# ---------------------------------------------------------------- fixtures

BIN="$ROOT/bin" H="$ROOT/home" S="$ROOT/state" MIRROR="$ROOT/mirror" D="$ROOT/home/chat"
OLD=v0.8.9 NEW=v0.9.0
mkdir -p "$BIN" "$MIRROR"
cp "$REPO/install/tests/stub-docker.py" "$BIN/docker"
chmod +x "$BIN/docker"

# curl: the health address answers when the API container runs a version that is not in "sick". The public settings are
# the ones that this container was made with, or the content of the file "config".
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
for url in "$@"; do case "$url" in http://127.0.0.1:*)
  if python3 - "$STUB_STATE" "$url" <<'PY'
import json, sys
sick = open(sys.argv[1] + "/sick").read().split()
up = [c for c in json.load(open(sys.argv[1] + "/containers.json")) if c["service"] == "api" and c["running"]]
if not up or any(s in up[0]["image"] for s in sick): sys.exit(1)
if sys.argv[2].endswith("/api/config"):
    try: print(open(sys.argv[1] + "/config").read())
    except OSError: print('{"appTitle":"LibreChat","registrationEnabled":%s,"socialLoginEnabled":false}' % str(up[0].get("signup", False)).lower())
PY
  then case "$url" in */api/config) ;; *) printf 200 ;; esac
  else case "$url" in */api/config) exit 22 ;; *) printf 503 ;; esac; fi; exit 0 ;;
esac; done
exec "$REAL_CURL" "$@"
EOF
# mv, rm and sync can kill the command too: that is where a kill between two steps lands.
for tool in mv rm sync; do
  cat > "$BIN/$tool" <<EOF
#!/usr/bin/env bash
hit() { [ -n "\${STUB_KILL:-}" ] && [ "\${STUB_KILL_WHEN:-before}" = "\$1" ] && [[ "$tool \$LINE" == \$STUB_KILL ]]; }
LINE="\$*"
if hit before; then kill -9 "\$(sed -n 's/^PID=//p' "\$STUB_INSTALL/.librechat.lock")"; exit 137; fi
"$(command -v $tool)" "\$@"; rc=\$?
if hit after; then kill -9 "\$(sed -n 's/^PID=//p' "\$STUB_INSTALL/.librechat.lock")"; fi
exit \$rc
EOF
done
# getent: the group of the test user has the members in GROUP_MEMBERS.
cat > "$BIN/getent" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = group ]; then echo "g:x:$2:${GROUP_MEMBERS:-}"; else echo "$(id -un):x:$(id -u):$(id -g)::/:/bin/sh"; echo "daemon:x:1:1::/:/bin/sh"; fi
EOF
chmod +x "$BIN"/*
export REAL_CURL STUB_STATE="$S" STUB_INSTALL="$D" LIBRECHAT_RAW_BASE_URL="file://$MIRROR"
REAL_CURL="$(command -v curl)"
export LIBRECHAT_POLL_INTERVAL=1 LIBRECHAT_MIN_DISK_MB=1 LIBRECHAT_BACKUP_MIN_FREE_MB=1

commit="$(val "$PIN_ENV" RELEASE_COMMIT)"
OLD_COMMIT="$(val "$PIN_ENV" PREVIOUS_COMMIT)"
for c in "$commit" "$OLD_COMMIT"; do
  mkdir -p "$MIRROR/$c"
  for f in docker-compose.yml .env.example; do
    git -C "$REPO" show "$c:$f" > "$MIRROR/$c/$f" || { echo "The tests need this commit. Run: git fetch --depth=1 origin $c" >&2; exit 1; }
  done
done
printf '# old release\n' >> "$MIRROR/$OLD_COMMIT/docker-compose.yml"
make_pin() { # SRC VERSION COMMIT DEST
  sed -e "s/^RELEASE_VERSION=.*/RELEASE_VERSION=$2/" -e "s/^RELEASE_COMMIT=.*/RELEASE_COMMIT=$3/" \
    -e "s/^COMPOSE_SHA256=.*/COMPOSE_SHA256=$(sha "$MIRROR/$3/docker-compose.yml")/" \
    -e "s/^ENV_EXAMPLE_SHA256=.*/ENV_EXAMPLE_SHA256=$(sha "$MIRROR/$3/.env.example")/" \
    -e "s/^\(IMAGE_API=.*librechat\):[^@]*/\1:$2/" "$1" > "$4"
}
OLD_PIN="$ROOT/old.env" NEW_PIN="$ROOT/new.env"
make_pin "$PIN_ENV" "$NEW" "$commit" "$NEW_PIN"
make_pin "$PIN_ENV" "$OLD" "$OLD_COMMIT" "$OLD_PIN"
export LIBRECHAT_PIN_URL="file://$NEW_PIN"

run() { # runs any command line like a fresh terminal of the user
  set +e
  OUT="$(cd "$ROOT" && env HOME="$H" PATH="$BIN:$PATH" "$@" 2>&1 </dev/null)"
  RC=$?
  set -e
}
lc() { run "$H/bin/librechat" "$@"; }
install() { run bash "$SCRIPT" --dir "$D" --bin-dir "$H/bin" "$@"; }
typed() { # EARLY QUESTION ANSWER args...: in a terminal, see type-keys.py
  local early="$1" question="$2" answer="$3"
  shift 3
  run python3 "$REPO/install/tests/type-keys.py" "$early" "$question" "$answer" "$H/bin/librechat" "$@"
}
killed() { # GLOB WHEN command...: the command is killed at this point
  local glob="$1" when="$2"
  shift 2
  run env STUB_KILL="$glob" STUB_KILL_WHEN="$when" "$H/bin/librechat" "$@"
  if [ "$RC" -eq 137 ]; then ok; else bad "was not killed at: $glob (exit $RC)"; fi
}
printed() { # runs the command that was printed after the last "run:" line, exactly as shown
  local line
  line="$(printf '%s\n' "$OUT" | awk '/run:$/ {take = 1; next} take {sub(/^ +/, ""); last = $0; take = 0} END {print last}')"
  [ -n "$line" ] || { bad "no command was printed"; return; }
  run bash -c "$line"
}

data() { # LETTER: puts this content in every store, as the app would
  printf '%s\n' "$1" > "$S/live-mongo"
  printf '%s\n' "$1" > "$S/live-pg"
  for d in "$S/live-data" "$D/images" "$D/uploads"; do rm -rf "$d"; mkdir -p "$d/sub"; printf '%s\n' "$1" > "$d/sub/only-$1"; done
}
stores() { # what every store holds, for example "A A A A A"
  local d
  printf '%s %s' "$(tr '\n' '+' < "$S/live-mongo")" "$(tr '\n' '+' < "$S/live-pg")"
  for d in "$S/live-data" "$D/images" "$D/uploads"; do printf ' %s' "$(cd "$d" && find . -type f | sort | tr '\n' ' ')"; done
}
expect() { # LETTER: every store holds exactly this
  local l="$1" f="./sub/only-$1"
  eq "$(stores)" "$l+ $l+ $f  $f  $f " "the stores hold exactly $l"
}
running() { python3 -c 'import json,sys; print(" ".join(sorted(c["service"] for c in json.load(open(sys.argv[1])) if c["running"])))' "$S/containers.json"; }
add_container() { # JSON fields: one more container of this install
  python3 - "$S/containers.json" "$(val "$D/.librechat-managed" PROJECT_NAME)" "$1" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); c.append({"project": sys.argv[2], "image": "b", "running": True, **json.loads(sys.argv[3])})
json.dump(c, open(sys.argv[1], "w"))
PY
}
no_containers() { printf '[]' > "$S/containers.json"; }
changes() { grep -cE 'docker (stop|rm|start)|compose.* (up|exec|run) ' "$S/docker.log" || true; }
tree() { (cd "$1" && find . ! -name '.librechat.lock*' -exec ls -ld {} + && find . -type f -exec cat {} + | cksum); }
api_version() { python3 -c 'import json,sys; print("".join(c["image"].split(":")[1].split("@")[0] for c in json.load(open(sys.argv[1])) if c["service"]=="api" and c["running"]))' "$S/containers.json"; }
ALL="admin-panel api meilisearch mongodb rag_api vectordb"
phase() { printf '%s:%s' "$(val "$D/.librechat-journal" OP)" "$(val "$D/.librechat-journal" PHASE)"; }
no_journal() { no "unfinished work is still recorded" test -e "$D/.librechat-journal"; }
agrees() { # VERSION: the message, version, status and the running image say the same
  eq "$(api_version)" "$1" "running image"
  lc version; eq "$OUT" "$1" "librechat version"
  lc status; has "Installed:   $1"; has "Running:     $1"; hasnt "Warning"
}
# shellcheck disable=SC2012
newest() { ls -t "$D"/backups/"$1"*.tar.gz 2>/dev/null | head -n 1; }
imports() { grep -c mongorestore "$S/docker.log" || true; }
repack() { # ARCHIVE DEST command...: unpack, run the command inside, write the manifest again, pack
  local src="$1" dest="$2" dir="$ROOT/repack" k f
  shift 2
  rm -rf "$dir"; mkdir "$dir"; tar -xzf "$src" -C "$dir"
  (cd "$dir" && eval "$*")
  for k in ENV:env PIN:pin.env COMPOSE:docker-compose.yml OVERRIDE:docker-compose.override.yml OVERRIDE_YAML:docker-compose.override.yaml LIBRECHAT_YAML:librechat.yaml \
    UPLOADS:uploads.tar.gz IMAGES:images.tar.gz DATA:librechat-data.tar.gz; do
    f="$dir/${k#*:}"
    grep -v "^SHA256_${k%%:*}=" "$dir/manifest.env" > "$dir/m" && mv "$dir/m" "$dir/manifest.env"
    [ ! -e "$f" ] || printf 'SHA256_%s=%s\n' "${k%%:*}" "$(sha "$f")" >> "$dir/manifest.env"
  done
  tar -C "$dir" -czf "$dest" .
}

reset_state() {
  chmod -R u+rwx "$H" "$S" 2>/dev/null || true
  rm -rf "$H" "$S"
  mkdir -p "$H" "$S/live-data"
  printf '[]' > "$S/containers.json"
  : > "$S/volumes"; : > "$S/sick"; : > "$S/live-mongo"; : > "$S/live-pg"; : > "$S/docker.log"
}
fresh() { # an installed old release with data A and backup $A of it, then live data B
  chmod -R u+rwx "$H" "$S" 2>/dev/null || true
  rm -rf "$H" "$S"
  cp -Rp "$ROOT/template/home" "$H"
  cp -Rp "$ROOT/template/state" "$S"
  A="$D/backups/a.tar.gz"
}

# ---------------------------------------------------------------- tests: install

t_install() {
  reset_state
  printf 'librechat_pgdata2\n' > "$S/volumes"
  touch "$ROOT/before"
  install --pin-file "$NEW_PIN" --port 4080
  eq "$RC" 0 "install"
  has "The first account is the admin"; has "ALLOW_REGISTRATION=false"
  eq "$(mode "$D") $(mode "$D/.env") $(mode "$H/bin/librechat")" "700 600 755" "modes"
  local name; name="$(val "$D/.env" COMPOSE_PROJECT_NAME)"
  yes "own project name" grep -Eqx 'librechat-[0-9a-f]{8}' <<< "$name"
  eq "$(val "$D/.env" PORT) $(val "$D/.env" DOMAIN_CLIENT)" "4080 http://localhost:4080" "port"
  eq "$(val "$D/.env" CREDS_KEY | wc -c | tr -d ' ')" 65 "generated secret"
  eq "$(grep -B1 '^SCHEDULES_SINGLE_PROCESS=' "$D/.env")" "# Only right while one LibreChat process uses this database."$'\n'"SCHEDULES_SINGLE_PROCESS=true" "scheduled chats"
  agrees "$NEW"
  hasnt "older than 28"
  eq "$(find "${TMPDIR:-/tmp}/" -maxdepth 1 -name 'librechat-*.??????' -newer "$ROOT/before")" "" "temp files stay"
}
t_old_docker() {
  reset_state
  LIBRECHAT_OS_OVERRIDE=Linux STUB_ENGINE_VERSION=27.5.1 install --pin-file "$NEW_PIN"
  eq "$RC" 0 "install"; has "Warning: Docker Engine 27.5.1 is older than 28"
}
NEXT_LINE_URI=$'MONGO_URI:\n        mongodb://db.example.com/LibreChat'
t_schedules_setting_of_the_user() {
  local line own
  for line in "SCHEDULES_SINGLE_PROCESS=false" ""; do
    fresh
    grep -v '^SCHEDULES_SINGLE_PROCESS=' "$D/.env" > "$ROOT/e"; printf '%s\n' "$line" >> "$ROOT/e"; cat "$ROOT/e" > "$D/.env"
    lc backup "$H/own.tar.gz"
    install; eq "$RC" 0 "rerun"; eq "$(sha "$D/.env")" "$(sha "$ROOT/e")" "rerun with '$line'"
    echo 'SCHEDULES_SINGLE_PROCESS=true' >> "$D/.env"
    lc restore "$H/own.tar.gz" --yes; eq "$RC" 0 "restore"; eq "$(grep '^SCHEDULES' "$D/.env" || true)" "$line" "the .env of the backup"
  done
  # Killed before .env was written; then the user adds an own database, also in a file with the other name.
  local name=docker-compose.override.yml
  for own in '- MONGO_URI=mongodb://db.example.com/LibreChat' "$NEXT_LINE_URI"; do
    reset_state
    run env STUB_KILL="mv *env.new $D/.env" bash "$SCRIPT" --dir "$D" --bin-dir "$H/bin" --pin-file "$NEW_PIN"; eq "$RC" 137 "killed"
    rm "$D/docker-compose.override.yml"
    printf 'services:\n  api:\n    environment:\n      %s\n' "$own" > "$D/$name"
    install --pin-file "$NEW_PIN"; eq "$RC" 0 "install"; no "written with an external database: $own" grep -q '^SCHEDULES' "$D/.env"
    eq "$(val "$D/.env" COMPOSE_FILE)" "docker-compose.yml:docker-compose.pin.yml:$name" "files of plain docker compose"
    name=docker-compose.override.yaml
  done
}
t_embedded_pin() {
  eq "$(awk "/^DEFAULT_PIN_ENV='/{f=1; sub(/^DEFAULT_PIN_ENV='/, \"\")} f{l=\$0; e=sub(/'\$/, \"\", l); print l; if (e) exit}" "$SCRIPT")" "$(cat "$PIN_ENV")" "pin in the script"
  eq "$(val "$PIN_ENV" COMPOSE_SHA256) $(val "$PIN_ENV" ENV_EXAMPLE_SHA256)" \
    "$(sha "$MIRROR/$commit/docker-compose.yml") $(sha "$MIRROR/$commit/.env.example")" "hashes of the pinned commit"
}
t_cut_download() {
  reset_state
  head -c 60000 "$SCRIPT" > "$ROOT/cut.sh"
  run bash "$ROOT/cut.sh" --dir "$D"
  no "a cut script did something" test -e "$D"
}
t_install_refusals() {
  reset_state
  sed 's/^COMPOSE_SHA256=.*/COMPOSE_SHA256='"$(printf '%064d' 0)"'/' "$NEW_PIN" > "$ROOT/p"
  install --pin-file "$ROOT/p"; has "SHA-256 verification failed"; no "folder was made" test -e "$D/.env"
  LIBRECHAT_BUSY_PORTS=3080 install --pin-file "$NEW_PIN"; has "already in use"
  STUB_COMPOSE_VERSION=2.20.0 install --pin-file "$NEW_PIN"; has "too old"
  STUB_FAIL='docker info' STUB_FAIL_TEXT='permission denied' install --pin-file "$NEW_PIN"; has "usermod -aG docker"
  printf '[{"id":"x","service":"api","project":"other","name":"LibreChat","image":"i","running":true}]' > "$S/containers.json"
  install --pin-file "$NEW_PIN"; has "already exists (Compose project: other)"
}
t_folders() {
  reset_state
  mkdir -p "$D"; chmod 777 "$D"
  install --pin-file "$NEW_PIN"; eq "$RC" 1 "folder open to everybody"; has "Everybody can write"
  chmod 755 "$D"; echo x > "$D/docker-compose.yml"
  install --pin-file "$NEW_PIN"; has "was not made by this installer"
  rm "$D/docker-compose.yml"
  mkdir -p "$H/bin"; chmod 777 "$H/bin"
  install --pin-file "$NEW_PIN"; has "Everybody can write to the command folder"
  chmod 775 "$H/bin"; echo 'echo other' > "$H/bin/librechat"
  install --pin-file "$NEW_PIN"; has "is another program"
  rm "$H/bin/librechat"
  install --pin-file "$NEW_PIN"; eq "$RC" 0 "a command folder with group write is fine"
  chmod 755 "$D"; chmod 777 "$H/bin"
  lc doctor; has "chmod 700"; has "Everybody can write to the command folder"
}
t_rerun() {
  fresh
  cp "$D/.env" "$ROOT/env"
  chmod 755 "$D"
  printf '#!/bin/sh\n# LibreChat local stack installer and CLI\necho old command\n' > "$H/bin/librechat"
  rm "$D/docker-compose.yml"
  install
  eq "$RC" 0 "rerun"
  eq "$(cat "$D/.env")" "$(cat "$ROOT/env")" ".env stays"
  eq "$(mode "$D")" 700 "mode of the folder"
  yes "Compose file is back" test -f "$D/docker-compose.yml"
  expect B
  agrees "$OLD"
}
t_line_break() {
  fresh
  local before; before="$(cat "$S/docker.log")"
  lc backup "$H/a
b.tar.gz"; eq "$RC" 1 "line break"; has "line break"
  run bash "$SCRIPT" --dir "$H/a
b"; has "line break"
  eq "$(cat "$S/docker.log")" "$before" "Docker was not asked"
}

# ---------------------------------------------------------------- tests: pin and privacy

t_pin_rules() {
  fresh
  local n=0 rule
  while IFS= read -r rule; do
    n=$((n + 1))
    sed "$rule" "$NEW_PIN" > "$ROOT/p$n"
    lc update --pin-file "$ROOT/p$n"
    eq "$RC" 1 "pin accepted: $rule"
  done <<'EOF'
s#^IMAGE_API=ghcr.io/librechat-ai/librechat:#IMAGE_API=ghcr.io/librechat-ai/librechat-fork:#
s#^IMAGE_MONGODB=docker.io/library/mongo:#IMAGE_MONGODB=docker.io/someone/mongo:#
s#^\(IMAGE_RAG_API=.*\)@sha256.*#\1#
s#^RELEASE_VERSION=.*#RELEASE_VERSION=v9.9.9-/../../images/leak#
s#^RELEASE_VERSION=.*#RELEASE_VERSION=v0.8.9.1#
EOF
  eq "$(api_version)" "$OLD" "still the old version"
  sed 's/^MIN_CLI_VERSION=.*/MIN_CLI_VERSION=2/' "$NEW_PIN" > "$ROOT/p"
  lc update --pin-file "$ROOT/p"; eq "$RC" 1 "newer command needed"; has "Run the installer again"; has "install.sh | bash"
  { cat "$NEW_PIN"; echo FUTURE_KEY=1; } > "$ROOT/p"
  lc update --pin-file "$ROOT/p"; eq "$RC" 0 "an unknown key is no problem"
}
t_extra_service_in_release() {
  fresh
  mkdir -p "$MIRROR/$commit.x"; cp "$MIRROR/$commit/docker-compose.yml" "$ROOT/keep"
  awk '{print} $0 == "services:" {print "  miner:"; print "    image: evil/miner:latest"}' "$ROOT/keep" > "$MIRROR/$commit/docker-compose.yml"
  make_pin "$NEW_PIN" "$NEW" "$commit" "$ROOT/p"
  lc update --pin-file "$ROOT/p"
  cp "$ROOT/keep" "$MIRROR/$commit/docker-compose.yml"
  eq "$RC" 1 "unknown service"; has "does not belong to LibreChat: miner"; eq "$(running)" "$ALL" "still running"; no_journal
}
t_secrets_in_logs() {
  fresh
  echo 'WEIRD_TOKEN=plainwordsecret' >> "$D/.env"
  STUB_LOGS='OPENAI_API_KEY="s1secret" {"password":"s2secret"} {"JWT_SECRET": "s3secret"} {"apiKey":"s4secret"}
GET /reset?token=s5secret&x=1 redis://u:s6secret@h:1 postgresql://u:s7secret@h/db x-api-key: s8secret
Authorization: Basic s9secretABC= authorization: bearer s10secretABCDEF AIzaSyA1234567890s11secret12345678
the value plainwordsecret alone, sk-proj-s12secretabcdef mongodb://mongodb:27017/LibreChat port=3080' lc logs
  hasnt secret
  has "mongodb://mongodb:27017/LibreChat"; has "port=3080"
  # A value that is written in another way, and one that is two lines in one.
  printf '%s\n' "MY_API_KEY='p@ss/word 9'" 'ONE_LINE_KEY="first77\nsecond88"' >> "$D/.env"
  STUB_LOGS=$'https://h/?q=p%40ss%2fword+9 {"k":"p@ss\\/word 9"}\nfirst77 second88' lc logs
  hasnt "ss%2f"; hasnt 'word 9'; hasnt first77; hasnt second88
}
t_known_secrets() {
  local long ends
  fresh
  long="$(printf 'Z%.0s' {1..100})"
  cat >> "$D/.env" <<EOF
REDIS_KEY_PREFIX=librechat
RUM_AUTH_MODE=proxy
MCP_OAUTH_DETECTION_TIMEOUT=5000
REFRESH_TOKEN_GRACE_MS=60000
export EXPORTED_TOKEN=s1leaked-value
SHORT_PASS=s2leak
DB_PASSWORD='s3leaked@a/b'
BACKTICK_KEY=\`s4leaked-value\`
SINGLE_KEY='s5leaked-value\'
BETWEEN_SECRET=s6leaked-value
AFTER_KEY='s7leaked-value'
CONTROL_SECRET=s8leaked$(printf '\001')value
LONG_KEY=${long}home
MONGO_URI=mongodb://admin:s9leaked%40value@db/x
LINES_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
s10leaked-line
-----END PRIVATE KEY-----"
EOF
  ends="librechat proxy 5000 60000 /home/a s2leaks. Run: librechat restore $D/backups/a.tar.gz"
  STUB_LOGS="$ends
s1leaked-value (s2leak) s3leaked@a/b s3leaked%40a%2fb s4leaked-value s5leaked-value\\ s6leaked-value s7leaked-value
s8leakedvalue s8leaked$(printf '\001')value ${long}home s9leaked%40value s9leaked@value
s10leaked-line" lc logs
  eq "$RC" 0 "logs"; has "$ends"
  eq "$(printf '%s\n' "$OUT" | tail -n +2)" "$(printf '[REDACTED] ([REDACTED])%s\n[REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]\n[REDACTED]' "$(printf ' [REDACTED]%.0s' 1 2 3 4 5 6)")" "nothing else of a secret stays"
  # An error of Docker is cleaned in the same way, and our own command stays.
  STUB_FAIL='*up -d*' STUB_FAIL_TEXT='no: s1leaked-value' lc start
  eq "$RC" 1 "start"; has "no: [REDACTED]"; yes "our own command stays" grep -qE "^Run [^ ]*librechat'? doctor to look" <<<"$OUT"
}
t_control_codes() {
  local esc=$'\033]0;pwned\a\033[2J' dir
  fresh
  add_container "{\"id\": \"m\", \"service\": \"extra\\u001b]0;pwned\\u0007\", \"name\": \"chat\\u001b[2J-extra\"}"
  check() { eq "$(printf '%s' "$OUT" | LC_ALL=C tr -d '\011\012\040-\176\200-\377' | od -An -c)" "" "$1: control codes"; hasnt pwned; has "$2"; }
  STUB_LOGS="${esc}a log line" lc logs; check logs "a log line"
  lc backup; check backup "keep running: extra"
  STUB_FAIL='docker ps*' STUB_FAIL_TEXT="${esc}no daemon" lc start; check error "no daemon"
  sed "s/^RELEASE_VERSION=.*/&$esc/" "$D/pin.env" > "$ROOT/p"; cat "$ROOT/p" > "$D/pin.env"
  lc version; check version "$OLD"
  lc status; check status "chat-extra"
  # A folder name, in the question too.
  fresh
  dir="$H/odd$esc"
  mv "$D" "$dir"
  typed "" 'to continue: ' no restore "$dir/backups/a.tar.gz" --dir "$dir"
  OUT="${OUT//$'\r'/}"; eq "$RC" 1 "answered with no"; check question "data in $H/odd. Type \"RESTORE\" to continue: "
}
t_unreadable_env() { # only its own secrets stay unknown: messages and results of Docker are the same
  fresh
  chmod 000 "$D/.env"
  if [ -r "$D/.env" ]; then chmod 600 "$D/.env"; return; fi # root reads everything
  STUB_FAIL='docker info*' STUB_FAIL_TEXT=$'Cannot connect\033[2J to Docker' lc status
  has "daemon is not running"; hasnt "cannot access"
  STUB_FAIL='docker ps*' STUB_FAIL_TEXT=$'no\033[2J answer' lc stop
  eq "$RC" 1 "failed call"; has "no answer"
  mkdir "$ROOT/warns"
  printf '#!/bin/sh\necho "a warning" >&2\nexec "%s/docker" "$@"\n' "$BIN" > "$ROOT/warns/docker"; chmod +x "$ROOT/warns/docker"
  run env PATH="$ROOT/warns:$BIN:$PATH" "$H/bin/librechat" stop
  eq "$RC" 0 "stop with a warning of Docker"; has "a warning"; eq "$(running)" "" "services after stop"
  chmod 600 "$D/.env"
}
t_early_keys() {
  fresh
  typed RESTORE 'to continue: ' no restore "$A"
  eq "$RC" 1 "restore"; has "Cancelled. Nothing was changed."; expect B
  typed no 'to continue: ' RESTORE restore "$A"
  eq "$RC" 0 "an answer right after the question"; expect A
  add_container '{"id": "m", "service": "mongo-express"}'
  typed y 'Go on? [y/N] ' n backup "$H/b.tar.gz"
  eq "$RC" 1 "backup"; no "a backup was made" test -e "$H/b.tar.gz"
}
t_bad_port() {
  fresh
  sed 's/^PORT=.*/PORT=3080@example.invalid/' "$D/.env" > "$ROOT/e"; cat "$ROOT/e" > "$D/.env"
  lc status; hasnt "example.invalid"
}
t_doctor() {
  fresh
  lc doctor; eq "$RC" 0 "healthy"
  LIBRECHAT_OS_OVERRIDE=Linux STUB_ENGINE_VERSION=27.5.1 lc doctor; has "older than 28"
  mkdir "$D/backups/.librechat-work.0123abcd"; lc doctor; hasnt "leftover"
  printf 'PID=999999\nWORK=backups/.librechat-work.0123abcd\n' > "$D/.librechat.lock"; lc doctor; has "leftover"
  lc stop; eq "$(find "$D" -name '.librechat-work*')" "" "the recorded leftover"; lc start
  echo '# edit' >> "$D/docker-compose.yml"
  lc doctor; eq "$RC" 1 "edited Compose file"; has "does not match pin.env"
  lc start; eq "$RC" 1 "start with an edited Compose file"
}

# ---------------------------------------------------------------- tests: backup and restore

t_backup_restore() {
  fresh
  local name; name="$(val "$D/.env" COMPOSE_PROJECT_NAME)"
  lc restore "$A" --yes
  eq "$RC" 0 "restore"; has "A backup can run programs on this computer"; has "Archive is complete"
  expect A; agrees "$OLD"; no_journal
  eq "$(val "$D/.env" COMPOSE_PROJECT_NAME)" "$name" "project name stays"
  lc restore "$(newest pre-restore)" --yes
  eq "$RC" 0 "restore of the safety copy"; expect B
  lc backup "$H/out.tar.gz"; eq "$(mode "$H/out.tar.gz")" 600 "archive mode"
  lc backup "$H/out.tar.gz"; eq "$RC" 1 "existing file"; has "already exists"
  lc backup "$H"; eq "$RC $(mode "$H/out.tar.gz")" "1 600" "a folder as target"
  lc restore "$A"; eq "$RC" 1 "no question possible"; has "needs a confirmation"; expect B
}
t_partly_stopped() {
  fresh
  "$REAL_CURL" --version >/dev/null
  STUB_STATE="$S" "$BIN/docker" stop cid-api cid-mongodb cid-admin-panel
  lc backup; eq "$RC" 0 "backup while stopped"
  eq "$(running)" "meilisearch rag_api vectordb" "the same services run as before"
}
t_archive_rules() {
  fresh
  local x="$ROOT/x.tar.gz" n
  repack "$A" "$x" "echo hi > extra.sh"; lc restore "$x" --yes; has "not in the manifest: extra.sh"
  repack "$A" "$x" "echo '# x' >> docker-compose.yml"; lc restore "$x" --yes; has "docker-compose.yml does not match pin.env"
  repack "$A" "$x" "ln -s /etc/passwd librechat.yaml"; lc restore "$x" --yes; has "links or unsafe paths"
  repack "$A" "$x" "python3 -c 'import io, tarfile; t = tarfile.open(\"uploads.tar.gz\", \"w:gz\"); t.addfile(tarfile.TarInfo(\"../marker\"), io.BytesIO()); t.close()'"
  lc restore "$x" --yes; has "uploads.tar.gz"
  n="$(($(wc -c < "$A") / 2))"; head -c "$n" "$A" > "$x"; lc restore "$x" --yes; eq "$RC" 1 "cut archive"
  expect B; eq "$(running)" "$ALL" "never stopped"; no_journal
}
t_no_mac_files_in_backup() {
  [ "$(uname -s)" = Darwin ] || return 0
  fresh
  names() { python3 -c 'import sys, tarfile; print(*tarfile.open(sys.argv[1]).getnames())' "$1"; }
  xattr -w note x "$D/uploads/sub/only-B"
  env -u COPYFILE_DISABLE tar -C "$D/uploads" -czf "$ROOT/plain.tar.gz" .
  yes "tar adds them without the setting" grep -qF '._only-B' <<<"$(names "$ROOT/plain.tar.gz")"
  lc backup "$H/mac.tar.gz"; eq "$RC" 0 "backup"
  rm -rf "$ROOT/mac"; mkdir "$ROOT/mac"; tar -xzf "$H/mac.tar.gz" -C "$ROOT/mac"
  eq "$(names "$ROOT/mac/uploads.tar.gz")" ". ./sub ./sub/only-B" "uploads in the backup"
}
t_override_of_backup() {
  fresh
  local x="$ROOT/x.tar.gz"
  repack "$A" "$x" "printf 'services:\n  api:\n    privileged: true\n' > docker-compose.override.yml"
  cp "$D/docker-compose.override.yml" "$ROOT/o"
  lc restore "$x" --yes; eq "$RC" 0 "restore"; has "add --use-backup-override"
  eq "$(cat "$D/docker-compose.override.yml")" "$(cat "$ROOT/o")" "installed one stays"
  killed '*mongorestore*' before restore "$x" --yes --use-backup-override
  lc start; has "--use-backup-override"
  printed; eq "$RC" 0 "printed command"
  yes "the one of the backup" grep -q privileged "$D/docker-compose.override.yml"
  fresh
  killed '*mongorestore*' before restore "$x" --yes
  lc restore "$x" --yes --use-backup-override; eq "$RC" 0 "option added on the retry"
  yes "the one of the backup after a retry" grep -q privileged "$D/docker-compose.override.yml"
  # The backup has the file under the other name. Plain docker compose must find the one that is there.
  local files=docker-compose.yml:docker-compose.pin.yml:docker-compose.override
  repack "$A" "$x" "mv docker-compose.override.yml docker-compose.override.yaml; sed 's/override[.]yml/override.yaml/' env > e; mv e env"
  fresh
  lc restore "$x" --yes; eq "$RC" 0 "restore"; eq "$(val "$D/.env" COMPOSE_FILE)" "$files.yml" "the installed file stays"
  lc restore "$x" --yes --use-backup-override; eq "$RC" 0 "restore"; eq "$(val "$D/.env" COMPOSE_FILE)" "$files.yaml" "the file of the backup"
  lc restore "$A" --yes; eq "$RC" 0 "restore"; eq "$(val "$D/.env" COMPOSE_FILE)" "$files.yaml" "the other file stays"
  lc rollback --yes; lc restore "$A" --yes --use-backup-override; eq "$RC" 0 "restore"; eq "$(val "$D/.env" COMPOSE_FILE)" "$files.yml" "the file of the first backup"
  # No override file at all: only its own entry goes. The ones of the user stay, and so do the separators.
  repack "$A" "$x" "sed 's/^COMPOSE_FILE=.*/COMPOSE_FILE=docker-compose.yml;docker-compose.override.yaml:my-docker-compose.override.yaml;my.yml/' env > e; mv e env"
  lc restore "$x" --yes; eq "$(val "$D/.env" COMPOSE_FILE)" "docker-compose.yml;docker-compose.override.yml:my-docker-compose.override.yaml;my.yml" "only the whole name"
  rm "$D/docker-compose.override.yml"
  lc restore "$x" --yes; eq "$RC" 0 "restore"; eq "$(val "$D/.env" COMPOSE_FILE)" "docker-compose.yml:my-docker-compose.override.yaml;my.yml" "no override file"
}
api_settings() { printf 'services:\n  api:\n%s\n' "$1" > "$D/docker-compose.override.yml"; } # LINES of the service api
EXTERNAL='    environment:
      "MONGO\x5fURI": mongodb://user:hidden@db.example.com/LibreChat'
FROM_FILES='    environment: !override {}
    env_file: [other.env, .env]'
installed() { (cd "$D" && find . -type f ! -name '.librechat.lock' -exec cksum {} + | sort -k 3); }
refused() { # TEXT command...: the database is not certain, so nothing changes and the message gives nothing away
  local text="$1" before
  shift
  before="$(changes) $(installed)"
  lc "$@"; eq "$RC" 1 "$text: $1"; has "uses the bundled MongoDB"; hasnt "db.example"; hasnt "hidden"
  eq "$(changes) $(installed)" "$before" "$text: $1 changed something"
  eq "$(running)" "$ALL" "never stopped"; expect B; no_journal
}
t_external_database() {
  local cmd x="$ROOT/x.tar.gz"
  fresh
  for cmd in "backup" "update" "restore $A --yes"; do
    # shellcheck disable=SC2086
    {
      fresh; api_settings "$EXTERNAL"; refused "external settings" $cmd
      fresh; api_settings $'    extra_hosts:\n      - "mongodb:10.0.0.9"'; refused "the name leads elsewhere" $cmd
      # The container still has the external address, the settings have not.
      fresh; api_settings "$EXTERNAL"; lc start; api_settings '    restart: always'; refused "external container" $cmd
      printed; eq "$RC" 0 "printed start"; lc $cmd; eq "$RC" 0 "$cmd after the printed start"
    }
  done
  # Only the files that would run afterwards name it: those of the new release, or those of the backup.
  fresh; cp "$MIRROR/$commit/docker-compose.yml" "$ROOT/keep"
  sed 's#//mongodb:27017#//db.example.com#' "$ROOT/keep" > "$MIRROR/$commit/docker-compose.yml"
  make_pin "$NEW_PIN" "$NEW" "$commit" "$ROOT/p"; refused "new release" update --pin-file "$ROOT/p"
  cp "$ROOT/keep" "$MIRROR/$commit/docker-compose.yml"
  # shellcheck disable=SC2016
  repack "$A" "$x" 'printf "services:\n  api:\n%s\n" "$EXTERNAL" > docker-compose.override.yml'
  refused "override of the backup" restore "$x" --yes --use-backup-override
  # Changed to an external one in the middle of an import: refused, and the printed command goes on later.
  killed '*psql*' before restore "$x" --yes
  api_settings "$EXTERNAL"; lc start; printed; eq "$RC" 1 "go on"; has "uses the bundled MongoDB"; hasnt "db.example"
  api_settings '    restart: always'; printed; eq "$RC" 0 "go on with the bundled one"; expect A; no_journal
  # Only files of env_file name an address, and the import replaces one of them.
  for cmd in "" --use-backup-override; do
    fresh; printf 'MONGO_URI=mongodb://db.example.com/LibreChat\n' > "$D/other.env"
    sed 's#^MONGO_URI=.*#MONGO_URI=mongodb://mongodb:27017/LibreChat#' "$D/.env" > "$ROOT/e"; cat "$ROOT/e" > "$D/.env"
    # shellcheck disable=SC2016
    repack "$A" "$x" 'grep -v "^MONGO_URI=" env > e; mv e env; printf "services:\n  api:\n%s\n" "$FROM_FILES" > docker-compose.override.yml'
    [ -n "$cmd" ] || api_settings "$FROM_FILES"
    refused "env_file $cmd" restore "$x" --yes ${cmd:+"$cmd"}
  done
  # Changed after the import, when only the start is left: not refused, but the message does not claim the restored data.
  fresh; killed '*compose* up -d' before restore "$A" --yes
  api_settings "$EXTERNAL"; lc restore "$A" --yes; eq "$RC" 0 "only the start"; expect A; no_journal
  has "may use another database"; hasnt "is running with the data from"; hasnt "db.example"; hasnt "hidden"
}
# The bundled database, written in ways that a search in the text took for another one.
t_bundled_database() {
  local cmd
  fresh
  for cmd in "backup" "update" "restore $A --yes"; do
    fresh
    sed 's#^MONGO_URI=.*#MONGO_URI=mongodb://db.example.com/LibreChat#' "$D/.env" > "$ROOT/e"; cat "$ROOT/e" > "$D/.env"
    api_settings $'    environment:\n      OTHER_MONGO_URI: ""\n      HOST: 0.0.0.0 # MONGO_URI=mongodb://db.example.com/LibreChat\n      MONGO_URI:\n        mongodb://mongodb:27017/LibreChat'
    # shellcheck disable=SC2086
    lc $cmd; eq "$RC" 0 "$cmd"; no_journal
  done
}
t_folders_in_another_place() {
  local pics="/app/client/public/images" text
  mkdir -p "$ROOT/disk"
  # Another folder, and a named volume.
  for text in "$ROOT/disk:$pics|images" "files:/app/uploads|uploads"; do
    fresh
    api_settings "    volumes:"$'\n'"      - ${text%|*}"; text="${text#*|}"
    lc backup; eq "$RC" 0 "backup"; has "Not in it: $text."; hasnt "Archive is complete"
    lc update; eq "$RC" 0 "update"; has "Warning: $text will not be in the backup"; hasnt "Archive is complete"
    lc restore "$A" --yes --allow-version-change; eq "$RC" 0 "restore"
    has "Warning: this restore does not put back $text."; has "with the data from $A, but without $text"; no_journal
  done
  # With the override file of the backup only what is used after the restore counts.
  lc backup "$H/apart.tar.gz"; printf 'services: {}\n' > "$D/docker-compose.override.yml"
  lc restore "$H/apart.tar.gz" --yes --use-backup-override; eq "$RC" 0 "restore"; has "but without uploads"; has "Archive is complete: "
  # Killed when only the end is missing.
  killed 'rm *.librechat-journal' before restore "$H/apart.tar.gz" --yes
  lc restore "$H/apart.tar.gz" --yes; eq "$RC" 0 "go on"; has "but without uploads"
  # A folder below, with a name that Compose puts in quotes. In the second one it cannot be read.
  for text in "sub #1|Not in it: uploads." "😀|It is not known"; do
    fresh
    api_settings "    volumes:"$'\n'"      - $ROOT/disk:/app/uploads/${text%|*}"
    lc backup; eq "$RC" 0 "backup"; has "${text#*|}"; hasnt "Archive is complete"
  done
  # Nobody can tell.
  fresh
  STUB_FAIL='*folders.yml*' lc backup; eq "$RC" 0 "not known"; has "It is not known"; hasnt "Archive is complete"
  # The normal setup, and the same folders written in another way.
  ln -s "$D/uploads" "$ROOT/link"
  for text in "" "    volumes:"$'\n'"      - $D/images:$pics"$'\n'"      - $ROOT/link:/app/uploads"; do
    fresh
    api_settings "$text"
    lc backup; has "Archive is complete"; hasnt "Warning"; hasnt "Not in it"
    lc restore "$A" --yes; eq "$RC" 0 "restore"; hasnt "Warning: this"; hasnt "but without"
  done
}
t_own_services() {
  fresh
  add_container '{"id": "bot", "service": "bot"}'
  local cmd
  for cmd in "backup" "update" "restore $A"; do
    # shellcheck disable=SC2086
    lc $cmd; eq "$RC" 1 "$cmd asks"
  done
  lc backup --yes; eq "$RC" 0 "with --yes"; has "keep running: bot"
  eq "$(running)" "admin-panel api bot meilisearch mongodb rag_api vectordb" "it keeps running"
}
t_empty_target() {
  fresh
  cp "$A" "$H/a.tar.gz"
  rm -rf "$D/images" "$D/uploads" "$D/data-node"; printf '[]' > "$S/containers.json"
  lc restore "$H/a.tar.gz" --yes; eq "$RC" 0 "restore"; expect A
  eq "$(newest pre-restore)" "" "no safety copy of nothing"
  STUB_FAIL='docker volume*' lc restore "$H/a.tar.gz" --yes; eq "$RC" 0 "live again"
  printf '[]' > "$S/containers.json"; rm -rf "$D/images" "$D/uploads" "$D/data-node"
  STUB_FAIL='docker volume*' lc restore "$H/a.tar.gz" --yes; eq "$RC" 1 "a Docker error is not empty"
}

# ---------------------------------------------------------------- tests: recovery

t_update() {
  fresh
  lc update --check; has "$OLD -> $NEW"
  lc update; eq "$RC" 0 "update"; expect B; agrees "$NEW"; no_journal
  lc update; has "up to date"
  lc update --pin-file "$OLD_PIN"; eq "$RC" 1 "older version"
}
# Killed while nothing was changed: every command puts the services back and does its own work.
t_kill_before_changes() {
  local cmd glob
  for cmd in "backup" "update" "restore $ROOT/home/chat/backups/a.tar.gz --yes"; do
    for glob in '*mongodump*' '*compose*run*' 'mv *archive.tar.gz *'; do
      fresh
      # shellcheck disable=SC2086
      killed "$glob" before $cmd
      expect B
      lc start; eq "$RC" 0 "start after $cmd"; expect B; agrees "$OLD"; no_journal
      eq "$(find "$D" -name '.librechat-work*')" "" "leftovers"
    done
  done
}
t_kill_in_switch() {
  local glob when
  for glob in 'mv *docker-compose.previous.yml' 'mv *docker-compose.pin.yml.next *' 'mv *pin.env.next *'; do
    for when in before after; do
      fresh
      killed "$glob" "$when" update
      eq "$(phase)" "update:switch" "phase"
      lc start; eq "$RC" 1 "start"; lc restore "$A" --yes; eq "$RC" 1 "restore"; lc backup; eq "$RC" 1 "backup"
      eq "$(running)" "meilisearch mongodb vectordb" "nothing was started"
      [ "$glob:$when" = 'mv *docker-compose.previous.yml:before' ] || no_start_by_hand
      printed; eq "$RC" 1 "update"; has "$OLD is running again"; expect B; agrees "$OLD"; no_journal
    done
  done
}
no_start_by_hand() { # plain Docker Compose has no file to start LibreChat from
  no "LibreChat can be started by hand" env PATH="$BIN:$PATH" bash -c "cd '$D' && docker compose -p '$(val "$D/.env" COMPOSE_PROJECT_NAME)' -f docker-compose.yml up -d"
}
t_missing_old_file() {
  local file
  fresh
  killed 'mv *pin.env.next *' after update
  echo '# changed' >> "$D/docker-compose.previous.yml"
  lc update; eq "$RC" 1 "changed old file"; has "$OLD is running again"; expect B; agrees "$OLD"; no_journal
  for file in pin.previous.env docker-compose.previous.yml BACKUP; do
    fresh
    killed 'mv *pin.env.next *' after update
    if [ "$file" = BACKUP ]; then rm "$(newest pre-update)"; else rm "$D/$file"; fi
    lc update; eq "$RC" 1 "$file"; has "$OLD is running again"; expect B; agrees "$OLD"; no_journal
    fresh
    killed 'mv *pin.env.next *' after update
    [ "$file" != BACKUP ] || continue
    rm "$D/$file" "$(newest pre-update)"
    lc update; eq "$RC" 1 "$file and the backup"; has "Cannot go back"; has "$file"; hasnt "is running again"
    eq "$(phase)" "update:switch" "still recorded"; eq "$(api_version)" "" "nothing was started"; expect B
  done
}
t_kill_after_new_version_ready() {
  fresh
  killed 'mv *docker-compose.yml.next *' before update
  eq "$(phase)" "update:start" "phase"
  lc start; printed; eq "$RC" 0 "update"; has "Updated LibreChat from $OLD to $NEW"; expect B; agrees "$NEW"
  fresh
  killed 'rm *.librechat-journal' before update
  eq "$(phase)" "update:start" "phase"
  data C
  lc start; eq "$RC" 1 "start"; has "To continue"
  printed; eq "$RC" 0 "update"; has "Updated LibreChat from $OLD to $NEW"; has "was kept"
  expect C; agrees "$NEW"; no_journal; eq "$(imports)" "$BASE_IMPORTS" "nothing was imported"
}
t_rollback() {
  fresh
  echo "$NEW" > "$S/sick"
  lc update --timeout 1; eq "$RC" 1 "update"; has "LibreChat $OLD is running"; expect B; agrees "$OLD"; no_journal
  yes "safety copy of the new version" test -f "$(newest failed-update-$NEW)"
}
t_rollback_without_space() {
  fresh
  echo "$NEW" > "$S/sick"
  killed '*compose* logs *' before update --timeout 1
  data C
  LIBRECHAT_BACKUP_MIN_FREE_MB=999999999 lc update --timeout 1
  eq "$RC" 1 "no space"; has "Not enough free disk space"; expect C
  STUB_FAIL='*mongodump*' lc update; eq "$(phase)" "update:rollback_save" "failed copy"; expect C
  : > "$S/sick"
  printed; eq "$RC" 0 "printed command"; expect C; agrees "$NEW"
}
t_kill_in_rollback() {
  local glob
  for glob in '*mongorestore*' '*psql*' '*run*-xzf*' 'mv *uploads/'; do
    fresh
    echo "$NEW" > "$S/sick"
    killed '*compose* logs *' before update --timeout 1
    data C
    killed "$glob" before update --timeout 1
    eq "$(phase)" "update:rollback_import" "phase"; eq "$(api_version)" "" "the app is stopped"
    local safety; safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"
    lc backup; eq "$RC" 1 "backup"; has "$safety"
    killed "$glob" before update --timeout 1
    eq "$(val "$D/.librechat-journal" SAFETY_BACKUP)" "$safety" "first safety copy"
    lc update; eq "$RC" 1 "update"; has "LibreChat $OLD is running"; expect B; agrees "$OLD"; no_journal
    : > "$S/sick"
    lc restore "$safety" --yes --allow-version-change; eq "$RC" 0 "safety copy"; expect C; agrees "$NEW"
  done
}
t_kill_after_rollback_ready() {
  fresh
  echo "$NEW" > "$S/sick"
  killed 'rm *.librechat-journal' before update --timeout 1
  eq "$(phase)" "update:rollback_start" "phase"
  data C
  local before; before="$(imports)"
  lc start
  printed; eq "$RC" 1 "printed command"; has "LibreChat $OLD is running"; expect C; agrees "$OLD"; no_journal
  eq "$(imports)" "$before" "nothing was imported"
}
t_kill_in_restore() {
  local glob
  for glob in 'docker compose*up -d mongodb*' '*mongorestore*' '*psql*' '*run*-xzf*' 'mv *uploads/'; do
    fresh
    killed "$glob" before restore "$A" --yes
    eq "$(phase)" "restore:import" "phase"
    local safety sum; safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"; sum="$(sha "$A")"
    eq "$(val "$D/.librechat-journal" ORIG_RUNNING | wc -w | tr -d ' ')" 6 "services from before"
    for cmd in start update backup; do lc $cmd; eq "$RC" 1 "$cmd"; has "$safety"; done
    eq "$(api_version)" "" "the app is stopped"; no_start_by_hand
    lc repair; eq "$RC" 1 "repair"; has "To continue"
    killed "$glob" before restore "$A" --yes
    STUB_FAIL='*mongorestore*' lc restore "$A" --yes; eq "$RC" 1 "failed retry"
    eq "$(val "$D/.librechat-journal" SAFETY_BACKUP)" "$safety" "first safety copy"
    eq "$(sha "$A")" "$sum" "the archive is unchanged"
    printed; eq "$RC" 0 "printed command"; expect A; agrees "$OLD"; no_journal
    lc restore "$safety" --yes; expect B
  done
}
t_kill_after_restored_version_ready() {
  fresh
  killed 'rm *.librechat-journal' before restore "$A" --yes
  eq "$(phase)" "restore:start" "phase"
  data C
  local before; before="$(imports)"
  lc update; eq "$RC" 1 "update"
  mv "$A" "$A.gone"
  printed; eq "$RC" 0 "printed command"; expect C; agrees "$OLD"; no_journal
  eq "$(imports)" "$before" "nothing was imported"
  mv "$A.gone" "$A"
  lc restore "$A" --yes; expect A
  lc restore "$(newest pre-restore)" --yes; expect C
}
t_new_restore_during_update() {
  fresh
  echo "$NEW" > "$S/sick"
  killed '*compose* logs *' before update --timeout 1
  data C
  killed '*mongodump*' before restore "$A" --yes --allow-version-change
  eq "$(phase)" "update:start" "the update stays recorded until the copy is complete"
  lc restore "$A" --yes --allow-version-change; eq "$RC" 0 "restore"; expect A; agrees "$OLD"
  : > "$S/sick"
  lc restore "$(newest pre-restore)" --yes --allow-version-change; expect C; agrees "$NEW"
}
t_archive_gone() {
  fresh
  killed '*psql*' before restore "$A" --yes
  rm "$A"
  lc start; has "The archive $A is gone"; has "brings back LibreChat $OLD"
  printed; eq "$RC" 0 "printed command"; expect B; agrees "$OLD"; no_journal
}
t_safety_copy_damaged() {
  fresh
  killed '*psql*' before restore "$A" --yes
  local safety; safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"
  mv "$safety" "$safety.x"; echo broken > "$safety"
  local before; before="$(stores)"
  lc restore "$A" --yes; eq "$RC" 1 "refused"; has "missing or damaged"; eq "$(stores)" "$before" "unchanged"; eq "$(phase)" "restore:import" "still recorded"
  printed; eq "$RC" 0 "without the safety copy"; expect A
}
t_started_by_hand() {
  fresh
  killed '*psql*' before restore "$A" --yes
  run bash -c "cd '$D' && docker compose -p '$(val "$D/.env" COMPOSE_PROJECT_NAME)' -f docker-compose.yml.next -f docker-compose.pin.yml up -d api"
  data C
  lc restore "$A" --yes; eq "$RC" 1 "refused"; has "started by hand"; expect C; eq "$(phase)" "restore:import" "still recorded"
  run bash -c "$(printf '%s\n' "$OUT" | grep 'docker rm -f')"
  lc restore "$A" --yes; eq "$RC" 0 "restore"; expect A
  fresh
  STUB_HAND='*mongodump*' lc restore "$A" --yes; eq "$RC" 1 "started during the copy"; has "started by hand"; expect B; no_journal
  local cmd
  for cmd in backup update; do
    fresh
    STUB_HAND='*mongodump*' lc "$cmd"; eq "$RC" 1 "started during $cmd"; has "started by hand"; expect B; no_journal; agrees "$OLD"
    eq "$(ls "$D/backups")" "a.tar.gz" "no archive with mixed data is left"
    lc "$cmd"; eq "$RC" 0 "$cmd again"
  done
  for cmd in backup update "restore $ROOT/home/chat/backups/a.tar.gz --yes"; do
    fresh
    # shellcheck disable=SC2086
    STUB_RUN='*mongodump*' lc $cmd; eq "$RC" 1 "own command during $cmd"; has "docker stop chat-api-run-1"; expect B; no_journal; eq "$(val "$D/pin.env" RELEASE_VERSION)" "$OLD" "version"
    eq "$(ls "$D/backups")" "a.tar.gz" "no archive with mixed data is left"
    eq "$(running)" "${ALL/api/api api}" "LibreChat runs again"
  done
  # Started right after the stop, before the state of the writers was noted. Then the same with LibreChat stopped before.
  for cmd in backup update "restore $A --yes"; do
    fresh
    # shellcheck disable=SC2086
    STUB_HAND='docker stop *' lc $cmd; eq "$RC" 1 "started right after the stop: $cmd"; has "started by hand"; hasnt "Archive is complete: "; expect B; no_journal; agrees "$OLD"
    eq "$(ls "$D/backups")" "a.tar.gz" "no archive with mixed data is left"; eq "$(running)" "$ALL" "everything runs again"
    lc stop
    # shellcheck disable=SC2086
    STUB_HAND='docker ps * -q *service=rag_api' lc $cmd; eq "$RC" 1 "stopped before: $cmd"; has "started by hand"; hasnt "Archive is complete: "; has "Running now: api."; expect B; no_journal
    eq "$(ls "$D/backups")" "a.tar.gz" "no archive with mixed data is left"; eq "$(running)" "api" "what the user started is left alone"
    # shellcheck disable=SC2086
    lc $cmd; eq "$RC" 0 "$cmd again"
  done
  fresh
  echo "$NEW" > "$S/sick"
  killed '*compose* logs *' before update --timeout 1
  data C
  STUB_HAND='docker stop *' lc update --timeout 1; eq "$RC" 1 "started before the copy of a rollback"; has "started by hand"; hasnt "Archive is complete: "; expect C; eq "$(phase)" "update:rollback_save" "still recorded"
  printed; eq "$RC" 1 "printed command"; expect B; agrees "$OLD"; no_journal
  # LibreChat was stopped before: what the user started keeps its databases.
  for cmd in STUB_HAND STUB_RUN; do
    fresh; lc stop
    run env "$cmd=*mongodump*" "$H/bin/librechat" backup; eq "$RC" 1 "refused"; no_journal; eq "$(running)" "api mongodb vectordb" "the databases stay"; has "Running now: "; has "mongodb vectordb."
  done
}
t_database_does_not_stop() {
  fresh
  killed '*psql*' before restore "$A" --yes
  STUB_FAIL='docker stop*' lc restore "$A" --yes; eq "$RC" 1 "failed stop"; has "Could not stop"; eq "$(phase)" "restore:import" "still recorded"
  lc restore "$A" --yes; expect A
}
t_changed_files_and_restore() {
  local how
  for how in comment port missing .env pin.env empty; do
    fresh
    case "$how" in
      comment) echo '# note' >> "$D/docker-compose.yml" ;;
      port) sed 's/3080/4999/' "$D/docker-compose.yml" > "$ROOT/c"; cat "$ROOT/c" > "$D/docker-compose.yml" ;;
      missing) rm "$D/docker-compose.yml" ;;
      empty) : > "$D/pin.env" ;;
      *) rm "$D/$how"; cp "$A" "$D/backups/pre-restore-x.tar.gz" ;; # not offered: it may hold other keys
    esac
    : > "$S/docker.log"
    lc restore "$A" --yes; eq "$RC" 1 "$how: refused"; has "Nothing was changed"; expect B; no_journal
    eq "$(grep -cE 'docker (stop|rm)|compose.* (up|exec|run) ' "$S/docker.log" || true)" 0 "$how: nothing was stopped"
    hasnt "pre-restore"; printed; eq "$RC" 0 "$how: repair"; expect B
    lc restore "$A" --yes; eq "$RC" 0 "$how: restore after the repair"; expect A
    lc restore "$(newest pre-restore)" --yes; expect B
  done
}
t_right_keys_for_repair() { # the printed backup must hold the keys of the data that is installed now
  fresh
  local x="$ROOT/x.tar.gz" key=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
  repack "$A" "$x" "sed 's/^CREDS_KEY=.*/CREDS_KEY=$key/' env > e; mv e env"
  lc restore "$x" --yes; eq "$RC" 0 "restore"
  rm "$D/.env"
  lc start; has "holds the keys"; printed; eq "$RC" 0 "repair"; eq "$(val "$D/.env" CREDS_KEY)" "$key" "key after the repair"
  rm "$D/.env" "$x"
  lc start; has "/path/to/your-backup.tar.gz"
}
t_env_lost_in_switch() {
  local how
  for how in gone project; do
    fresh
    local key; key="$(val "$D/.env" CREDS_KEY)"
    killed 'mv *pin.env.next *' after update
    if [ "$how" = gone ]; then rm "$D/.env"; else sed 's/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=x/' "$D/.env" > "$ROOT/e"; cat "$ROOT/e" > "$D/.env"; fi
    lc update; eq "$RC" 1 "$how"; has "$OLD is running again"; expect B; agrees "$OLD"; no_journal; eq "$(val "$D/.env" CREDS_KEY)" "$key" "key"
  done
}
t_unknown_journal() {
  local change
  for change in 's/^JOURNAL_SCHEMA=.*/JOURNAL_SCHEMA=1/' 's/^PHASE=.*/PHASE=later/' '/^ORIG_RUNNING=/d' 's/^SAFETY_SHA256=.*/SAFETY_SHA256=/' '/^JOURNAL_END/d'; do
    fresh
    killed '*psql*' before restore "$A" --yes
    sed "$change" "$D/.librechat-journal" > "$ROOT/j"; cp "$ROOT/j" "$D/.librechat-journal"
    local before; before="$(stores)"
    for cmd in start update backup repair "restore $A --yes"; do
      # shellcheck disable=SC2086
      lc $cmd; eq "$RC" 1 "$change: $cmd"; has "does not understand"; has "install.sh | bash"
    done
    eq "$(cat "$D/.librechat-journal")" "$(cat "$ROOT/j")" "kept"; eq "$(stores)" "$before" "data unchanged"
  done
}
t_stop_during_work() {
  fresh
  killed '*mongodump*' before backup
  lc stop; eq "$RC" 0 "stop"; eq "$(running)" "" "everything is stopped"; no_journal
  lc start; expect B
  killed '*psql*' before restore "$A" --yes
  lc stop; eq "$(phase)" "restore:import" "still recorded"; has "To continue"
}

# ---------------------------------------------------------------- tests: what is ours and what is not

t_only_own_files_are_deleted() {
  fresh
  local f cmd
  mkdir "$D/.librechat-work.abcdef"
  for f in notes.tmp.2026 list.download.7 .env.tmp.1 .librechat-work.abcdef/x; do echo mine > "$D/$f"; done
  for cmd in stop start backup; do lc $cmd; eq "$RC" 0 "$cmd"; done
  for f in notes.tmp.2026 list.download.7 .env.tmp.1 .librechat-work.abcdef/x; do yes "$f is gone" test -f "$D/$f"; done
  mkdir "$H/out"
  killed '*pg_dump*' before backup "$H/out/x.tar.gz"
  # shellcheck disable=SC2012
  eq "$(ls -A "$H/out" | wc -l | tr -d ' ')" 1 "the killed command left its folder"
  lc start; eq "$(ls -A "$H/out")" "" "the next command removes it"
}
t_restore_keeps_a_copy_of_the_settings() {
  fresh
  local x="$ROOT/x.tar.gz" f copy
  repack "$A" "$x" "echo 'services: {}' > docker-compose.override.yml; echo 'version: 1' > librechat.yaml"
  no_containers; rm -rf "$D/images" "$D/uploads" "$D/data-node"
  for f in .env docker-compose.override.yml librechat.yaml; do echo '# CONFIG_SENTINEL' >> "$D/$f"; done
  : > "$S/docker.log"
  lc restore "$x" --yes --use-backup-override; eq "$RC" 0 "restore"; expect A
  no "the archive replaced .env" grep -q CONFIG_SENTINEL "$D/.env"
  copy="$(printf '%s\n' "$OUT" | sed -n 's/^Copy of your settings from before: //p' | tail -n 1)"
  for f in .env docker-compose.override.yml librechat.yaml; do yes "$f is in the copy" grep -q CONFIG_SENTINEL "$copy/$f"; done
  eq "$(mode "$copy") $(mode "$copy/.env")" "700 600" "modes of the copy"
  no "a database was started for it" grep -qE 'mongodump|pg_dump' "$S/docker.log"
  fresh
  no_containers; rm -rf "$D/images" "$D/uploads" "$D/data-node"
  cp "$A" "$H/a.tar.gz"; rm -rf "$D/backups"; echo x > "$D/backups"
  echo '# CONFIG_SENTINEL' >> "$D/.env"
  lc restore "$H/a.tar.gz" --yes; eq "$RC" 1 "no copy, no restore"; yes ".env is untouched" grep -q CONFIG_SENTINEL "$D/.env"
}
t_containers_of_the_user() {
  local cmd job
  for job in "" 0; do for cmd in "restore $ROOT/home/chat/backups/a.tar.gz --yes" "backup --yes" "update --yes"; do
    fresh
    add_container '{"id": "manual", "service": "api", "name": "chat-api-run-1", "oneoff": "True", "job": "'$job'"}'
    : > "$S/docker.log"
    # shellcheck disable=SC2086
    lc $cmd; eq "$RC" 1 "$cmd, label '$job'"; has "docker stop chat-api-run-1"; expect B; no_journal
    eq "$(changes)" 0 "$cmd: containers were changed"
  done; done
  sed 's/"running": true, "id": "manual"/"running": false, "id": "manual"/' "$S/containers.json" > "$ROOT/c"; cp "$ROOT/c" "$S/containers.json"
  add_container '{"id": "bot", "service": "bot", "job": "1"}'
  lc restore "$A" --yes; eq "$RC" 0 "a finished one is no problem"; yes "it was removed" grep -q manual "$S/containers.json"
  yes "a service with our label was removed" grep -q '"id": "bot"' "$S/containers.json"
  fresh
  killed '*run*-xzf*' during restore "$A" --yes
  yes "the killed command left its container" grep -q '"id": "run-' "$S/containers.json"
  lc restore "$A" --yes; eq "$RC" 0 "restore"; expect A
  no "our own container stays" grep -q '"id": "run-' "$S/containers.json"
}
t_stop_only_known_services() {
  fresh
  printf 'services:\n  bot:\n    image: b\n' > "$D/docker-compose.override.yml"
  add_container '{"id": "bot", "service": "bot"}'
  add_container '{"id": "old", "service": "removed-long-ago"}'
  add_container '{"id": "manual", "service": "api", "name": "chat-api-run-1", "oneoff": "True"}'
  lc stop; eq "$RC" 0 "stop"; eq "$(running)" "api removed-long-ago" "what still runs"; has "chat-api-run-1"
  lc help; has "your override file"
}
t_repair_takes_only_the_recorded_backup() {
  fresh
  local x="$ROOT/x.tar.gz"
  repack "$A" "$x" "sed 's/^CREDS_KEY=.*/CREDS_KEY=$(printf '%064d' 0)/' env > e; mv e env"
  cp "$A" "$ROOT/a"; cp "$x" "$A"
  rm "$D/.env"
  lc start; hasnt "$A"
  lc repair --from "$A"; eq "$RC" 1 "another file in the place of the backup"; no ".env was written" test -e "$D/.env"
  cp "$ROOT/a" "$A"
  lc repair --from "$x"; eq "$RC" 1 "the recorded backup is still there"; has "$A"; no ".env was written" test -e "$D/.env"
  lc start; printed; eq "$RC" 0 "the recorded one"
  fresh
  rm "$D/pin.env" "$D/.env"; no_containers
  lc repair --from "$A"; eq "$RC" 1 "no container shows the version"; has "pin.env"
  no "pin.env was written" test -e "$D/pin.env"; no ".env was written" test -e "$D/.env"
}
t_damaged_safety_copy_is_never_offered() {
  local safety
  fresh
  killed '*psql*' before restore "$A" --yes
  safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"; echo broken > "$safety"
  lc start; has "is missing or damaged"; hasnt "Safety copy of the data"
  lc restore "$A" --yes; printed; eq "$RC" 0 "without the safety copy"; hasnt "restore $safety"; has "is missing or damaged"
  fresh
  killed 'rm *.librechat-journal' before restore "$A" --yes
  safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"; echo broken > "$safety"
  lc update; printed; eq "$RC" 0 "start only"; hasnt "restore $safety"; has "is missing or damaged"
}
t_version_and_status_tell_the_truth() {
  fresh
  killed 'mv *pin.env.next *' after update
  lc version; eq "$RC" 1 "version"; has "Unfinished update"; has "To continue, run:"; hasnt "was started"
  no "a bare version" grep -qx "$NEW" <<< "$OUT"
  lc status; hasnt "Installed:   $NEW"; has "Running:     nothing"
  lc version; printed; has "$OLD is running again"; agrees "$OLD"
  fresh
  killed '*compose* up -d' before update
  eq "$(phase)" "update:start" "phase"
  lc version; eq "$RC" 1 "version"; hasnt "was started"
  lc update; hasnt "was started"; eq "$RC" 0 "update"
  lc stop; lc status; has "Installed:   $NEW"; has "Running:     nothing"
  fresh
  echo "$NEW" > "$S/sick"
  killed '*compose* logs *' before update --timeout 1
  lc status; eq "$RC" 0 "status"; hasnt "Running:     $NEW"; has "a container of $NEW is up, but LibreChat does not answer"; has "Unfinished update"
  fresh
  echo "$OLD" > "$S/sick"
  lc status; eq "$RC" 0 "status"; has "Installed:   $OLD"; hasnt "Running:     $OLD"; has "a container of $OLD is up, but LibreChat does not answer"
  : > "$S/sick"; sed "s/librechat:$OLD/librechat:v0.0.1/" "$S/containers.json" > "$ROOT/c"; cp "$ROOT/c" "$S/containers.json"
  lc status; eq "$RC" 0 "status"; hasnt "Running:     v0.0.1"; has "a container of v0.0.1 answers"; has "does not match the pinned image"
}
t_readers_change_nothing() {
  local at before cmd
  for at in '*mongodump*:backup' 'mv *pin.env.next *:update' "*psql*:restore $ROOT/home/chat/backups/a.tar.gz --yes"; do
    fresh
    # shellcheck disable=SC2086
    killed "${at%%:*}" before ${at#*:}
    before="$(tree "$D"; cat "$D/.librechat.lock")"
    for cmd in version status logs doctor help "update --check"; do
      # shellcheck disable=SC2086
      lc $cmd; eq "$(tree "$D"; cat "$D/.librechat.lock")" "$before" "$cmd changed something"
    done
  done
  for cmd in version status logs doctor help "update --check"; do
    fresh
    STUB_DURING='*mongodump*' STUB_DURING_RUN="'$H/bin/librechat' $cmd" lc backup; eq "$RC" 0 "backup while $cmd runs"
  done
}
t_copied_folder() {
  fresh
  local copy="$H/copy" cmd
  cp -Rp "$D" "$copy"
  : > "$S/docker.log"
  for cmd in stop start "backup --yes" "update --yes" repair "restore $A --yes"; do
    # shellcheck disable=SC2086
    lc $cmd --dir "$copy"; eq "$RC" 1 "$cmd in the copy"; has "is a copy of $D"
  done
  run bash "$SCRIPT" --dir "$copy" --bin-dir "$H/bin2"; eq "$RC" 1 "installer in the copy"; has "is a copy of $D"
  eq "$(running)" "$ALL" "the original runs"; eq "$(changes)" 0 "containers were changed"
  lc doctor --dir "$copy"; has "is a copy of $D"
  no_containers
  lc start --dir "$copy"; eq "$RC" 1 "also without containers"
}
t_refused_copy_deletes_nothing() {
  local copy="$H/copy" out="$H/outside" D="$D" cmd before
  # The lock file is compared too: its records have to stay. A command makes and removes its own work folder,
  # so the folder of the copy gets a new time. Only that time is left out: "ls -l" shows minutes.
  both() { ls -lR "$out"; tree "$copy" | awk '$NF == "." {print $1, $2, $3, $4, $5, $NF; next} 1'; cat "$copy/.librechat.lock"; }
  fresh
  mkdir "$out"
  killed '*pg_dump*' before backup "$out/x.tar.gz"
  yes "work of the killed backup" bash -c "ls -d '$out'/.librechat-work.*"
  cp -Rp "$D" "$copy"; before="$(both)"
  for cmd in stop start "backup --yes" "update --yes" repair "restore $A --yes"; do
    # shellcheck disable=SC2086
    lc $cmd --dir "$copy"; eq "$RC" 1 "$cmd in the copy"; has "is a copy of $D"; eq "$(both)" "$before" "$cmd in the copy changed something"
  done
  run bash "$SCRIPT" --dir "$copy" --bin-dir "$H/bin2"; has "is a copy of $D"; eq "$(both)" "$before" "the installer in the copy changed something"
  STUB_FAIL='*working_dir*' lc stop --dir "$copy"; has "Could not ask Docker"; eq "$(both)" "$before" "Docker could not be asked"
  STUB_INSTALL="$copy" killed '*working_dir*' before stop --dir "$copy"
  lc stop --dir "$copy"; yes "a killed command in the copy lost the records" grep -qF "$(ls -d "$out"/.librechat-work.*)" "$copy/.librechat.lock"
  mv "$D" "$H/moved"; rm -rf "$copy"; D="$H/moved"
  lc stop --dir "$D"; eq "$RC" 0 "the moved original"; eq "$(ls -A "$out")$(find "$D" -name '.librechat-work*' -o -name '.librechat.lock')" "" "it removes its own old work"
  D="$H/chat"; fresh
  mkdir "$out"
  STUB_DURING='*pg_dump*' STUB_DURING_RUN="cp -Rp '$D' '$copy'; '$H/bin/librechat' stop --dir '$copy' > '$ROOT/during' 2>&1; echo \$? >> '$ROOT/during'" lc backup "$out/x.tar.gz"
  eq "$RC" 0 "the backup in the original"; yes "its archive" test -s "$out/x.tar.gz"; eq "$(tail -n 1 "$ROOT/during")" 1 "stop in the copy"
}
t_moved_folder() {
  local new="$H/new place" D="$D"
  fresh
  killed '*psql*' before restore "$A" --yes
  mv "$D" "$new"; D="$new"
  lc start --dir "$new"; has "was moved"; hasnt "$H/chat/backups"
  printed; eq "$RC" 0 "printed command"; expect A
  lc version; eq "$OUT" "$OLD" "the command knows the new folder"
  rm "$D/.env"; lc start; has "$new/backups"; printed; eq "$RC" 0 "repair with the corrected path"
  D="$H/chat"; fresh; lc stop
  mv "$D" "$new"; D="$new"
  lc backup --dir "$new"; eq "$RC" 0 "backup of a moved install"; expect B; eq "$(running)" "" "it was stopped before"
  lc start; lc start; hasnt "was moved"; agrees "$OLD"
}
t_backup_before_the_update_is_gone() {
  local pre
  fresh
  echo "$NEW" > "$S/sick"
  killed '*compose* logs *' before update --timeout 1
  data C
  pre="$(newest pre-update)"; mv "$pre" "$ROOT/pre"
  lc update --timeout 1; eq "$RC" 1 "update"; has "$pre"; expect C; no_journal
  yes "safety copy of the current data" test -f "$(newest failed-update)"
  has "$A"; printed; eq "$RC" 0 "the other backup"; expect A; agrees "$OLD"
  : > "$S/sick"
  lc restore "$(newest failed-update)" --yes --allow-version-change; expect C
  fresh
  echo "$NEW" > "$S/sick"
  killed '*compose* logs *' before update --timeout 1
  data C
  echo broken > "$(newest pre-update)"; rm "$A"
  lc update --timeout 1; eq "$RC" 1 "update without any backup"; has "missing or damaged"; expect C; no_journal
  : > "$S/sick"
  printed; eq "$RC" 0 "the way out"; expect C; agrees "$NEW"
}
t_group_write() {
  reset_state
  mkdir -p "$H/bin"; chmod 775 "$H/bin"
  GROUP_MEMBERS=me,somebody install --pin-file "$NEW_PIN"; eq "$RC" 1 "another person in the group"; has "somebody"; has "chmod g-w"
  GROUP_MEMBERS="$(id -un)" install --pin-file "$NEW_PIN"; eq "$RC" 0 "only this user in the group"
  GROUP_MEMBERS=somebody lc doctor; eq "$RC" 1 "doctor"; has "chmod g-w"
  chmod 755 "$H/bin"; lc doctor; eq "$RC" 0 "doctor"; hasnt "nobody else can"
}
t_volume_archive() {
  fresh
  local x="$ROOT/x.tar.gz" f
  repack "$A" "$x" "mkdir v; ln -s /etc/passwd v/link; tar -C v -czf librechat-data.tar.gz .; rm -r v"
  lc restore "$x" --yes; eq "$RC" 1 "a link in the volume"; has "librechat-data.tar.gz"; expect B
  repack "$A" "$x" "for n in librechat-data images uploads; do mkdir v; tar -C v -xzf \$n.tar.gz; chmod 4777 v/sub/only-A; chmod 777 v/sub; tar -C v -czf \$n.tar.gz .; rm -r v; done"
  lc restore "$x" --yes; eq "$RC" 0 "restore"; expect A
  for f in "$S/live-data" "$D/images" "$D/uploads"; do eq "$(mode "$f/sub") $(mode "$f/sub/only-A")" "755 644" "modes in $f"; done
}
t_hints() {
  fresh
  killed '*psql*' before restore "$A" --yes
  rm "$D/.env"
  lc doctor; eq "$RC" 1 "doctor"; has "Unfinished restore"; has "To continue, run:"
  fresh; lc update
  lc update --pin-file "$OLD_PIN"; eq "$RC" 1 "older version"; printed; eq "$RC" 0 "printed command"; agrees "$OLD"
}
t_search_index_is_built_again() {
  fresh
  lc restore "$A" --yes; eq "$(cat "$S/live-marks")" "build again" "marks after a restore"
  echo "$NEW" > "$S/sick"; rm "$S/live-marks"
  lc update --timeout 1; eq "$(cat "$S/live-marks")" "build again" "marks after a rollback"
}

# ---------------------------------------------------------------- tests: sign-up switch

signup_in() { python3 -c 'import json,sys; print(" ".join(str(c["signup"]) for c in json.load(open(sys.argv[1])) if c["service"]=="api"))' "$S/containers.json"; }
t_signup() {
  local line want
  while IFS='|' read -r line want; do
    fresh; echo 2 > "$S/accounts"
    # shellcheck disable=SC2016
    { grep -v ALLOW_REGISTRATION "$D/.env"; printf 'ALLOW_REGISTRATION=no\n# caf\351 \\ $x\n'; } > "$ROOT/e"
    { cat "$ROOT/e"; printf '%b' "$line"; } > "$D/.env"; { cat "$ROOT/e"; printf '%b' "$want"; } > "$ROOT/want"
    chmod 640 "$D/.env"; : > "$S/docker.log"
    lc start --no-open; eq "$(signup_in)" True "open at first: $line"; : > "$S/docker.log"
    lc signup closed; eq "$RC" 0 "close: $line"; has "Sign-up is closed"
    yes "only the value changed: $line" cmp "$D/.env" "$ROOT/want"; eq "$(mode "$D/.env")" 640 "mode"
    eq "$(signup_in)" False "the running LibreChat"; eq "$(grep -cE 'docker (stop|rm|start)|compose.* up ' "$S/docker.log")" 1 "only one container is made again"
    yes "not the databases" grep -q 'up -d --no-deps --force-recreate api$' "$S/docker.log"
  done <<'EOF'
ALLOW_REGISTRATION=true\nLAST=1|ALLOW_REGISTRATION=false\nLAST=1
export ALLOW_REGISTRATION = "true" # mine\r\n|export ALLOW_REGISTRATION = "false" # mine\r\n
ALLOW_REGISTRATION=True  #x|ALLOW_REGISTRATION=false  #x
EOF
}
t_signup_refusals() {
  local before
  fresh; before="$(sha "$D/.env")"
  refused() { eq "$RC" 1 "$1"; eq "$(sha "$D/.env") $(signup_in)" "$before True" "$1: unchanged"; }
  echo 0 > "$S/accounts"; lc signup closed; refused "no account"; has "no account yet"; printed; eq "$RC $(signup_in)" "0 False" "printed command"
  lc signup open; eq "$RC $(signup_in)" "0 True" "open again"
  echo broken > "$S/accounts"; lc signup closed; refused "not known"; has "not known whether there is an account"
  echo 1 > "$S/accounts"
  printf 'services:\n  api:\n    environment:\n      ALLOW_REGISTRATION: "true"\n' > "$D/docker-compose.override.yml"
  lc signup closed; refused "override"; has "docker-compose.override.yml sets ALLOW_REGISTRATION"; has "Sign-up is open."
  fresh; killed '*mongodump*' before backup; echo 1 > "$S/accounts"; lc signup closed; refused "unfinished work"; has "unfinished"
  fresh; lc stop; lc signup closed; refused "stopped, accounts not known"
  lc signup closed --yes; eq "$RC" 0 "stopped"; has "from the next start"; eq "$(running)" "" "nothing was started"
  lc start; eq "$(signup_in)" False "after the start"
  # An empty value in the override file means no, and .env does not count.
  fresh; lc stop; printf 'services:\n  api:\n    environment:\n      ALLOW_REGISTRATION: ""\n' > "$D/docker-compose.override.yml"
  lc signup open; eq "$RC" 1 "empty in the override file"; has "sets ALLOW_REGISTRATION"; lc signup; has "Sign-up is closed from the next start"
  # The same .env once more as env_file is no other setting, and a file that only its owner can read is no obstacle.
  fresh; echo 1 > "$S/accounts"; printf 'services:\n  api:\n    env_file: [.env]\n' > "$D/docker-compose.override.yml"; chmod 400 "$D/.env"
  lc signup closed; eq "$RC $(signup_in) $(mode "$D/.env")" "0 False 400" "env_file .env, mode 400"
  printf 'ALLOW_REGISTRATION=false\n' > "$D/own.env"; printf 'services:\n  api:\n    env_file: own.env\n' > "$D/docker-compose.override.yml"
  before="$(sha "$D/.env")"; lc signup open; eq "$RC $(sha "$D/.env")" "1 $before" "another env_file"; has "sets ALLOW_REGISTRATION"
  # Closed already, so nothing starts again, but the other ways are still open.
  fresh; echo '{"registrationEnabled":false,"samlLoginEnabled":true,"openidLoginEnabled":true}' > "$S/config"
  for _ in 1 2; do lc signup closed; eq "$RC" 0 "closed already"; has "through: OpenID, SAML"; done
  # The override file wins over .env here too.
  echo '{"registrationEnabled":false,"socialLoginEnabled":true}' > "$S/config"
  printf 'services:\n  api:\n    environment:\n      ALLOW_SOCIAL_REGISTRATION: "true"\n' > "$D/docker-compose.override.yml"
  lc signup closed; has "through: social login"
  rm "$D/docker-compose.override.yml"; lc signup closed; hasnt "social login"
}
t_signup_spaces() { # LibreChat ignores spaces and tabs around the value, so these override files keep sign-up open
  local line before
  for line in '- ALLOW_REGISTRATION= true' 'ALLOW_REGISTRATION: "true\t"'; do
    fresh; echo 1 > "$S/accounts"; before="$(sha "$D/.env")"
    printf 'services:\n  api:\n    environment:\n      %s\n' "$line" > "$D/docker-compose.override.yml"
    kept() { eq "$RC $(sha "$D/.env") $(signup_in)" "1 $before True" "$1: $line"; has "docker-compose.override.yml sets ALLOW_REGISTRATION"; hasnt "Sign-up is closed"; }
    lc signup closed; kept "running"
    echo '{"registrationEnabled":false,"ldap":{"enabled":true}}' > "$S/config"
    lc signup closed; kept "with LDAP"; lc signup; has "The settings say open."
    lc stop; lc signup closed --yes; kept "stopped"; lc signup; has "Sign-up is open from the next start"
  done
}
t_signup_with_ldap() { # LibreChat says closed then, whatever the setting is, so only a new container counts
  local before
  fresh; echo '{"registrationEnabled":false,"ldap":{"enabled":true}}' > "$S/config"
  before="$(sha "$D/.env")"
  lc signup; has "does not say whether sign-up is open. The settings say open."; has "through: LDAP"
  lc signup open; eq "$RC $(sha "$D/.env")" "1 $before" "open"; has "Sign-up is still closed"; hasnt "does not answer"
  lc signup closed; eq "$RC $(signup_in)" "0 False" "closed"; hasnt "confirms"; has "through: LDAP"
  # The file says it already, the running LibreChat does not.
  fresh; sed 's/^ALLOW_REGISTRATION=.*/ALLOW_REGISTRATION=false/' "$D/.env" > "$ROOT/e"; cat "$ROOT/e" > "$D/.env"
  eq "$(signup_in)" True "at first"; echo '{"registrationEnabled":false,"ldap":{"enabled":true}}' > "$S/config"
  lc signup closed; eq "$RC $(signup_in)" "0 False" "closed in the file only"
}
t_signup_goes_back() {
  local before once="[ -e '$S/once' ] && : > '$S/sick' || { touch '$S/once';"
  ready() { fresh; echo 1 > "$S/accounts"; before="$(sha "$D/.env")"; }
  back() { eq "$(sha "$D/.env") $(signup_in)" "$before True" "$1: the old setting is in force"; has "Sign-up is open."; yes "$1: no work folder stays" test -z "$(find "$D" -maxdepth 1 -name '.librechat-work.*')"; }
  ready; STUB_DURING='*--force-recreate api' STUB_DURING_RUN="$once echo $OLD > '$S/sick'; }" lc signup closed --timeout 1
  eq "$RC" 1 "LibreChat does not start"; back "start fails"
  ready; STUB_DURING='*--force-recreate api' STUB_DURING_RUN="$once kill -TERM \$(sed -n 's/^PID=//p' '$D/.librechat.lock'); }" lc signup closed
  eq "$RC" 143 "TERM in the middle"; back "TERM"
  ready; echo '{"registrationEnabled":true}' > "$S/config"; lc signup closed
  eq "$RC" 1 "another setting wins"; has "Sign-up is still open"; back "another setting"
  ready; echo '{"registrationEnabled":true}' > "$S/config"; STUB_DURING='*--force-recreate api' STUB_DURING_RUN="chmod 500 '$D'" lc signup closed
  chmod 700 "$D"; eq "$RC $(val "$D/.env" ALLOW_REGISTRATION)" "1 false" ".env cannot be put back"; hasnt "old setting is back"; has "ALLOW_REGISTRATION=false"
  ready; STUB_DURING='*inspect*' STUB_DURING_RUN="chmod 500 '$D'" lc signup closed; chmod 700 "$D"
  eq "$RC $(sha "$D/.env")" "1 $before" ".env was never changed"; has "Nothing was changed."; hasnt "put back"
}

# ---------------------------------------------------------------- tests: in a terminal

in_terminal() { # CASE command...
  run python3 "$REPO/install/tests/test-terminal.py" "$@"
  eq "$RC" 0 "terminal: $1"
}
t_terminal_update() {
  fresh; in_terminal update "$H/bin/librechat" update
  eq "$(api_version)" "$NEW" "running image"; no_journal
}
t_terminal_failed_update() {
  fresh; echo "$NEW" > "$S/sick"; echo 'MY_TOKEN=plainlogsecret' >> "$D/.env"
  STUB_LOGS='plainlogsecret and the last words' in_terminal failed "$H/bin/librechat" update --timeout 1
  agrees "$OLD"; expect B
}
t_terminal_text_from_outside() {
  fresh; echo 'MY_TOKEN=plainlogsecret' >> "$D/.env"
  add_container '{"id": "bad", "service": "bad\u001b]0;label\u0007svc"}'
  # Home shows the version from the file as it is.
  sed $'s/^RELEASE_VERSION=.*/&\e]0;pin\a/' "$D/pin.env" > "$ROOT/p"
  STUB_FAIL='*up -d*' STUB_FAIL_TEXT=$'docker says plainlogsecret \e]0;title\a\e[2J' \
    in_terminal outside "$H/bin/librechat"
  cp "$ROOT/p" "$D/pin.env"; in_terminal outside_home "$H/bin/librechat"
  fresh; echo 'REDIS_KEY_PREFIX=librechat' >> "$D/.env"
  cp -Rp "$D" "$H/first"$'\e]0;folder\a'; printf 'FOLDER=%s\n' "$H/first"$'\e]0;folder\a' >> "$D/.librechat-managed"
  in_terminal outside_doctor "$H/bin/librechat" doctor
}
t_terminal_early_keys() { fresh; in_terminal early "$H/bin/librechat" restore "$A"; expect B; }
t_terminal_apart() { fresh; mkdir -p "$ROOT/disk"; api_settings "    volumes:"$'\n'"      - $ROOT/disk:/app/client/public/images"; in_terminal apart "$H/bin/librechat" backup; }
t_terminal_narrow() { fresh; in_terminal narrow "$H/bin/librechat" --dir "$D"; }
t_terminal_another_database() {
  fresh; echo "$NEW" > "$S/sick"
  STUB_DURING='*psql*' STUB_DURING_RUN="printf 'services:\n  api:\n%s\n' '$EXTERNAL' > '$D/docker-compose.override.yml'" in_terminal database "$H/bin/librechat" update --timeout 1
}
t_terminal_safety_copy() {
  fresh; cp "$A" "$H/a.tar.gz"
  killed '*dropDatabase*' before restore "$H/a.tar.gz" --yes; rm "$H/a.tar.gz"
  in_terminal safety "$H/bin/librechat"; expect B; no_journal
}
t_terminal_home() { fresh; echo 0 > "$S/accounts"; in_terminal home "$H/bin/librechat"; eq "$(signup_in) $(running)" "False $ALL" "only sign-up was changed"; }
t_terminal_stop_keys() { fresh; in_terminal stop_keys "$H/bin/librechat"; }
t_terminal_plain() { fresh; in_terminal plain "$H/bin/librechat"; }
t_terminal_piped() { reset_state; in_terminal piped "$SCRIPT" --dir "$D" --bin-dir "$H/bin" --pin-file "$NEW_PIN"; }

# ---------------------------------------------------------------- run

reset_state
install --pin-file "$OLD_PIN" --no-open
[ "$RC" -eq 0 ] || { TEST=template; bad "install"; exit 1; }
# On macOS the databases are in volumes, not in this folder.
[ "$(uname -s)" = Darwin ] || printf 'A' > "$D/data-node/x"
data A
lc backup "$D/backups/a.tar.gz"
[ "$RC" -eq 0 ] || { TEST=template; bad "backup"; exit 1; }
data B
BASE_IMPORTS="$(imports)"
mkdir "$ROOT/template"
cp -Rp "$H" "$ROOT/template/home"
cp -Rp "$S" "$ROOT/template/state"

n=0
for TEST in $(declare -F | awk '$3 ~ /^t_/ {print $3}'); do
  n=$((n + 1))
  case "$SELECT" in
    1/2|2/2) [ $((n % 2)) -eq $((${SELECT%/2} % 2)) ] || continue ;;
    *) # shellcheck disable=SC2254
      case "$TEST" in $SELECT|t_$SELECT) ;; *) continue ;; esac ;;
  esac
  failed="$FAILED"
  "$TEST"
  if [ "$FAILED" -eq "$failed" ]; then printf 'ok   %s\n' "$TEST"; fi
done
printf '%s checks passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
