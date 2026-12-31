#!/usr/bin/env bash
# The installer and the librechat command against real Docker, the real images and the real API.
# For a clean Linux machine only. Usage: e2e-linux-docker.sh [restore|update]
#
# restore: install, rerun, backup; restore killed while it replaces live data (twice); restore
#          killed after the restored version was ready; edited or missing Compose file with live
#          data; restore on an install that has settings but no data; search after a restore; the
#          user's own containers; an external database, also by env_file and after interrupted work, and
#          then the bundled one again; reading commands during a backup; copied
#          and moved folder; an unrelated Compose project stays as it is; scheduled chats.
# update:  rollback of a version that is not ready, also killed half way; no disk space during the
#          rollback; image that does not exist; kill in the file switch, also with old files
#          missing; kill after the new version was ready; rollback without the backup from before
#          the update; clean end state.
set -euo pipefail
umask 077

PART="${1:-restore}"
REPO="$(cd "$(dirname "$0")/../.." && pwd -P)"
SCRIPT="$REPO/install/install.sh"
NEW_PIN="$REPO/install/pin.env"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/lc-e2e.XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
TRANSCRIPT="${E2E_TRANSCRIPT:-$ROOT/transcript.log}"
PORT=13080 ADMIN_PORT=13000
D="$ROOT/install dir" BIN="$ROOT/bin dir" CLI="$ROOT/bin dir/librechat"
EMAIL=e2e-admin@example.com PASS='LcE2ePass!94827163'
KEY_A=sk-e2e-provider-key-A-9f8e7d6c5b4a3210fedcba98 KEY_B=sk-e2e-provider-key-B-0123456789abcdef01234567
CONVO=4c9e1402-f746-479d-8a18-2dfab1bf750f
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
PROXY_PID="" EVENTS_PID="" OUT="" VOLATILE=" "
SECRETS="$ROOT/secrets"
printf '%s\n' "$PASS" "$KEY_A" "$KEY_B" > "$SECRETS"
exec > >(tee "$TRANSCRIPT") 2>&1

val() { sed -n "s/^$2=//p" "$1" | tail -n 1; }
say() { printf '\n=== [%4ss] %s\n' "$SECONDS" "$*"; }
passed() { printf 'PASS: %s\n' "$*"; }
broken() { printf 'E2E ERROR: %s\n' "$*"; exit 1; }
on_exit() {
  local rc=$?
  [ -z "$PROXY_PID" ] || kill "$PROXY_PID" 2>/dev/null || true
  [ -z "$EVENTS_PID" ] || kill "$EVENTS_PID" 2>/dev/null || true
  if [ "$rc" -ne 0 ]; then
    echo "--- state at the failure"
    cat "$D/.librechat-journal" 2>/dev/null || echo "no journal"
    docker ps -a --format '{{.Names}} {{.Image}} {{.Status}}'
    ls -la "$D" "$D/backups" || true
  fi
  if mountpoint -q "$D/backups"; then sudo umount "$D/backups"; fi
  wipe_docker || true
  echo "=== E2E $PART finished with exit code $rc after ${SECONDS}s"
  exit "$rc"
}
trap on_exit EXIT
wipe_docker() {
  local ids project
  project="$(val "$D/.librechat-managed" PROJECT_NAME)"
  [ -n "$project" ] || return 0
  ids="$(docker ps -aq --filter "label=com.docker.compose.project=$project")"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm -f $ids >/dev/null
  ids="$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker volume rm $ids >/dev/null
}

# ---------------------------------------------------------------- running the command

# run WANTED_EXIT command...: shows the output and keeps it in OUT
run() {
  local want="$1" rc=0
  shift
  echo "\$ $*"
  OUT="$("$@" 2>&1)" || rc=$?
  printf '%s\n' "$OUT" | sed 's/^/  | /'
  [ "$rc" -eq "$want" ] || broken "exit code $rc, expected $want: $*"
}
has() { case "$OUT" in *"$1"*) ;; *) broken "the output does not say: $1" ;; esac; }
hasnt() { case "$OUT" in *"$1"*) broken "the output says: $1" ;; esac; }
# printed WANTED_EXIT: runs the last printed command exactly as shown, in a fresh shell
printed() {
  local line
  line="$(printf '%s\n' "$OUT" | awk '/run:$/ {take = 1; next} take {sub(/^ +/, ""); last = $0; take = 0} END {print last}')"
  [ -n "$line" ] || broken "no command was printed"
  echo "(printed command, in a fresh shell)"
  run "$1" env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME="$HOME" bash -c "$line"
}

# These stand before docker, mv and rm. They kill the command with SIGKILL right before (or after)
# the step that matches KILL_ON, so the kill always lands at the same point.
SHIM="$ROOT/shim"
mkdir "$SHIM"
for tool in docker mv rm; do
  cat > "$SHIM/$tool" <<EOF
#!/usr/bin/env bash
line="$tool \$*"
die_here() {
  printf '%s\n' "\$line" | tail -c 170 > "$ROOT/killed-at"
  kill -9 "\$(sed -n 's/^PID=//p' "$D/.librechat.lock")"
  exit 137
}
if [[ "\$line" == \$KILL_ON && "\$KILL_WHEN" == before ]]; then die_here; fi
"$(command -v $tool)" "\$@"; rc=\$?
if [[ "\$line" == \$KILL_ON ]]; then die_here; fi
exit \$rc
EOF
done
chmod +x "$SHIM"/*
# killed GLOB before|after JOURNAL_PHASE JOURNAL_STEP command...
killed() {
  local glob="$1" when="$2" phase="$3" step="$4"
  shift 4
  rm -f "$ROOT/killed-at"
  run 137 env PATH="$SHIM:$PATH" KILL_ON="$glob" KILL_WHEN="$when" "$CLI" "$@"
  echo "[kill] SIGKILL $when this step: $(head -n 1 "$ROOT/killed-at")"
  echo "[kill] last line of the command: $(printf '%s\n' "$OUT" | tail -n 1)"
  echo "[kill] journal:"
  sed 's/^/  | /' "$D/.librechat-journal"
  eq "$(val "$D/.librechat-journal" OP):$(val "$D/.librechat-journal" PHASE):$(val "$D/.librechat-journal" STEP)" "$phase:$step" "phase of the kill"
}
eq() { [ "$1" = "$2" ] || broken "$3: got '$1', expected '$2'"; }

# While work is unfinished, plain Docker Compose in the folder must not be able to start LibreChat.
no_plain_start() {
  if (cd "$D" && docker compose up -d) 2>&1 | sed 's/^/  | /'; then broken "plain docker compose started something"; fi
  eq "$(running_api)" "" "LibreChat is stopped"
  echo "[ok] plain docker compose up does not start LibreChat now"
}
running_api() { docker ps --filter name='^LibreChat$' --format '{{.Names}}'; }
# agrees PIN: version, status and the digests of all six running containers belong to this pin
agrees() {
  local pair want id digests
  eq "$("$CLI" version 2>&1)" "$(val "$1" RELEASE_VERSION)" "librechat version"
  run 0 "$CLI" status
  has "Installed:   $(val "$1" RELEASE_VERSION)"; has "Running:     $(val "$1" RELEASE_VERSION)"; hasnt "Warning"; hasnt "Unfinished"
  for pair in LibreChat:API admin-panel:ADMIN_PANEL chat-mongodb:MONGODB chat-meilisearch:MEILISEARCH vectordb:VECTORDB rag_api:RAG_API; do
    want="$(val "$1" "IMAGE_${pair#*:}")"
    eq "$(docker inspect -f '{{.State.Running}}' "${pair%%:*}")" true "${pair%%:*} runs"
    id="$(docker inspect -f '{{.Image}}' "${pair%%:*}")"
    digests="$(docker image inspect -f '{{range .RepoDigests}}{{.}} {{end}}' "$id")"
    case "$digests" in *"${want##*@}"*) ;; *) broken "${pair%%:*} runs $digests, expected $want" ;; esac
  done
  curl -fsS "http://127.0.0.1:$PORT/readyz" >/dev/null || broken "LibreChat does not answer"
  [ ! -e "$D/.librechat-journal" ] || broken "a journal is left"
  echo "[ok] message, version, status and the digests of six running containers agree: $(val "$1" RELEASE_VERSION)"
}
newest() { find "$D/backups" -name "$1*.tar.gz" -printf '%T@ %p\n' | sort -n | tail -n 1 | cut -d' ' -f2-; }

# ---------------------------------------------------------------- data

mongo() { docker exec -i chat-mongodb mongosh --quiet LibreChat --eval "$1"; }
sql() { docker exec -i vectordb psql -q -tA -v ON_ERROR_STOP=1 -U myuser -d mydatabase; }
api() { # METHOD PATH [curl arguments]
  local method="$1" path="$2"
  shift 2
  curl -sS -X "$method" -A "$UA" -H "Origin: http://localhost:$PORT" ${TOKEN:+-H "Authorization: Bearer $TOKEN"} "http://127.0.0.1:$PORT$path" "$@"
}
login() {
  TOKEN=""
  TOKEN="$(api POST /api/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["user"]["role"]=="ADMIN"; print(d["token"])')" || broken "login failed"
}
record() { # ID: one more record, written like a user would while this version runs
  mongo "db.e2e_records.insertOne({_id: '$1'})" >/dev/null
  docker exec LibreChat sh -c "echo $1 > /app/data/e2e/$1.txt"
}
has_record() {
  eq "$(mongo "print(db.e2e_records.countDocuments({_id: '$1'}))")" 1 "record $1 in MongoDB"
  docker exec LibreChat test -f "/app/data/e2e/$1.txt" || broken "file $1 is gone"
  echo "[ok] the record '$1' is still there"
}

first_data() {
  local code
  code="$(api POST /api/auth/register -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
    -d "{\"name\":\"E2E\",\"username\":\"e2e\",\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"confirm_password\":\"$PASS\"}")"
  case "$code" in 200|201) ;; *) broken "registration failed: $code" ;; esac
  login
  cat > "$ROOT/convo.json" <<EOF
{"conversationId": "$CONVO", "endpoint": "openAI", "title": "Set", "exportAt": "2026-12-31T12:00:00Z", "branches": false, "recursive": false,
 "messages": [{"messageId": "ed3fdaaa-e174-4d70-89a9-b06e70939723", "conversationId": "$CONVO", "createdAt": "2026-12-31T12:00:00.000Z",
  "endpoint": "openAI", "error": false, "isCreatedByUser": true, "isEdited": false, "model": null, "parentMessageId": null,
  "sender": "user", "text": "Set", "unfinished": false, "updatedAt": "2026-12-31T12:00:00.000Z"}]}
EOF
  code="$(api POST /api/convos/import -o /dev/null -w '%{http_code}' -F "file=@$ROOT/convo.json;type=application/json")"
  case "$code" in 200|201) ;; *) broken "conversation import failed: $code" ;; esac
  # The import gives the conversation and its message new ids.
  CONVO="$(mongo 'print(db.conversations.findOne().conversationId)')" PARENT="$(mongo 'print(db.messages.findOne().messageId)')"
  case "$CONVO:$PARENT" in *undefined*|*null*|:*|*:) broken "the imported conversation has no ids: $CONVO:$PARENT" ;; esac
  base64 -d > "$ROOT/pixel.png" <<< iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==
  code="$(api POST /api/files/images -o /dev/null -w '%{http_code}' -F endpoint=openAI -F file_id=11111111-2222-4333-8444-555555555555 \
    -F message_file=true -F width=1 -F height=1 -F "file=@$ROOT/pixel.png;type=image/png")"
  case "$code" in 200|201) ;; *) broken "image upload failed: $code" ;; esac
  printf 'version: 1.3.20\ncache: true\n' > "$D/librechat.yaml"
  printf '# my own override\nservices: {}\n' > "$D/docker-compose.override.yml"
  passed "first user is ADMIN, conversation imported and image uploaded through the API"
}

# schedule_call WANTED_CODE METHOD PATH [curl arguments]: the answer goes to answer.json
schedule_call() {
  local want="$1" code
  shift
  code="$(api "$@" -o "$ROOT/answer.json" -w '%{http_code}')"
  echo "  $1 $2 -> HTTP $code"
  [ "$code" = "$want" ] || broken "expected HTTP $want, the answer is: $(head -c 600 "$ROOT/answer.json")"
}
# A schedule that would run in 300 days is saved, read back and deleted. No model is asked.
# LibreChat itself keeps scheduled chats off until librechat.yaml allows them (HTTP 403). A
# scheduler that did not start answers 503 before that.
schedule_works() {
  local json='Content-Type: application/json' agent id
  eq "$(grep -B1 '^SCHEDULES_SINGLE_PROCESS=' "$D/.env")" "# Only right while one LibreChat process uses this database."$'\n'"SCHEDULES_SINGLE_PROCESS=true" "lines in .env"
  if docker logs LibreChat 2>&1 | grep -iE 'scheduler NOT started|write routes are PERMANENTLY'; then broken "scheduled chats are off"; fi
  schedule_call 201 POST /api/agents -H "$json" -d '{"name":"Throwaway","provider":"openAI","model":"gpt-4o-mini"}'
  agent="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$ROOT/answer.json")"
  python3 - "$agent" "$(date -u -d '+300 days' +%Y-%m-%dT%H:00:00.000Z)" > "$ROOT/schedule.json" <<'PY'
import json, sys
print(json.dumps({"name": "Throwaway", "prompt": "Never sent", "agent_id": sys.argv[1], "timezone": "Europe/Rome", "target": "new",
                  "enabled": True, "cadence": {"frequency": "once", "at": sys.argv[2]}, "clientRequestId": "e2e-throwaway"}))
PY
  schedule_call 403 POST /api/schedules -H "$json" -d "@$ROOT/schedule.json"
  cp "$D/librechat.yaml" "$D/docker-compose.override.yml" "$ROOT/"
  printf 'interface:\n  schedules: true\n' >> "$D/librechat.yaml"
  printf 'services:\n  api:\n    volumes:\n      - type: bind\n        source: ./librechat.yaml\n        target: /app/librechat.yaml\n' > "$D/docker-compose.override.yml"
  run 0 "$CLI" stop
  run 0 "$CLI" start --no-open
  login
  schedule_call 201 POST /api/schedules -H "$json" -d "@$ROOT/schedule.json"
  id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$ROOT/answer.json")"
  schedule_call 200 GET "/api/schedules/$id"
  python3 - "$ROOT/schedule.json" "$ROOT/answer.json" <<'PY' || broken "the saved schedule is another one"
import datetime, json, sys
sent, got = (json.load(open(f)) for f in sys.argv[1:])
for k in ("name", "prompt", "agent_id", "timezone", "target", "enabled"):
    print(f"  read back {k}: {got.get(k)}")
    assert got.get(k) == sent[k], k
print("  read back cadence:", got["cadence"], "next run:", got["nextRunAt"], "runs:", got["runCount"])
when = lambda t: datetime.datetime.fromisoformat(t.replace("Z", "+00:00"))
assert got["cadence"]["frequency"] == "once" and when(got["cadence"]["at"]) == when(sent["cadence"]["at"]) and got["runCount"] == 0
assert when(got["nextRunAt"]) - datetime.datetime.now(datetime.timezone.utc) > datetime.timedelta(days=299)
PY
  schedule_call 200 DELETE "/api/schedules/$id"
  schedule_call 404 GET "/api/schedules/$id"
  # LibreChat keeps an empty record for a while, to recognize a repeated request.
  eq "$(mongo 'print(db.schedules.find().toArray().filter((s) => s.name || s.prompt || s.agent_id || s.cadence).length)')" 0 "schedules with content in the database"
  schedule_call 200 DELETE "/api/agents/$agent"
  cat "$ROOT/librechat.yaml" > "$D/librechat.yaml"
  cat "$ROOT/docker-compose.override.yml" > "$D/docker-compose.override.yml"
  passed "the first user can save, read and delete a schedule"
}

# put_set A|B: the same record ids get this value in every store, plus records, collections, a
# database, tables, a schema and files that exist only in this set. The other set's extras go.
put_set() {
  local l="$1" o=A key="$KEY_A" dir
  if [ "$l" = A ]; then o=B; else key="$KEY_B"; fi
  login
  api PUT /api/keys -f -o /dev/null -H 'Content-Type: application/json' -d "{\"name\":\"openAI\",\"value\":\"$key\",\"expiresAt\":null}"
  mongo "db.e2e_records.deleteMany({}); db.e2e_records.insertMany([{_id: 'shared', v: '$l'}, {_id: 'only-$l', v: '$l'}]);
    db.e2e_collection_$o.drop(); db.e2e_collection_$l.insertOne({_id: 1, v: '$l'});
    db.getSiblingDB('e2e_db_$o').dropDatabase(); db.getSiblingDB('e2e_db_$l').things.insertOne({_id: 1, v: '$l'});
    db.users.updateOne({email: '$EMAIL'}, {\$set: {name: 'Name $l'}});
    db.conversations.updateMany({}, {\$set: {title: 'Set $l'}});
    db.messages.updateMany({}, {\$set: {text: 'Set $l'}});
    if (db.conversations.countDocuments({title: 'Set $l'}) !== 1 || db.messages.countDocuments({text: 'Set $l'}) !== 1) throw new Error('no conversation');" >/dev/null
  sql <<EOF
SET client_min_messages TO warning;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS e2e_vectors (id text PRIMARY KEY, v text, e vector(3));
DELETE FROM e2e_vectors;
INSERT INTO e2e_vectors VALUES ('shared', '$l', '[1,2,3]'), ('only-$l', '$l', '[4,5,6]');
DROP TABLE IF EXISTS e2e_table_$o; CREATE TABLE IF NOT EXISTS e2e_table_$l (v text);
DROP SCHEMA IF EXISTS e2e_schema_$o CASCADE; CREATE SCHEMA IF NOT EXISTS e2e_schema_$l; CREATE TABLE IF NOT EXISTS e2e_schema_$l.t (v text);
EOF
  docker exec LibreChat sh -c "rm -rf /app/data/e2e && mkdir /app/data/e2e && echo $l > /app/data/e2e/shared.txt && echo $l > /app/data/e2e/only-$l.txt"
  for dir in images uploads; do
    rm -rf "${D:?}/$dir/e2e"; mkdir "$D/$dir/e2e"
    echo "$l" > "$D/$dir/e2e/shared.txt"; echo "$l" > "$D/$dir/e2e/only-$l.txt"
  done
}

volume_sh() { docker run --rm -v "$(val "$D/.librechat-managed" PROJECT_NAME)_librechat-data:/v" alpine:3.22 sh -c "$1"; }
# What each store holds for the shared record. Works while LibreChat is stopped.
letters() {
  printf 'mongodb=%s pgvector=%s volume=%s images=%s uploads=%s' \
    "$(mongo "print((db.e2e_records.findOne({_id: 'shared'}) || {v: 'none'}).v)")" \
    "$(echo "SELECT v FROM e2e_vectors WHERE id = 'shared'" | sql)" \
    "$(volume_sh 'cat /v/e2e/shared.txt 2>/dev/null || echo none')" \
    "$(cat "$D/images/e2e/shared.txt" 2>/dev/null || echo none)" "$(cat "$D/uploads/e2e/shared.txt" 2>/dev/null || echo none)"
}

# Every record id of every database, the content of the records that matter, the whole pgvector
# dump, and a hash of every file. Sign-in sessions and logs are left out.
snapshot() {
  # shellcheck disable=SC2016
  mongo '
    const show = { users: ["name", "email", "role"], conversations: ["title", "conversationId"], messages: ["text"],
      files: ["file_id", "filepath"], keys: ["name", "value"] };
    for (const n of db.getMongo().getDBNames().sort()) {
      if (["admin", "config", "local"].includes(n)) continue;
      const d = db.getSiblingDB(n);
      for (const c of d.getCollectionNames().sort()) {
        if (["sessions", "logs", "tokens"].includes(c)) continue;
        print(`mongo ${n}.${c}`);
        d.getCollection(c).find().sort({ _id: 1 }).forEach((r) => {
          const part = c.startsWith("e2e") || n.startsWith("e2e") ? r : Object.fromEntries((show[c] || []).map((k) => [k, r[k]]));
          print(`mongo ${n}.${c} ${EJSON.stringify(r._id)} ${EJSON.stringify(part)}`);
        });
      }
    }' > "$ROOT/mongo.txt"
  docker exec vectordb pg_dump -U myuser -d mydatabase --no-owner > "$ROOT/pg.txt"
  {
    python3 - "$ROOT/mongo.txt" <<'PY'
import hashlib, sys
for line in open(sys.argv[1]):
    part = line.rstrip("\n").split(" ", 3)
    print(" ".join(part[:3]) + (" " + hashlib.sha256(part[3].encode()).hexdigest()[:16] if len(part) > 3 else ""))
PY
    grep -vE '^(--|\\(un)?restrict |$)' "$ROOT/pg.txt" | sed 's/^/pg /'
    volume_sh 'cd /v && find . -type f -exec sha256sum {} +' | sort -k2 | sed 's/^/volume /'
    (cd "$D" && find images uploads -type f -exec sha256sum {} + | sort -k2 | sed 's/^/file /')
    (cd "$D" && sha256sum .env pin.env docker-compose.yml docker-compose.override.yml librechat.yaml | sed 's/^/config /')
  } > "$1"
  rm -f "$ROOT/mongo.txt" "$ROOT/pg.txt"
}
# same FILE: this very moment equals the snapshot
same() {
  local c want="$ROOT/want" now="$ROOT/now"
  snapshot "$now.all"
  cp "$1" "$want.all"
  for f in "$want" "$now"; do
    cp "$f.all" "$f"
    for c in $VOLATILE; do grep -v "^mongo $c " "$f" > "$f.x" || true; mv "$f.x" "$f"; done
  done
  if diff "$want" "$now" > "$ROOT/diff"; then return 0; fi
  echo "difference (< expected, > now):"
  cut -c1-160 "$ROOT/diff" | head -n 20
  return 1
}
# exactly A|B: every store equals the set, and the app shows it and can decrypt the stored key
exactly() {
  local l="$1" key="$KEY_A" enc
  [ "$l" = A ] || key="$KEY_B"
  same "$ROOT/set-$l" || broken "the stores do not hold exactly set $l"
  login
  case "$(api GET /api/convos -f)" in *"\"Set $l\""*) true ;; *) false ;; esac || broken "the conversation of set $l is not shown"
  enc="$(mongo "print(db.keys.findOne({name: 'openAI'}).value)")"
  eq "$(printf '%s' "$enc" | docker exec -i LibreChat node -e '
    const fs = require("fs"), c = require("crypto"), env = {};
    for (const l of fs.readFileSync("/app/.env", "utf8").split(/\r?\n/)) { const i = l.indexOf("="); if (i > 0 && l[0] !== "#") env[l.slice(0, i)] = l.slice(i + 1); }
    const p = fs.readFileSync(0, "utf8").trim().split(":"), key = Buffer.from(env.CREDS_KEY, "hex");
    const [alg, iv, data] = p[0] === "v3" ? ["aes-256-ctr", p[1], p.slice(2).join(":")] : p.length > 1 ? ["aes-256-cbc", p[0], p.slice(1).join(":")] : ["aes-256-cbc", env.CREDS_IV, p[0]];
    const d = c.createDecipheriv(alg, key, Buffer.from(iv, "hex"));
    const plain = Buffer.concat([d.update(Buffer.from(data, "hex")), d.final()]).toString();
    console.log(c.createHash("sha256").update(plain).digest("hex"));')" \
    "$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)" "decrypted provider key"
  echo "[ok] every store holds exactly set $l ($(wc -l < "$ROOT/set-$l") lines compared) and the stored key decrypts"
}

# One message that only this set has, written and removed through the API, so that LibreChat puts it
# into the search index and takes it out again while it runs.
word() { if [ "$1" = A ]; then echo quokkamarble; else echo zebraquartz; fi; }
word_id() { if [ "$1" = A ]; then echo aaaaaaaa-1111-4111-8111-111111111111; else echo bbbbbbbb-2222-4222-8222-222222222222; fi; }
add_word() {
  api POST "/api/messages/$CONVO" -f -o /dev/null -H 'Content-Type: application/json' -d "{\"messageId\":\"$(word_id "$1")\",\"conversationId\":\"$CONVO\",
    \"parentMessageId\":\"$PARENT\",\"sender\":\"User\",\"isCreatedByUser\":true,\"endpoint\":\"openAI\",\"text\":\"$(word "$1")\"}" \
    || broken "the message of set $1 was not saved"
}
remove_word() { api DELETE "/api/messages/$CONVO/$(word_id "$1")" -f -o /dev/null || broken "the message of set $1 was not removed"; }
search_api() { api GET "/api/messages?search=$(word "$1")" -f; }
index_texts() {
  docker exec LibreChat node -e '
    const key = require("fs").readFileSync("/app/.env", "utf8").match(/^MEILI_MASTER_KEY=(.*)$/m)[1].trim();
    fetch("http://meilisearch:7700/indexes/messages/documents?limit=50", { headers: { Authorization: "Bearer " + key } })
      .then((r) => r.json()).then((d) => console.log((d.results || []).map((m) => m.text).sort().join("+")));' 2>/dev/null || true
}
# search_finds A|B: the search of the app finds the message of this set and not that of the other
# one, and the index holds nothing else. "live" only shows the index: put_set writes past it.
search_finds() {
  local l="$1" o=A found=""
  [ "$l" = B ] || o=B
  login
  for _ in $(seq 1 45); do
    found="$(index_texts)"
    if case "$(search_api "$l")" in *"\"$(word_id "$l")\""*) true ;; *) false ;; esac && { [ "${2:-}" = live ] || [ "$found" = "Set $l+$(word "$l")" ]; }; then
      case "$(search_api "$o")" in *"$(word_id "$o")"*) broken "the search still finds the message of set $o" ;; esac
      echo "[ok] the search finds '$(word "$l")' and not '$(word "$o")', the index holds: $found"
      return 0
    fi
    sleep 2
  done
  broken "the search does not find the message of set $l, the index holds '$found'"
}

install_it() { # PIN
  # shellcheck disable=SC2016
  run 0 bash -c 'bash -s -- "$@" < "$0"' "$SCRIPT" --dir "$D" --bin-dir "$BIN" --port "$PORT" --admin-port "$ADMIN_PORT" --pin-file "$1" --timeout 240 --non-interactive
  has "The first account is the admin"
  for k in CREDS_KEY CREDS_IV JWT_SECRET JWT_REFRESH_SECRET MEILI_MASTER_KEY ADMIN_PANEL_SESSION_SECRET; do val "$D/.env" "$k" >> "$SECRETS"; done
}
# Collections whose record ids change on a plain restart cannot tell sets apart.
find_volatile() {
  local c
  snapshot "$ROOT/before"
  run 0 "$CLI" stop
  run 0 "$CLI" start --no-open
  snapshot "$ROOT/after"
  for c in $(diff "$ROOT/before" "$ROOT/after" | awk '$2 == "mongo" {print $3}' | sort -u); do
    case "$c" in *e2e*|LibreChat.users|LibreChat.conversations|LibreChat.messages|LibreChat.files|LibreChat.keys) broken "a restart changed $c" ;; esac
    VOLATILE="$VOLATILE$c "
  done
  echo "[info] a plain restart changes records in these collections, their ids are not compared:$VOLATILE"
}

# ---------------------------------------------------------------- part 1

part_restore() {
  local a="$ROOT/backup of A.tar.gz" safety others="$ROOT/others" how before
  say "Another Compose project that uses the old default name"
  for v in librechat_pgdata2 librechat_librechat-data; do
    docker volume create --label com.docker.compose.project=librechat "$v" >/dev/null
    docker run --rm -v "$v:/v" alpine:3.22 sh -c 'head -c 3000000 /dev/urandom > /v/data; echo mine > /v/note'
  done
  other_volumes() { for v in librechat_pgdata2 librechat_librechat-data; do docker run --rm -v "$v:/v" alpine:3.22 sh -c 'cd /v && find . -exec stat -c "%n %a %u %s %Y" {} + && sha256sum data note'; done; }
  other_volumes > "$others"

  say "Install $(val "$NEW_PIN" RELEASE_VERSION)"
  install_it "$NEW_PIN"
  agrees "$NEW_PIN"
  eq "$(stat -c %a "$D") $(stat -c %a "$D/.env")" "700 600" "modes"
  for c in LibreChat admin-panel; do
    docker port "$c"
    if docker port "$c" | grep -v ' 127.0.0.1:'; then broken "$c is open to the network"; fi
  done
  eq "$(cd "$D" && docker compose ps --services | sort | tr '\n' ' ')" "admin-panel api meilisearch mongodb rag_api vectordb " "plain docker compose in the folder"
  first_data
  for _ in $(seq 1 30); do docker exec rag_api python -c 'import urllib.request as u; u.urlopen("http://127.0.0.1:8000/health")' 2>/dev/null && break; sleep 2; done
  docker exec rag_api python -c 'import urllib.request as u; print("rag_api health", u.urlopen("http://127.0.0.1:8000/health").status)'
  docker exec LibreChat node -e 'Promise.all(["http://meilisearch:7700/health", "http://admin-panel:3000/"].map(async (u) => console.log(u, (await fetch(u)).status))).catch((e) => { console.log(e); process.exit(1); })'
  passed "all six services work with a folder of mode 700, ports only on this computer"

  say "Scheduled chats"
  schedule_works

  say "Close the sign-up as the guide says"
  sed 's/^SEARCH=.*/SEARCH=true/' "$D/.env" > "$ROOT/env"
  grep -q '^SEARCH=true$' "$ROOT/env" || broken "no SEARCH line in .env"
  sed 's/^ALLOW_REGISTRATION=.*/ALLOW_REGISTRATION=false/' "$ROOT/env" > "$D/.env"
  run 0 "$CLI" stop
  run 0 "$CLI" start --no-open
  TOKEN=""
  code="$(api POST /api/auth/register -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d "{\"name\":\"X\",\"username\":\"xx\",\"email\":\"x@example.com\",\"password\":\"$PASS\",\"confirm_password\":\"$PASS\"}")"
  case "$code" in 200|201) broken "sign-up is still open" ;; *) passed "sign-up is closed (HTTP $code)" ;; esac
  cat "$ROOT/env" > "$D/.env"
  put_set A
  find_volatile
  login; add_word A
  search_finds A live

  say "Rerun of the installer, the user has turned scheduled chats off"
  sed 's/^SCHEDULES_SINGLE_PROCESS=.*/SCHEDULES_SINGLE_PROCESS=false/' "$D/.env" > "$ROOT/env"
  cat "$ROOT/env" > "$D/.env"
  snapshot "$ROOT/set-A"
  run 0 bash "$SCRIPT" --dir "$D" --bin-dir "$BIN" --non-interactive
  exactly A
  eq "$(grep '^SCHEDULES_SINGLE_PROCESS=' "$D/.env")" "SCHEDULES_SINGLE_PROCESS=false" "the user's own line, once"
  passed "rerun keeps secrets, settings and data"

  say "Backup of set A while every reading command runs again and again"
  "$CLI" backup "$a" > "$ROOT/backup.log" 2>&1 & backup=$!
  rounds=0
  while kill -0 "$backup" 2>/dev/null; do
    if grep -q '^PHASE=dump$' "$D/.librechat-journal" 2>/dev/null; then rounds=$((rounds + 1)); fi
    for cmd in version status "logs --tail 5" doctor help; do
      # shellcheck disable=SC2086
      "$CLI" $cmd > "$ROOT/reader.log" 2>&1 || true
    done
    "$CLI" update --check --pin-file "$NEW_PIN" > "$ROOT/reader.log" 2>&1 || true
  done
  wait "$backup" || { cat "$ROOT/backup.log"; broken "a reading command broke the backup"; }
  sed 's/^/  | /' "$ROOT/backup.log"
  [ "$rounds" -gt 0 ] || broken "no reading command ran during the backup"
  OUT="$(cat "$ROOT/backup.log")"; has "Archive is complete"
  passed "the backup is complete, the reading commands ran $rounds times during it"

  say "Set B is live"
  eq "$(stat -c %a "$a")" 600 "mode of the archive"
  cp "$a" "$ROOT/damaged.tar.gz"
  python3 -c 'import sys; f=open(sys.argv[1],"r+b"); f.seek(0,2); n=f.tell()//2; f.seek(n); b=f.read(2); f.seek(n); f.write(bytes(255-x for x in b))' "$ROOT/damaged.tar.gz"
  run 1 "$CLI" restore "$ROOT/damaged.tar.gz" --yes
  login; remove_word A
  put_set B
  add_word B
  snapshot "$ROOT/set-B"
  exactly B
  search_finds B live
  echo "[ok] now live: $(letters)"

  say "Restore A over live B, killed after MongoDB and before pgvector"
  killed '*psql -q*' before restore:import pgvector restore "$a" --yes
  safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"
  [ -f "$safety" ] || broken "the safety copy is not recorded"
  [ -n "$(val "$D/.librechat-journal" ORIG_RUNNING)" ] || broken "the services are not recorded"
  echo "[kill] stores: $(letters)"
  eq "$(letters)" "mongodb=A pgvector=B volume=B images=B uploads=B" "the stores are mixed"
  no_plain_start
  sha256sum "$safety" > "$ROOT/safety.sha"
  for cmd in update backup "start --no-open"; do
    # shellcheck disable=SC2086
    run 1 "$CLI" $cmd; has "$safety"
    eq "$(running_api)" "" "LibreChat is stopped"
  done
  printed 0
  agrees "$NEW_PIN"; exactly A
  search_finds A
  sha256sum -c "$ROOT/safety.sha"

  say "Negative check: one B record more must be noticed"
  mongo "db.e2e_records.insertOne({_id: 'only-B', v: 'B'})" >/dev/null
  if same "$ROOT/set-A"; then broken "the comparison does not notice a B record"; fi
  mongo "db.e2e_records.deleteOne({_id: 'only-B'})" >/dev/null
  passed "the comparison notices one record"

  say "Restore the first safety copy"
  run 0 "$CLI" restore "$safety" --yes
  agrees "$NEW_PIN"; exactly B
  search_finds B

  say "Containers of the user"
  states() { docker ps --no-trunc --format '{{.ID}} {{.Names}}' | sort; docker inspect -f '{{.State.StartedAt}}' LibreChat chat-mongodb vectordb; }
  (cd "$D" && docker compose run -d --no-deps --label ai.librechat.job=0 --entrypoint sleep api 3600)
  manual="$(docker ps --filter label=com.docker.compose.oneoff=True --format '{{.Names}}')"
  before="$(states)"
  for cmd in "backup --yes" "update --yes --pin-file $ROOT/older.env --allow-downgrade" "restore"; do
    sed 's/^RELEASE_VERSION=.*/RELEASE_VERSION=v0.8.9/' "$NEW_PIN" > "$ROOT/older.env"
    # shellcheck disable=SC2086
    if [ "$cmd" = restore ]; then run 1 "$CLI" restore "$a" --yes; else run 1 "$CLI" $cmd; fi
    has "docker stop $manual"
    eq "$(states)" "$before" "containers were not touched"
  done
  cp "$D/docker-compose.override.yml" "$ROOT/override"
  printf 'services:\n  bot:\n    image: alpine:3.22\n    command: sleep 3600\n' > "$D/docker-compose.override.yml"
  run 0 "$CLI" start --no-open
  bot="$(docker ps --filter label=com.docker.compose.service=bot --format '{{.Names}}')"
  [ -n "$bot" ] || broken "start did not start the service of the override file"
  run 0 "$CLI" stop; has "$manual"
  eq "$(docker ps --format '{{.Names}}')" "$manual" "only the container that the user started by hand still runs"
  docker rm -f "$manual" "$bot" >/dev/null
  cp "$ROOT/override" "$D/docker-compose.override.yml"
  run 0 "$CLI" start --no-open
  agrees "$NEW_PIN"; exactly B
  passed "a container of 'docker compose run' refuses the work and survives, stop ends the service of the override file"

  say "An external database"
  local ext=e2e-external-mongo word files
  word="$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
  echo "$word" >> "$SECRETS"
  docker run -d --name "$ext" --network "$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' LibreChat)" \
    -e MONGO_INITDB_ROOT_USERNAME=e2e -e MONGO_INITDB_ROOT_PASSWORD="$word" "$(val "$NEW_PIN" IMAGE_MONGODB)" >/dev/null
  external() { docker exec "$ext" mongosh --quiet "mongodb://e2e:$word@$ext:27017/LibreChat?authSource=admin" --eval "$1"; }
  for _ in $(seq 1 30); do external 'print(1)' >/dev/null 2>&1 && break; sleep 2; done
  printf 'services:\n  api:\n    environment:\n      - MONGO_URI=mongodb://e2e:%s@%s:27017/LibreChat?authSource=admin\n' "$word" "$ext" > "$ROOT/external.yml"
  cp "$ROOT/external.yml" "$D/docker-compose.override.yml"
  run 0 "$CLI" start --no-open
  [ "$(external 'print(db.roles.countDocuments({}))')" -gt 0 ] || broken "LibreChat does not use the external database"
  settings() { (cd "$D" && find . -maxdepth 1 -type f ! -name .librechat.lock -exec sha256sum {} + && find backups -type f -exec sha256sum {} +) | sort; }
  for how in "settings and container" "container only"; do
    before="$(states)" files="$(settings)"
    for cmd in backup "update --yes --pin-file $ROOT/older.env --allow-downgrade" restore; do
      # shellcheck disable=SC2086
      if [ "$cmd" = restore ]; then run 1 "$CLI" restore "$a" --yes; else run 1 "$CLI" $cmd; fi
      has "uses the bundled MongoDB"; hasnt "$ext"; hasnt "$word"
      eq "$(states)" "$before" "containers were not touched"
      eq "$(settings)" "$files" "files in the folder"
    done
    echo "[ok] refused, external database in: $how"
    cp "$ROOT/override" "$D/docker-compose.override.yml"
  done
  printed 0
  agrees "$NEW_PIN"; exactly B
  passed "an external database refuses backup, update and restore, nothing changes, and the bundled one works again"

  say "The external database comes from an env_file, and environment is taken away"
  printf 'services:\n  api:\n    environment: !override {}\n    env_file: [e2e.env, .env]\n' > "$D/docker-compose.override.yml"
  echo 'MONGO_URI=mongodb://mongodb:27017/LibreChat' > "$D/e2e.env"
  cp "$D/.env" "$ROOT/env"
  grep -v '^MONGO_URI=' "$ROOT/env" > "$D/.env"
  run 0 "$CLI" backup "$ROOT/env file.tar.gz"
  echo "MONGO_URI=mongodb://e2e:$word@$ext:27017/LibreChat?authSource=admin" > "$D/e2e.env"
  for how in "now and after an import" "only after an import"; do
    # The .env of the backup has no such line, so after an import e2e.env counts.
    [ "$how" = "now and after an import" ] || echo 'MONGO_URI=mongodb://mongodb:27017/LibreChat' >> "$D/.env"
    before="$(states)" files="$(settings)"
    snapshot "$ROOT/refused"
    for cmd in "restore --yes" "restore --yes --use-backup-override" "update --yes --pin-file $ROOT/older.env --allow-downgrade"; do
      # shellcheck disable=SC2086
      case "$cmd" in restore*) run 1 "$CLI" $cmd "$ROOT/env file.tar.gz" ;; *) run 1 "$CLI" $cmd ;; esac
      has "uses the bundled MongoDB"; hasnt "$ext"; hasnt "$word"
      eq "$(states)" "$before" "containers were not touched"
      eq "$(settings)" "$files" "files in the folder and backups"
      same "$ROOT/refused" || broken "a refused command changed data"
    done
    echo "[ok] refused, external database: $how"
  done
  rm "$D/e2e.env"
  cat "$ROOT/env" > "$D/.env"
  cp "$ROOT/override" "$D/docker-compose.override.yml"
  agrees "$NEW_PIN"; exactly B
  passed "update and restore refuse an external database from an env_file, nothing changes"

  say "Restore A, killed when only the end is missing, then LibreChat starts with the external database"
  killed 'rm *.librechat-journal' before restore:start '' restore "$a" --yes
  safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"
  external 'db.dropDatabase()' >/dev/null
  cp "$ROOT/external.yml" "$D/docker-compose.override.yml"
  run 0 "$CLI" restore "$a" --yes
  has "may use another database"; hasnt "is running with the data from"; hasnt "$ext"; hasnt "$word"
  [ "$(external 'print(db.roles.countDocuments({}))')" -gt 0 ] || broken "LibreChat does not use the external database"
  cp "$ROOT/override" "$D/docker-compose.override.yml"
  OUT="${OUT%%To bring that data back*}"
  printed 0
  docker rm -fv "$ext" >/dev/null
  agrees "$NEW_PIN"; exactly A
  passed "the warning instead of the success sentence, and the printed command leads back to the restored data"

  say "The bundled database after that: backup, update and restore"
  # The commit before v0.9.0 has the same Compose file, so this is an update without a download.
  sed 's/^RELEASE_COMMIT=.*/RELEASE_COMMIT=c70af7fa6fc56f5dfb2ddc29b172028d101c53bd/' "$NEW_PIN" > "$ROOT/same.env"
  run 0 "$CLI" backup; has "Archive is complete"
  run 0 "$CLI" update --yes --pin-file "$ROOT/same.env"; has "Updated LibreChat from"
  agrees "$ROOT/same.env"
  eq "$(letters)" "mongodb=A pgvector=A volume=A images=A uploads=A" "the stores after the update"
  run 0 "$CLI" restore "$safety" --yes; has "is running with the data from $safety"
  agrees "$NEW_PIN"; exactly B
  passed "the bundled database passes backup, update and restore"

  say "A copy of the folder, made after a backup to another folder was killed"
  outside="$ROOT/outside" copy="$ROOT/copy of it"
  mkdir "$outside"
  killed '*mongodump*' before backup:dump '' backup "$outside/x.tar.gz"
  work="$(cd "$outside" && find . | sort)"
  case "$work" in *.librechat-work.*) ;; *) broken "the killed backup left nothing" ;; esac
  before="$(states)"
  cp -a "$D" "$copy" || true # MongoDB runs and may remove one of its files meanwhile
  [ -f "$copy/.librechat-managed" ] || broken "the copy has no marker file"
  for cmd in stop "start --no-open" "backup --yes" repair; do
    # shellcheck disable=SC2086
    run 1 "$CLI" $cmd --dir "$copy"; has "is a copy of $D"
    eq "$(cd "$outside" && find . | sort)" "$work" "work of the original"
  done
  eq "$(states)" "$before" "containers were not touched"
  rm -rf "$copy"
  run 0 "$CLI" start --no-open
  eq "$(ls -A "$outside")" "" "the original removes its own old work"

  say "The folder is moved, and back again"
  moved="$ROOT/moved dir"
  mv "$D" "$moved"
  run 0 "$CLI" start --no-open --dir "$moved"; has "was moved"
  eq "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' LibreChat)" "$moved" "folder of the container"
  if docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' LibreChat | grep -F "$D/"; then broken "a container still uses the old folder"; fi
  run 0 "$CLI" status; has "Install dir: $moved"
  run 0 "$CLI" backup; has "$moved/backups/"
  [ ! -e "$D" ] || { find "$D" | head; broken "the old folder is back"; }
  mv "$moved" "$D"
  run 0 "$CLI" start --no-open --dir "$D"; has "was moved"
  run 0 "$CLI" start --no-open; hasnt "was moved"
  agrees "$NEW_PIN"; exactly B
  passed "a copy is refused, a moved folder works on"

  say "Restore A over live B, killed while files are replaced"
  killed '*mv * */uploads/' before restore:import files restore "$a" --yes
  safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"
  echo "[kill] stores: $(letters)"
  eq "$(letters)" "mongodb=A pgvector=A volume=A images=A uploads=none" "the stores are mixed"
  run 1 "$CLI" start --no-open
  eq "$(running_api)" "" "LibreChat is stopped"
  printed 0
  agrees "$NEW_PIN"; exactly A
  run 0 "$CLI" restore "$safety" --yes
  exactly B

  say "Restore A, killed just after the restored version was ready"
  killed 'rm *.librechat-journal' before restore:start '' restore "$a" --yes
  record after-restore
  run 1 "$CLI" update
  printed 0
  has_record after-restore
  agrees "$NEW_PIN"
  run 0 "$CLI" restore "$(newest pre-restore)" --yes
  exactly B

  say "Compose file edited or missing, live B, then restore A --yes"
  cp "$D/docker-compose.yml" "$ROOT/compose"
  for how in comment missing port; do
    case "$how" in
      comment) echo '# my note' >> "$D/docker-compose.yml" ;;
      port) sed -i 's/3080/4999/g' "$D/docker-compose.yml" ;;
      missing) rm "$D/docker-compose.yml" ;;
    esac
    before="$(docker ps --no-trunc --format '{{.ID}} {{.CreatedAt}}' | sort; docker inspect -f '{{.State.StartedAt}}' LibreChat chat-mongodb vectordb)"
    run 1 "$CLI" restore "$a" --yes
    has "Nothing was changed"
    eq "$(docker ps --no-trunc --format '{{.ID}} {{.CreatedAt}}' | sort; docker inspect -f '{{.State.StartedAt}}' LibreChat chat-mongodb vectordb)" "$before" "containers were not touched"
    printed 0
    eq "$(cat "$D/docker-compose.yml")" "$(cat "$ROOT/compose")" "the original Compose file"
    exactly B
    passed "$how: refused, B untouched, the printed repair works"
  done
  run 0 "$CLI" restore "$a" --yes
  exactly A
  run 0 "$CLI" restore "$(newest pre-restore)" --yes
  agrees "$NEW_PIN"; exactly B
  passed "after the repair the restore works, and its safety copy is exactly B"

  say "All data is gone, the settings are still there: restore A, killed between the databases"
  wipe_docker
  rm -rf "$D/data-node" "$D/images" "$D/uploads" "$D/backups"
  for f in .env docker-compose.override.yml librechat.yaml; do echo '# CONFIG_SENTINEL' >> "$D/$f"; done
  killed '*psql -q*' before restore:import pgvector restore "$a" --yes --use-backup-override
  copy="$(val "$D/.librechat-journal" CONFIG_COPY)"
  has "Copy of your settings from before: $copy"
  for f in .env docker-compose.override.yml librechat.yaml; do
    grep -q CONFIG_SENTINEL "$copy/$f" || broken "$f is not in the copy of the settings"
    if grep -q CONFIG_SENTINEL "$D/$f"; then broken "$f was not replaced"; fi
  done
  eq "$(stat -c %a "$copy") $(stat -c %a "$copy/.env")" "700 600" "modes of the copy"
  run 1 "$CLI" start --no-open
  has "--use-backup-override"
  printed 0
  agrees "$NEW_PIN"; exactly A
  search_finds A

  other_volumes > "$ROOT/others.now"
  diff "$others" "$ROOT/others.now" || broken "the other project's volumes changed"
  passed "the volumes librechat_pgdata2 and librechat_librechat-data of another project did not change"
  docker volume rm librechat_pgdata2 librechat_librechat-data >/dev/null
}

# ---------------------------------------------------------------- part 2

part_update() {
  local old="$ROOT/old.env" bad="$ROOT/bad.env" health digest pre safety
  cat > "$old" <<'EOF'
PIN_SCHEMA=1
RELEASE_VERSION=v0.8.9
RELEASE_COMMIT=d4e85d2205c78413ee27d631d7e3b7313556f21d
COMPOSE_SHA256=e1cf98ced6656bb9faed03721cead5c9da2cf9cd2199fa5f5db7f832f9ec5ba3
ENV_EXAMPLE_SHA256=8d375f82876d89eda51cfdf8d2a745df373e2ad0797cf7202c0d3c6f082560fa
IMAGE_API=ghcr.io/librechat-ai/librechat:v0.8.9@sha256:4a3967a47031c1fdba8302a6a341be7671101e40b617f7934ba25aac69fcea2b
EOF
  grep -E '^(MIN_|CONTAINER|IMAGE_)' "$NEW_PIN" | grep -v '^IMAGE_API' >> "$old"

  say "Install v0.8.9"
  install_it "$old"
  echo "start $(docker inspect -f '{{.Id}}' LibreChat)" > "$ROOT/events"
  docker events --filter type=container --filter event=start --filter event=die --filter label=com.docker.compose.service=api \
    --filter label=com.docker.compose.oneoff=False --format '{{.Action}} {{.Actor.ID}}' >> "$ROOT/events" &
  EVENTS_PID=$!
  first_data
  put_set A
  find_volatile
  agrees "$old"

  # Answers 503 while the new version runs and passes everything else on: the new version is "not ready".
  digest="$(val "$NEW_PIN" IMAGE_API)"
  python3 - "$PORT" "${digest##*@}" "$ROOT/proxy-port" <<'PY' &
import subprocess, sys, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
port, digest, out = sys.argv[1:]
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        image = subprocess.run(["docker", "inspect", "-f", "{{.Config.Image}}", "LibreChat"], capture_output=True, text=True).stdout
        code = 503
        if digest not in image:
            try:
                code = urllib.request.urlopen(f"http://127.0.0.1:{port}/readyz", timeout=3).status
            except Exception:
                pass
        self.send_response(code); self.end_headers()
    def log_message(self, *a): pass
srv = HTTPServer(("127.0.0.1", 0), H)
open(out, "w").write(str(srv.server_address[1]))
srv.serve_forever()
PY
  PROXY_PID=$!
  for _ in $(seq 1 50); do [ -s "$ROOT/proxy-port" ] && break; sleep 0.2; done
  health="http://127.0.0.1:$(cat "$ROOT/proxy-port")/readyz"
  # in_phase PHASE: waits until the background update is there
  in_phase() {
    for _ in $(seq 1 3000); do
      if grep -q "^PHASE=$1\$" "$D/.librechat-journal" 2>/dev/null; then return 0; fi
      kill -0 "$UPD" 2>/dev/null || { cat "$ROOT/upd.log"; broken "the update ended before phase $1"; }
      sleep 0.1
    done
  }
  new_version_up() {
    in_phase start
    for _ in $(seq 1 600); do
      case "$(docker inspect -f '{{.Config.Image}}' LibreChat 2>/dev/null)" in *"${digest##*@}"*) curl -fsS "http://127.0.0.1:$PORT/readyz" >/dev/null 2>&1 && return 0 ;; esac
      sleep 0.2
    done
    broken "the new version never answered"
  }

  say "The new version does not become ready: automatic rollback"
  LIBRECHAT_HEALTH_URL="$health" "$CLI" update --pin-file "$NEW_PIN" --timeout 60 > "$ROOT/upd.log" 2>&1 & UPD=$!
  in_phase pull
  record while-pulling
  eq "$(val "$D/.librechat-journal" PHASE)" pull "the record was written during the download"
  snapshot "$ROOT/set-A"
  new_version_up
  record by-new-version
  run 0 env LIBRECHAT_HEALTH_URL="$health" "$CLI" status; has "Running:     not confirmed, a container of v0.9.0 is up, but LibreChat does not answer"
  if wait "$UPD"; then broken "the update should fail"; fi
  sed 's/^/  | /' "$ROOT/upd.log"
  OUT="$(cat "$ROOT/upd.log")"
  has "LibreChat v0.8.9 is running"
  agrees "$old"; exactly A; has_record while-pulling
  safety="$(newest failed-update-)"
  [ -f "$safety" ] || broken "no safety copy of the new version's data"

  say "The same rollback, killed between the databases"
  LIBRECHAT_HEALTH_URL="$health" PATH="$SHIM:$PATH" KILL_ON='*psql -q*' KILL_WHEN=before "$CLI" update --pin-file "$NEW_PIN" --timeout 60 > "$ROOT/upd.log" 2>&1 & UPD=$!
  new_version_up
  record by-new-version-2
  if wait "$UPD"; then broken "the update should be killed"; fi
  sed 's/^/  | /' "$ROOT/upd.log"
  echo "[kill] SIGKILL before this step: $(cat "$ROOT/killed-at")"; echo "[kill] journal:"; sed 's/^/  | /' "$D/.librechat-journal"
  eq "$(val "$D/.librechat-journal" PHASE):$(val "$D/.librechat-journal" STEP)" "rollback_import:pgvector" "phase of the kill"
  safety="$(val "$D/.librechat-journal" SAFETY_BACKUP)"
  run 1 "$CLI" start --no-open; has "$safety"
  printed 1
  agrees "$old"; exactly A
  run 0 "$CLI" restore "$safety" --yes --allow-version-change
  has_record by-new-version-2; agrees "$NEW_PIN"
  pre="$(newest pre-update-)"
  run 0 "$CLI" restore "$pre" --yes --allow-version-change
  agrees "$old"; exactly A

  say "Rollback, but the backup from before the update is gone"
  LIBRECHAT_HEALTH_URL="$health" "$CLI" update --pin-file "$NEW_PIN" --timeout 60 > "$ROOT/upd.log" 2>&1 & UPD=$!
  new_version_up
  record by-new-version-3
  rm "$(val "$D/.librechat-journal" BACKUP_PATH)"
  if wait "$UPD"; then broken "the update should fail"; fi
  sed 's/^/  | /' "$ROOT/upd.log"
  text="$(cat "$ROOT/upd.log")"
  OUT="$text"; has "Cannot go back to LibreChat v0.8.9"; has "Another backup was checked"
  [ ! -e "$D/.librechat-journal" ] || broken "the journal is still there, so the same error would come again"
  eq "$(running_api)" "" "LibreChat is stopped"
  safety="$(newest failed-update-)"; has "$safety"
  run 0 "$CLI" start --no-open
  has_record by-new-version-3; agrees "$NEW_PIN"
  passed "the way out keeps everything that the new version wrote"
  OUT="$text"; printed 0
  agrees "$old"; exactly A
  passed "the offered other backup works"

  say "No disk space during the rollback, then the printed command"
  mkdir "$ROOT/kept"; mv "$D"/backups/* "$ROOT/kept/"
  sudo mount -t tmpfs -o "size=2500m,uid=$(id -u),gid=$(id -g),mode=700" tmpfs "$D/backups"
  LIBRECHAT_HEALTH_URL="$health" "$CLI" update --pin-file "$NEW_PIN" --timeout 60 > "$ROOT/upd.log" 2>&1 & UPD=$!
  new_version_up
  record before-full-disk
  fallocate -l "$(($(df -B1 --output=avail "$D/backups" | tail -n 1) - 5000000))" "$D/backups/filler"
  if wait "$UPD"; then broken "the update should fail"; fi
  sed 's/^/  | /' "$ROOT/upd.log"
  OUT="$(cat "$ROOT/upd.log")"
  has "Not enough free disk space"
  has_record before-full-disk
  rm "$D/backups/filler"
  printed 0
  has "Updated LibreChat from v0.8.9 to v0.9.0"
  has_record before-full-disk
  agrees "$NEW_PIN"
  sudo umount "$D/backups"
  mv "$ROOT"/kept/* "$D/backups/"
  run 0 "$CLI" restore "$pre" --yes --allow-version-change
  agrees "$old"; exactly A

  say "An image that does not exist"
  sed -e 's/^RELEASE_VERSION=.*/RELEASE_VERSION=v0.9.98/' -e "s|^IMAGE_API=.*|IMAGE_API=ghcr.io/librechat-ai/librechat:v0.9.98@sha256:$(printf '%064d' 0)|" "$NEW_PIN" > "$bad"
  run 1 "$CLI" update --pin-file "$bad"
  agrees "$old"; exactly A

  say "Killed in the file switch"
  killed 'mv *docker-compose.pin.yml.next *' before update:switch '' update --pin-file "$NEW_PIN"
  no_plain_start
  run 1 "$CLI" version; has "The installed version is not certain"; has "Unfinished update"; hasnt "was started"
  run 0 "$CLI" status; hasnt "Installed:   v"; has "Running:     nothing"
  run 1 "$CLI" start --no-open
  printed 1; has "LibreChat v0.8.9 is running again"
  agrees "$old"; exactly A

  say "Killed after the file switch, pin.previous.env missing"
  killed 'mv *pin.env.next *' after update:switch '' update --pin-file "$NEW_PIN"
  rm "$D/pin.previous.env"
  run 1 "$CLI" update; has "LibreChat v0.8.9 is running again"
  agrees "$old"; exactly A

  say "The same, and the backup is missing too"
  killed 'mv *pin.env.next *' after update:switch '' update --pin-file "$NEW_PIN"
  pre="$(val "$D/.librechat-journal" BACKUP_PATH)"
  mv "$D/pin.previous.env" "$ROOT/pin.kept"; mv "$pre" "$ROOT/pre.kept"
  run 1 "$CLI" update; has "Cannot go back"; hasnt "is running again"
  [ -e "$D/.librechat-journal" ] || broken "the journal is gone"
  eq "$(running_api)" "" "nothing was started"
  run 1 "$CLI" version; has "work is unfinished"
  run 0 "$CLI" status; has "Unfinished update"
  mv "$ROOT/pre.kept" "$pre"
  printed 1; has "LibreChat v0.8.9 is running again"
  agrees "$old"; exactly A

  say "Killed just after the new version was ready"
  killed 'rm *.librechat-journal' before update:start '' update --pin-file "$NEW_PIN"
  record after-update
  run 1 "$CLI" start --no-open
  printed 0; has "Updated LibreChat from v0.8.9 to v0.9.0"
  has_record after-update; has_record while-pulling
  agrees "$NEW_PIN"

  say "One LibreChat process at a time, in all updates, rollbacks and restores above"
  awk '{print "  " $1, substr($2, 1, 12)} $1 == "start" {for (id in up) if (id != $2) bad = 1; up[$2] = 1; n++} $1 == "die" {delete up[$2]} END {exit bad || n < 9}' "$ROOT/events" \
    || broken "two LibreChat containers ran at the same time, or the events are not complete"
  passed "each LibreChat container ended before the next one started"

  say "Diagnostics"
  run 0 "$CLI" doctor
  run 0 "$CLI" logs --tail 30 api
  docker pause LibreChat
  run 0 "$CLI" status; has "Installed:   v0.9.0"; has "Running:     not confirmed, a container of v0.9.0 is up, but LibreChat does not answer"
  docker unpause LibreChat
  run 0 "$CLI" stop
  [ -n "$(docker volume ls -q --filter "name=$(val "$D/.librechat-managed" PROJECT_NAME)_")" ] || broken "stop removed the volumes"

  say "Uninstall by hand"
  (cd "$D" && docker compose down -v) 2>&1 | sed 's/^/  | /'
  eq "$(docker ps -aq)$(docker volume ls -q --filter "name=$(val "$D/.librechat-managed" PROJECT_NAME)_")" "" "containers and volumes after the uninstall"
  rm -rf "$D" "$CLI"
  passed "docker compose down -v and deleting the folder and the command leave nothing"
}

# ---------------------------------------------------------------- run

docker info --format 'Docker {{.ServerVersion}} ({{.Architecture}})'
docker compose version
[ -z "$(docker ps -aq)" ] || broken "this machine already has containers"
"part_$PART"

sleep 1
python3 - "$TRANSCRIPT" "$SECRETS" <<'PY' || broken "a secret is in the transcript"
import sys
text = open(sys.argv[1], errors="replace").read()
secrets = [s for s in open(sys.argv[2]).read().split() if s]
assert len(secrets) >= 9 and not [s for s in secrets if s in text]
print(f"[ok] none of {len(secrets)} secrets is in the transcript")
PY
say "All real Docker checks of part $PART passed"
