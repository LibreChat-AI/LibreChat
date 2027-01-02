#!/usr/bin/env bash
# LibreChat one-command installer and CLI setup for macOS and Linux.
# Usage: curl -fsSL https://librechat.ai/install.sh | bash
# Entire body runs inside main() on the last line so a cut download runs nothing.

set -euo pipefail

tmp_cli=""

main() {
  tmp_cli="$(mktemp "${TMPDIR:-/tmp}/librechat-cli.XXXXXX")"
  trap 'rm -f "$tmp_cli"' EXIT
  chmod 700 "$tmp_cli"

  cat > "$tmp_cli" <<'LIBRECHAT_CLI_EOF'
#!/usr/bin/env bash
# LibreChat local stack installer and CLI (macOS and Linux, bash 3.2+).
set -euo pipefail
umask 077

# BEGIN PIN DEFAULTS
DEFAULT_PIN_ENV='# Reviewed LibreChat installer release pin.
# Updated only through a reviewed pull request. Do not auto-select GitHub tags.
PIN_SCHEMA=1
MIN_CLI_VERSION=1
RELEASE_VERSION=v0.9.0
RELEASE_COMMIT=1587bdc6226d5f812e98844c5f25fcec46e3d11a
COMPOSE_SHA256=a13d29c987aba618b396fe5d79e07ae02983c81f27a21cea8a812af1db6f3e77
ENV_EXAMPLE_SHA256=fd324dc82c3ce059cd14767a1fa9614dfd08cf38a78bef60d47094b04da80556
PREVIOUS_VERSION=v0.8.9
PREVIOUS_COMMIT=d4e85d2205c78413ee27d631d7e3b7313556f21d
MIN_COMPOSE_VERSION=2.24.4
SERVICES=api admin-panel mongodb meilisearch vectordb rag_api
CONTAINER_NAMES=LibreChat admin-panel chat-mongodb chat-meilisearch vectordb rag_api
IMAGE_API=ghcr.io/librechat-ai/librechat:v0.9.0@sha256:dbaab12c2c7708d8cf0e30c8ee93d151d795f53af85cc86477296edb993f88f6
IMAGE_ADMIN_PANEL=ghcr.io/librechat-ai/librechat-admin-panel:latest@sha256:3fff220b7482541e99d9e2d5eab38cc2f2b1ffc2e0b3dd85983ea1b85b671a41
IMAGE_MONGODB=docker.io/library/mongo:8.0.20@sha256:098862b1339f031900ca66cf8fef799e616d6324fa41b9a263f2ec899552c1ef
IMAGE_MEILISEARCH=docker.io/getmeili/meilisearch:v1.35.1@sha256:8b57fc3c7f46535ddef3828df1538465ac19d892eb57c9a10da6df0880bd5856
IMAGE_VECTORDB=docker.io/pgvector/pgvector:0.8.0-pg15-trixie@sha256:8809cfffff0082cf260c9ac752f1dd1afc77f6f0a55c4e6411321e78efc3d9a5
IMAGE_RAG_API=ghcr.io/librechat-ai/librechat-rag-api-dev-lite:latest@sha256:c28270c54cd995b766ff880babd442d58aaf6a414808c5246a612a782fe02a4b'
# END PIN DEFAULTS

CLI_VERSION=1
DEFAULT_INSTALL_DIR='__LIBRECHAT_DEFAULT_DIR__'
# tar on macOS would add a "._" file for every file with extended attributes. No backup may hold those.
export COPYFILE_DISABLE=1
DEFAULT_PIN_URL="https://raw.githubusercontent.com/LibreChat-AI/LibreChat/main/install/pin.env"
DEFAULT_RAW_BASE_URL="https://raw.githubusercontent.com/LibreChat-AI/LibreChat"
INSTALLER_URL="https://librechat.ai/install.sh"
BACKUP_WARNING="A backup can run programs on this computer. The checks find damage, not bad intent. Restore only backups you made."
NL=$'\n'

APP_SERVICES="api admin-panel rag_api"
DB_SERVICES="mongodb vectordb"
ALL_SERVICES="$APP_SERVICES $DB_SERVICES meilisearch"
PIN_KEYS="PIN_SCHEMA MIN_CLI_VERSION RELEASE_VERSION RELEASE_COMMIT COMPOSE_SHA256 ENV_EXAMPLE_SHA256 MIN_COMPOSE_VERSION CONTAINER_NAMES IMAGE_API IMAGE_ADMIN_PANEL IMAGE_MONGODB IMAGE_MEILISEARCH IMAGE_VECTORDB IMAGE_RAG_API"
# KEY:file pairs of a backup archive. Each file has its SHA-256 in manifest.env.
ARCHIVE_FILES="ENV:env PIN:pin.env COMPOSE:docker-compose.yml MONGODB:mongodb.archive.gz VECTORDB:vectordb.sql.gz DATA:librechat-data.tar.gz IMAGES:images.tar.gz UPLOADS:uploads.tar.gz"
ARCHIVE_OPTIONAL="OVERRIDE:docker-compose.override.yml OVERRIDE_YAML:docker-compose.override.yaml LIBRECHAT_YAML:librechat.yaml"
JOURNAL_KEYS="OP PHASE STEP FROM_VERSION TARGET_VERSION FROM_PIN TARGET_PIN BACKUP_PATH BACKUP_SHA256 SAFETY_BACKUP SAFETY_SHA256 EMPTY_TARGET ORIG_RUNNING STARTED_DB YES BACKUP_OVERRIDE TIMEOUT CONFIG_COPY"
# On the containers of our own "compose run" commands, so that no other container is ever removed.
JOB_LABEL="ai.librechat.job"

J_OP="" J_PHASE="" J_STEP="" J_FROM_VERSION="" J_TARGET_VERSION="" J_FROM_PIN="" J_TARGET_PIN=""
J_BACKUP_PATH="" J_BACKUP_SHA256="" J_SAFETY_BACKUP="" J_SAFETY_SHA256="" J_EMPTY_TARGET=""
J_ORIG_RUNNING="" J_STARTED_DB="" J_YES="" J_BACKUP_OVERRIDE="" J_CONFIG_COPY="" J_TIMEOUT=""
PIN_SCHEMA="" MIN_CLI_VERSION="" RELEASE_VERSION="" RELEASE_COMMIT="" COMPOSE_SHA256="" ENV_EXAMPLE_SHA256=""
MIN_COMPOSE_VERSION="" CONTAINER_NAMES="" IMAGE_API="" IMAGE_ADMIN_PANEL="" IMAGE_MONGODB=""
IMAGE_MEILISEARCH="" IMAGE_VECTORDB="" IMAGE_RAG_API=""

INSTALL_DIR=""
PROJECT=""
CLI_INSTALLED_PATH=""
UPDATE_LOCK_HELD=""
OLD_LOCK=""           # lock file of a killed command, until its work folders may be removed
TIMEOUT=180
SPOOL=""              # private folder for the temporary files of this command
WORK=""               # the same, or a second one next to an archive or the installed command
TEMP_WORK=""          # one outside the install folder, for the installer and the commands that only read
STAGE=""              # folder with an unpacked, complete archive
ARCHIVE_SHA=""        # its SHA-256
RUNNING="" EXTRA=""   # set by query_running
OLD_DIRS="" COPY_OF="" # set by find_origin
SAFE="" REPLY=""      # set by safe and ask_line
WITHOUT_SAFETY=0
YES=0
JOURNAL_LIVE=0        # 1 while this command carries out the recorded work
COMMAND="" ARGS=()    # what the user called
TOUCHED=0             # 1 after this command started a container, 2 when it replaces data
BYE="" PATH_LINE=""   # last lines after an install
CANCELLED=0           # 1 when the user said no, which is no failure
WHY=""                # log of a LibreChat that did not start, for the choice at the end

# ---------------------------------------------------------------- messages
#
# Names, labels, logs and files can come from outside and hold codes that a terminal takes as a command. So every
# message goes through safe(), and the output of other programs through plain_text() or scrub_secrets().

CODES=($'s;\033\\[[0-?]*[ -/]*[@-~];;g' $'s;\033[]P^_X][^\007\033]*(\007|\033\\\\)?;;g'
  $'s;\302[\200-\237];;g' $'s;(^|[^\200-\377])[\200-\237]+;\\1;g' $'s;[^\011\040-\176\200-\377];;g')
plain_text() { LC_ALL=C sed -E "$(printf '%s\n' "${CODES[@]}")"; }

# safe TEXT: sets SAFE to TEXT without such codes.
safe() {
  SAFE="$1"
  case "$1" in *[![:print:]]*) SAFE="$(printf '%s\n' "$1" | plain_text)" || SAFE="${1//[[:cntrl:]]/ }" ;; esac
}

# What was typed before a question was there is no answer to it. Only for a terminal on stdin.
forget_keys() {
  local was
  was="$(stty -g 2>/dev/null)" || return 0
  stty -icanon -echo min 0 time 0 2>/dev/null || true
  while [ -n "$(dd bs=1024 count=1 2>/dev/null | LC_ALL=C tr '\n' .)" ]; do :; done
  stty "$was" 2>/dev/null || true
}

# ---------------------------------------------------------------- drawing
#
# Everything that knows about the screen is in this block, and nothing here decides what happens. The rest of the
# script says what happened, with the same calls in every mode:
#
#   log_info, log_err       always shown
#   brief, caution          the long text in plain mode, the short one in the new look
#   detail, cause           a part of the work, and why something failed. The new look has these in the log file
#   step*, title, hint      only in the new look
#   offer                   the next command: text, or in the new look a choice at the end
#
# Plain mode is for everything that is no terminal, for CI, NO_COLOR and TERM=dumb, for a window without room for a
# menu, and for every command that does not call ui_start. In the new look stream 4 is the screen and 3 the keys. 1 and
# 2 go to a private file that has no name any more, so no other program can write into the drawing and a kill leaves
# nothing. Only ui_save reads it, from 6, and only what scrub_secrets() leaves of it goes to the log file and the screen.

UI=plain              # or "rich"
VERBOSE=0
UI_KEYS=0             # 1 when somebody can answer
UI_TTY=""             # the settings of the terminal from before
UI_STEP=""            # the open step
UI_HELPER=""          # process that draws the moving sign
UI_GUARD=""           # process that gives the terminal back after a kill -9
UI_SAID=0 UI_SHOWN="" # 1 after an error was shown, and all text that was shown
UI_CAUSE=""
UI_LOG="" UI_HELD="" UI_OUTPUT=""
UI_SECRETS=""         # secret values of every .env that was in use
UI_COLS=80 UI_ROWS=24 UI_CHANGED=0
MENU=() NOTE=() CHOICE=0
UI_MARK="own $RANDOM$RANDOM " # begins a line of the private file that is our own. Nobody else knows it
LOG_HEAD="Details of the librechat commands. Secrets are removed as far as they are known, so check before sharing."
LEAVE="Leave it"
OFFERS=0 OFFER_LABEL=() OFFER_INTRO=() OFFER_LINE=() OFFER_ASK=()
C_BOLD="" C_DIM="" C_GOOD="" C_WARN="" C_LINE="" C_END=""
S_OK="" S_WARN="" S_HERE="" S_TO="" S_FULL="" S_REST="" S_HINT="" S_DOT="" S_RING="" S_CUT="" S_MOVE=()

# A subshell can be there only to catch the text, so it always gets the plain one.
is_plain() { [ "$UI" = plain ] || [ "$BASH_SUBSHELL" -gt 0 ]; }

say_plain() { safe "$1"; printf '%s\n' "$SAFE"; }

log_info() { if is_plain; then say_plain "$*"; else ui_show "" "" "$*"; fi; }
detail() { if is_plain; then say_plain "$*"; else ui_note "$*"; fi; }
log_err() {
  if is_plain; then say_plain "Error: $*" >&2; return; fi
  UI_STEP="" UI_SAID=1
  ui_show "$S_WARN" "" "$*"
  ui_cause
}
die() { log_err "$*"; exit 1; }
# The text so far says already why the command ends without its result.
explained() { UI_SAID=1; }

brief() {
  local line
  if is_plain; then say_plain "$1"; return; fi
  ui_note "$1"
  shift
  for line in "$@"; do ui_show "" "" "$line"; done
}
caution() {
  if is_plain; then say_plain "$1"; return; fi
  ui_note "$1"
  ui_show "$S_WARN" "" "${2:-${1#Warning: }}"
}
# cause TEXT [output]: with "output" also the last line that the failed program printed.
cause() {
  if is_plain; then log_err "$1"; return; fi
  ui_note "Error: $1"
  UI_CAUSE="$1"
  if [ "${2:-}" = output ]; then ui_save; UI_CAUSE="$1 ${UI_OUTPUT##*"$NL"}"; fi
}
# For an error that the caller words itself: what the failed program said last.
cause_output() { if ! is_plain; then ui_save; UI_CAUSE="${UI_OUTPUT##*"$NL"}"; fi; }
ui_cause() {
  [ -z "$UI_CAUSE" ] || ui_show "  " "$C_DIM" "$UI_CAUSE"
  UI_CAUSE=""
}

step() {
  if is_plain; then return 0; fi
  ui_pause
  safe "$1"
  UI_STEP="$SAFE"
  ui_note "== $1"
  ui_go
}
step_ok() {
  if is_plain; then return 0; fi
  UI_STEP="" UI_CAUSE=""
  ui_save
  ui_show "$S_OK" "" "$1" "${2:-}"
}
step_bad() {
  if is_plain; then return 0; fi
  UI_STEP="" UI_SAID=1
  ui_save
  ui_show "$S_WARN" "" "$1"
  ui_cause
}
# part NAME [NEXT]: one area of the doctor is done, with the problems in "found", and NEXT begins. A single short problem
# stands on the same line.
part() {
  local line="${found%"$NL"}"
  if is_plain; then return 0; fi
  ui_size
  if [ -z "$line" ]; then step_ok "$1"
  elif [[ "$line" != *"$NL"* ]] && [ $((${#1} + ${#line} + 5)) -le "$UI_COLS" ]; then
    UI_STEP="" UI_SAID=1
    ui_show "$S_WARN" "" "$1" "$line"
  else
    step_bad "$1"
    while IFS= read -r line; do [ -z "$line" ] || ui_show "  " "$C_DIM" "$line"; done <<<"$found"
  fi
  found=""
  [ -z "${2:-}" ] || step "$2"
}
step_end() { if is_plain; then return 0; fi; ui_pause; UI_STEP=""; }

# title VERSION [OLD_VERSION]
title() {
  if is_plain; then return 0; fi
  step_end
  ui_note "LibreChat ${2:+$2 to }$1"
  safe "${2:+${2#v} $S_TO }${1#v}"
  ui_size
  ui_cut "$SAFE" $((UI_COLS - 11))
  ui_raw "$NL${C_BOLD}LibreChat$C_END $C_DIM$CUT$C_END$NL"
}
# home_title VERSION on|off|odd STATE [ADDRESS]
home_title() {
  local sign="$C_WARN$S_DOT"
  case "$2" in on) sign="$C_GOOD$S_DOT" ;; off) sign="$C_DIM$S_RING" ;; esac
  step_end
  safe "${1#v}${1:+  } "
  ui_size
  ui_cut "$3" $((UI_COLS - 13 - ${#SAFE}))
  ui_raw "$NL${C_BOLD}LibreChat$C_END $C_DIM$SAFE$C_END$sign$C_END $CUT"
  [ -z "${4:-}" ] || address "$4" ""
  ui_raw ""
}
# address URL [GAP]: on a line of its own, with an empty one before it.
address() { if is_plain; then return 0; fi; safe "$1"; ui_raw "${2-$NL}$C_LINE$SAFE$C_END"; }
hint() { if is_plain; then return 0; fi; ui_show "" "$C_DIM" "$1"; }
blank() { hint ""; }

# offer LABEL INTRO LINE [REPLACES]: in plain mode LINE is on a line of its own, or behind an INTRO that ends with a
# space. REPLACES says what LINE replaces, for the question that the new look asks first. It is "-" when LINE asks itself.
offer() {
  if is_plain; then
    case "$2" in '') ;; *' ') say_plain "$2$3" ;; *) say_plain "$2"; say_plain "  $3" ;; esac
    return
  fi
  OFFER_LABEL[OFFERS]="$1" OFFER_INTRO[OFFERS]="$2" OFFER_LINE[OFFERS]="$3" OFFER_ASK[OFFERS]="${4:-}"
  OFFERS=$((OFFERS + 1))
  [ -z "$2" ] || ui_note "$2 $3"
}
# agreed N: whether the command of this offer may run.
agreed() {
  case "${OFFER_ASK[$1]}" in ''|-) return 0 ;; esac
  log_info "${OFFER_ASK[$1]}"
  ui_ask "Go on?" "${OFFER_LABEL[$1]}" "$LEAVE"
}

# A path as people write it. Never for a command line.
short_path() {
  local home
  # The home folder can be a link, and the install folder is always known by its real name.
  for home in "${HOME:-/}" "$(abs_dir "${HOME:-/}")"; do
    case "$1" in "$home"/*) printf '~%s' "${1#"$home"}"; return ;; esac
  done
  printf '%s' "$1"
}

# ui_start NAME [piped|silent]: "piped" when stdin can be something else than the terminal (curl | bash), "silent"
# when nobody must be asked.
ui_start() {
  local file where=""
  { [ -t 1 ] && [ -t 2 ] && [ -z "${CI:-}${NO_COLOR:-}" ]; } || return 0
  case "${TERM:-dumb}" in dumb) return 0 ;; esac
  ui_size 4>&1
  if [ "$UI_COLS" -lt 24 ] || [ "$UI_ROWS" -lt 6 ]; then return 0; fi
  if { : < /dev/tty; } 2>/dev/null && command -v stty >/dev/null 2>&1; then
    # A command in the background must not draw over the work of its user.
    where="$(ps -o stat= -p "$$" 2>/dev/null)" || where=""
    case "$where" in ''|*+*) where=front ;; *) return 0 ;; esac
  fi
  file="$(mktemp "${TMPDIR:-/tmp}/librechat-text.XXXXXX" 2>/dev/null)" || return 0
  if [ "$where" = front ] && [ "$YES" != 1 ] && [ "${2:-}" != silent ] && { [ -t 0 ] || [ "${2:-}" = piped ]; }; then
    exec 3</dev/tty
    UI_TTY="$(stty -g <&3 2>/dev/null)" || UI_TTY=""
    [ -z "$UI_TTY" ] || UI_KEYS=1
  fi
  # Nothing may wait for an answer to a question that nobody sees, so stdin is empty.
  exec 4>&1 6<"$file" >>"$file" 2>&1 </dev/null
  rm -f "$file"
  UI=rich
  C_BOLD=$'\033[1m' C_DIM=$'\033[2m' C_GOOD=$'\033[32m' C_WARN=$'\033[33m' C_LINE=$'\033[4m' C_END=$'\033[0m'
  # The text console of Linux has UTF-8, but not these signs.
  case "$TERM:${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
    linux:*) ;;
    *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*)
      # The braces are needed: bash 3.2 on macOS takes the first byte of such a sign for a letter of the name.
      S_OK="${C_GOOD}✓$C_END " S_WARN="$C_WARN!$C_END " S_HERE="❯" S_TO="→" S_FULL="━" S_REST="━" S_DOT="●" S_RING="○" S_CUT="…"
      S_HINT="↑↓ move   ↵ select   q quit" S_MOVE=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
      ;;
  esac
  if [ -z "$S_OK" ]; then
    S_OK="$C_GOOD+$C_END " S_WARN="$C_WARN!$C_END " S_HERE=">" S_TO="->" S_FULL="#" S_REST="-" S_DOT="*" S_RING="o" S_CUT="~"
    S_HINT="up/down move   enter select   q quit" S_MOVE=('|' / - "\\")
  fi
  ui_tty work
  ui_note "---- $(date -u '+%Y-%m-%d %H:%M:%S') UTC, $1"
}

# The terminal: "work" without echo, "keys" key by key, "before" as it was.
ui_tty() {
  [ -n "$UI_TTY" ] || return 0
  if [ -z "$UI_GUARD" ] && [ "$1" != before ]; then
    # Gives the terminal back when this command is gone without a word (kill -9).
    (trap - EXIT INT TERM HUP WINCH; set +e; while kill -0 "$$"; do sleep 1 3<&- 4>&-; done; ui_gone) 2>/dev/null &
    UI_GUARD=$!
  fi
  stty "$UI_TTY" <&3 2>/dev/null || true
  case "$1" in
    work) stty -echo susp undef <&3 2>/dev/null || true ;;
    keys) stty -echo -icanon min 0 time 5 susp undef <&3 2>/dev/null || true ;;
  esac
}

# Gives the terminal back. Can be called at any time and more than once.
ui_reset() {
  [ "$UI" = rich ] || return 0
  step_end
  if [ -n "$UI_GUARD" ]; then { kill -9 "$UI_GUARD" && wait "$UI_GUARD"; } 2>/dev/null || true; UI_GUARD=""; fi
  ui_tty before
  printf '\033[0m\033[?2004l\033[?25h' >&4 2>/dev/null || true
}
# The command is gone without a word, so a helper gives the terminal back.
ui_gone() {
  printf '\r\033[K\033[?2004l\033[?25h' >&4
  [ -z "$UI_TTY" ] || stty "$UI_TTY" <&3
}

ui_size() {
  local size
  size="$(stty size <&4 2>/dev/null)" || size=""
  UI_ROWS="${size%% *}" UI_COLS="${size##* }"
  case "$size" in [1-9]*' '[1-9]*) ;; *) UI_ROWS=24 UI_COLS=80 ;; esac
  [ "$UI_COLS" -ge 5 ] || UI_COLS=5
}

# ui_cut TEXT WIDTH: sets CUT. Only a narrow window loses text. In others a long path or command stays whole, so that
# it can be copied, and the terminal breaks it.
ui_cut() {
  CUT="$1"
  if [ "${#1}" -gt "$2" ] && [ "$UI_COLS" -lt 40 ]; then
    CUT=""
    [ "$2" -lt 1 ] || CUT="${1:0:$(($2 - 1))}$S_CUT"
  fi
}

# A full disk must not end the work, so a failed write is ignored here.
ui_raw() { ui_pause; printf '%s\n' "$1" >&4 2>/dev/null || true; ui_go; }
ui_note() {
  printf '%s%s\n' "$UI_MARK" "$1" 2>/dev/null || true
  if [ "$VERBOSE" -eq 1 ]; then safe "$1"; ui_lines <<<"$SAFE"; fi
}
# Details on the screen, as they are.
ui_lines() {
  local line
  ui_pause
  ui_size
  while IFS= read -r line; do ui_cut "$line" $((UI_COLS - 1)); printf '%s\n' "$C_DIM$CUT$C_END"; done >&4 2>/dev/null || true
  ui_go
}

# ui_show SIGN STYLE TEXT [NOTE]: breaks the line between words. A command line (it begins with two spaces) stays whole.
ui_show() {
  local sign="$1" style="$2" text note line="" word width
  printf '%s%s\n' "$UI_MARK" "$3${4:+ ($4)}" 2>/dev/null || true
  safe "${4:-}"
  note="$SAFE"
  safe "$3"
  text="$SAFE"
  # The install folder as people write it. Behind a quote, and in a command line, a path stays as it is.
  case "$text" in '  '*) ;; *) if [ -n "$INSTALL_DIR" ]; then
    word="$(short_path "$INSTALL_DIR")"
    case "$text" in "$INSTALL_DIR"*) text="$word${text#"$INSTALL_DIR"}" ;; esac
    text="${text//" $INSTALL_DIR"/ $word}"
  fi ;; esac
  UI_SHOWN="$UI_SHOWN$text$NL"
  ui_pause
  ui_size
  width=$((UI_COLS - 1))
  [ -z "$sign" ] || width=$((width - 2))
  case "$text" in
    *'  '*) ;;
    *) if [ "${#text}" -gt "$width" ]; then
      set -f
      for word in $text; do
        if [ -n "$line" ] && [ $((${#line} + 1 + ${#word})) -gt "$width" ]; then
          ui_cut "$line" "$width"
          printf '%s\n' "$sign$style$CUT$C_END" >&4 2>/dev/null || true
          [ -z "$sign" ] || sign="  "
          line="$word"
        else line="$line${line:+ }$word"; fi
      done
      set +f
      text="$line"
    fi ;;
  esac
  if [ -n "$note" ] && [ $((${#text} + 2 + ${#note})) -le "$width" ]; then text="$text$C_END  $C_DIM$note" note=""; else ui_cut "$text" "$width"; text="$CUT"; fi
  printf '%s\n' "$sign$style$text$C_END" >&4 2>/dev/null || true
  [ -z "$note" ] || ui_show "  " "$C_DIM" "$note"
  ui_go
}

# The helper process must have ended before anything else is written.
ui_pause() {
  [ -n "$UI_HELPER" ] || return 0
  { kill -9 "$UI_HELPER" && wait "$UI_HELPER"; } 2>/dev/null || true
  printf '\r\033[K\033[?25h' >&4 2>/dev/null || true
  UI_HELPER=""
}
ui_go() {
  if [ -n "$UI_HELPER" ] || [ -z "$UI_STEP" ] || [ "$VERBOSE" -eq 1 ]; then return 0; fi
  ui_move &
  UI_HELPER=$!
}

ui_move() {
  local n=0 i text width bar pad label="" new show full rest
  set +e
  trap - EXIT INT TERM HUP
  trap ui_size WINCH
  ui_size
  while kill -0 "$$"; do
    text="$UI_STEP" new="" bar="" show=""
    # pull_numbers writes here how much is downloaded.
    [ ! -f "$SPOOL/numbers" ] || IFS= read -r new < "$SPOOL/numbers"
    label="${new:-$label}" width=$((UI_COLS - 3))
    case "$label" in
      '') ;;
      [0-9]*)
        pad=" "
        [ "$UI_COLS" -lt 62 ] || printf -v pad '%*s' $((30 - ${#text})) ''
        i=$((width - ${#text} - ${#pad} - 5))
        [ "$i" -le 22 ] || i=22
        case "$label" in *%) if [ "$i" -ge 4 ]; then
          printf -v full '%*s' $((${label%\%} * i / 100)) ''
          printf -v rest '%*s' $((i - ${#full})) ''
          bar="${full// /$S_FULL}$C_DIM${rest// /$S_REST}$C_END "
        fi ;; esac
        [ $((${#text} + ${#pad} + ${#label})) -gt "$width" ] || show="$pad$bar$C_DIM$label$C_END"
        ;;
      *) text="$label" ;;
    esac
    printf '\r\033[?25l%s' "$C_DIM${S_MOVE[n % ${#S_MOVE[@]}]}$C_END ${text:0:$width}$show"$'\033[K' >&4
    n=$((n + 1))
    sleep 0.1 || exit 0
  done 2>/dev/null
  ui_gone 2>/dev/null
}

# Puts the private text into the log file, and with --verbose on the screen. Keeps the last lines of other programs in
# UI_OUTPUT.
ui_save() {
  local text other
  text="$(LC_ALL=C tr -d '\000' <&6)" || true
  [ -n "$text" ] || return 0
  # .env can be replaced while a command runs, so the values from before stay known.
  if ! { UI_SECRETS="$(secret_values "$INSTALL_DIR/.env" ${STAGE:+"$STAGE/env"})" && text="$(scrub_secrets <<<"$text")"; }; then text="(left out, because it could not be searched for secrets)"; fi
  other="$(printf '%s\n' "$text" | awk -v mark="$UI_MARK" 'NF && index($0, mark) != 1')" || true
  if [ "$VERBOSE" -eq 1 ] && [ -n "$other" ]; then ui_lines <<<"$other"; fi
  UI_OUTPUT="$(tail -n 20 <<<"$other")"
  UI_HELD="$UI_HELD$(LC_ALL=C awk -v mark="$UI_MARK" '{ print (index($0, mark) == 1 ? substr($0, length(mark) + 1) : $0) }' <<<"$text")$NL"
  ui_write
}

# The file is replaced as a whole. It keeps the newest part, at most 1 MB.
ui_write() {
  if [ -z "$UI_LOG" ] || [ -z "$UI_HELD" ]; then return 0; fi
  if { { printf '%s\n' "$LOG_HEAD"; { [ ! -f "$UI_LOG" ] || tail -n +2 "$UI_LOG"; printf '%s' "$UI_HELD"; } | tail -c 999000; } > "$SPOOL/log.new" \
    && chmod 600 "$SPOOL/log.new" && mv -f "$SPOOL/log.new" "$UI_LOG"; } 2>/dev/null; then UI_HELD=""; else UI_LOG=""; fi
}

# From here on the install folder is known to be ours and can hold the log file.
open_log() {
  if is_plain; then return 0; fi
  UI_LOG="$INSTALL_DIR/librechat-command.log"
  if [ -L "$UI_LOG" ] || { [ -e "$UI_LOG" ] && { [ ! -f "$UI_LOG" ] || [ ! -O "$UI_LOG" ]; }; }; then UI_LOG=""; fi
}

# Key by key from here on, without those from before. Comes before the question, so an answer to it always counts.
ui_keys() { if [ "$UI_KEYS" -eq 1 ]; then ui_tty keys; forget_keys <&3; fi; }

# ui_menu [FIRST] [TICK] [asked]: asks for one line of MENU, with the small text of NOTE behind it. Sets CHOICE. False for q,
# and when nobody can answer. The function TICK runs while nothing is pressed; when it is true the menu is drawn again. With
# "asked" the question is there already, and ui_keys was called before it.
ui_menu() {
  local at="${1:-0}" tick="${2:-}" top=0 shown=0 first=1 chunk typed="" move pasted="" last="$SECONDS" quick=0 rc=0
  local key=$'^\033[[O][0-9;]*([A-Za-z~])(.*)$' part=$'^\033([[O][0-9;]*)?$'
  [ "$UI_KEYS" -eq 1 ] || return 1
  ui_pause
  # A terminal that knows this mode puts a mark before and after pasted text.
  printf '\033[?2004h' >&4 || true
  trap 'UI_CHANGED=1' WINCH
  [ "${3:-}" = asked ] || ui_keys
  ui_menu_draw
  while :; do
    [ "$UI_CHANGED" -eq 0 ] || ui_menu_draw
    # Everything that is there, or nothing after half a second. The point behind it is only there to keep a line end.
    chunk="$(dd bs=1024 count=1 <&3 2>/dev/null; printf .)"
    chunk="${chunk%.}"
    if [ -z "$chunk" ]; then
      # A terminal that is gone answers at once, again and again.
      if [ "$SECONDS" = "$last" ]; then quick=$((quick + 1)); else quick=0 last="$SECONDS"; fi
      if [ "$quick" -gt 20 ]; then rc=1; break; fi
      if [ "$pasted" = 1 ]; then pasted="" typed=""; fi
      if [ -n "$tick" ] && "$tick"; then UI_CHANGED=1; fi
      continue
    fi
    # Only one key that comes alone counts. More at once is pasted text: it is ignored until the terminal is quiet, or
    # until its mark.
    typed="$typed$chunk" move=0
    case "$typed" in *$'\033[200~'*) pasted=marked ;; esac
    case "$typed" in *$'\033[201~'*) pasted=1 ;; esac
    if [ -n "$pasted" ]; then
      # The end can be the first half of a mark.
      [ "${#typed}" -le 5 ] || typed="${typed:$((${#typed} - 5))}"
      continue
    fi
    case "$typed" in $'\033'[![O]*) typed="${typed#?}" ;; esac
    while [[ "$typed" =~ $key ]]; do
      typed="${BASH_REMATCH[2]}"
      case "${BASH_REMATCH[1]}" in A) move=$((move - 1)) ;; B) move=$((move + 1)) ;; esac
    done
    if [ "$move" -ne 0 ]; then at=$((((at + move) % ${#MENU[@]} + ${#MENU[@]}) % ${#MENU[@]})) UI_CHANGED=1; fi
    # The bytes of an arrow key can come one by one, so there is no time limit between them.
    if ! [[ "$typed" =~ $part ]]; then
      case "$typed" in
        '') ;;
        $'\n'|$'\r') break ;;
        q|Q|$'\004') rc=1; break ;;
        ?) ;;
        *) pasted=1 ;;
      esac
      typed=""
    fi
  done
  trap - WINCH
  printf '\r\033[%dA\033[J\033[?2004l\033[?25h' "$((shown + 1))" >&4 || true
  ui_tty work
  # shellcheck disable=SC2034
  CHOICE="$at"
  return "$rc"
}

ui_menu_draw() {
  local i width out="" line note pad room column=22 was="$shown"
  UI_CHANGED=0
  ui_size
  width=$((UI_COLS - 3)) shown=$((UI_ROWS - 3))
  [ "$shown" -ge 1 ] || shown=1
  [ "$shown" -le "${#MENU[@]}" ] || shown="${#MENU[@]}"
  [ "$at" -ge "$top" ] || top="$at"
  [ "$at" -lt $((top + shown)) ] || top=$((at - shown + 1))
  [ $((top + shown)) -le "${#MENU[@]}" ] || top=$((${#MENU[@]} - shown))
  # The notes stand in one column, as far left as the names allow in a narrow window.
  if [ "$UI_COLS" -lt 62 ]; then
    column=1
    for line in "${MENU[@]}"; do [ "${#line}" -le "$column" ] || column="${#line}"; done
  fi
  for ((i = top; i < top + shown; i++)); do
    safe "${MENU[i]}"
    line="${SAFE:0:$width}" pad=""
    safe "${NOTE[i]:-}"
    note="$SAFE"
    if [ -n "$note" ]; then
      [ "${#line}" -ge "$column" ] || printf -v pad '%*s' $((column - ${#line})) ''
      room=$((width - ${#line} - ${#pad} - 2))
      if [ "$room" -lt 4 ]; then note=""; elif [ "${#note}" -gt "$room" ]; then note="${note:0:$((room - 1))}$S_CUT"; fi
    fi
    if [ "$i" -eq "$at" ]; then line="$C_BOLD$S_HERE $line$C_END"; else line="  $line"; fi
    out="$out$line${note:+$pad  $C_DIM$note$C_END}"$'\033[K\n'
  done
  line="$S_HINT"
  out="$out"$'\033[K\n'"$C_DIM${line:0:$((UI_COLS - 1))}$C_END"$'\033[J'
  if [ "$first" -eq 1 ]; then out=$'\033[?25l'"$out"; else printf '\r\033[%dA' "$((was + 1))" >&4 || true; fi
  printf '%s' "$out" >&4 || true
  first=0
}

# ui_ask QUESTION YES NO: true only when YES is chosen. NO is marked at the start.
ui_ask() {
  ui_keys
  ui_raw ""
  ui_show "" "$C_BOLD" "$1"
  ui_raw ""
  MENU=("$2" "$3") NOTE=()
  ui_menu 1 "" asked && [ "$CHOICE" -eq 0 ]
}

# Whether a question can be answered, and the answer to one that needs typing (sets REPLY).
can_ask() { if is_plain; then [ -t 0 ]; else [ "$UI_KEYS" -eq 1 ]; fi; }
ask_line() {
  REPLY=""
  if is_plain; then
    safe "$1"
    forget_keys
    printf '%s' "$SAFE"
    IFS= read -r REPLY || true
    return
  fi
  forget_keys <&3
  ui_tty before
  ui_show "" "" "$1"
  printf '> ' >&4
  IFS= read -r REPLY <&3 || true
  ui_tty work
}

# relay TEXT: the messages of a check that ran in a subshell.
relay() {
  local line
  if is_plain; then say_plain "$1" >&2; return; fi
  while IFS= read -r line; do
    case "$line" in 'Error: '*) log_err "${line#Error: }" ;; *) log_info "$line" ;; esac
  done <<<"$1"
}

# ui_run COMMAND...: a command with the whole terminal for itself.
ui_run() {
  local rc=0
  ui_reset
  "$@" <&3 >&4 2>&4 3<&- 4>&- 6<&- || rc=$?
  [ "$UI" = plain ] || ui_tty work
  return "$rc"
}

# ---------------------------------------------------------------- text and paths

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

refuse_line_break() {
  case "$1" in
    *$'\n'*|*$'\r'*) die "A path with a line break cannot be used. Nothing was changed." ;;
  esac
}

list_contains() {
  case " $1 " in *" $2 "*) return 0 ;; *) return 1 ;; esac
}

keep_known() {
  local known="$1" out="" svc
  for svc in $2; do
    if list_contains "$known" "$svc" && ! list_contains "$out" "$svc"; then out="${out:+$out }$svc"; fi
  done
  printf '%s' "$out"
}

# Absolute physical path of a folder that may not exist yet.
abs_dir() {
  local cur="$1" suffix=""
  while [ ! -d "$cur" ] && [ "$cur" != "/" ] && [ "$cur" != "." ]; do
    suffix="/$(basename "$cur")${suffix}"
    cur="$(dirname "$cur")"
  done
  cur="$(cd "$cur" && pwd -P)"
  [ "$cur" != "/" ] || cur=""
  cur="${cur}${suffix}"
  printf '%s' "${cur:-/}"
}

abs_file() {
  local dir
  dir="$(abs_dir "$(dirname "$1")")"
  printf '%s/%s' "${dir%/}" "$(basename "$1")"
}

self_path() {
  if [ -n "$CLI_INSTALLED_PATH" ]; then
    printf '%s' "$CLI_INSTALLED_PATH"
  elif [ -f "$0" ]; then
    abs_file "$0"
  fi
}

prog_name() {
  local self on_path
  self="$(self_path)"
  on_path="$(command -v librechat 2>/dev/null || true)"
  if [ -z "$self" ] || { [ -n "$on_path" ] && [ "$(abs_file "$on_path")" = "$self" ]; }; then
    printf 'librechat'
  else
    sh_quote "$self"
  fi
}

# A command line the user can copy: full path when needed, --dir for another install.
cmd_line() {
  local out arg
  out="$(prog_name) $1"
  shift
  if [ -n "$INSTALL_DIR" ] && [ "$INSTALL_DIR" != "$DEFAULT_INSTALL_DIR" ]; then
    out="$out --dir $(sh_quote "$INSTALL_DIR")"
  fi
  for arg in "$@"; do
    case "$arg" in
      *[!A-Za-z0-9._/-]*|'') out="$out $(sh_quote "$arg")" ;;
      *) out="$out $arg" ;;
    esac
  done
  printf '%s' "$out"
}

# restore_line ARCHIVE VERSION_CHANGE BACKUP_OVERRIDE [more flags]
restore_line() {
  local archive="$1" change="$2" override="$3"
  shift 3
  if [ "$override" = "1" ]; then set -- --use-backup-override "$@"; fi
  if [ "$change" = "1" ]; then set -- --allow-version-change "$@"; fi
  cmd_line restore "$archive" --yes "$@"
}

installer_line() {
  local self out
  out="curl -fsSL $INSTALLER_URL | bash -s --"
  [ -z "$INSTALL_DIR" ] || out="$out --dir $(sh_quote "$INSTALL_DIR")"
  self="$(self_path)"
  case "$self" in */librechat) out="$out --bin-dir $(sh_quote "$(dirname "$self")")" ;; esac
  printf '%s' "$out"
}

need_newer_command() {
  log_err "This needs a newer librechat command. Nothing was changed."
  log_info "Run the installer again. It renews the command and keeps your data:"
  log_info "  $(installer_line)"
  exit 1
}

# ---------------------------------------------------------------- system helpers

detect_os() { printf '%s' "${LIBRECHAT_OS_OVERRIDE:-$(uname -s)}"; }
detect_arch() { printf '%s' "${LIBRECHAT_ARCH_OVERRIDE:-$(uname -m)}"; }

sha256_stream() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 | awk '{print $NF}'
  else
    die "No SHA-256 tool found (need sha256sum, shasum, or openssl)."
  fi
}

sha256_file() { sha256_stream < "$1"; }
file_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null || true; }
file_owner() { stat -c '%u' "$1" 2>/dev/null || stat -f '%u' "$1" 2>/dev/null || true; }
file_mtime() { stat -c '%Y' "$1" 2>/dev/null || stat -f '%m' "$1" 2>/dev/null || printf '0'; }
file_group() { stat -c '%g' "$1" 2>/dev/null || stat -f '%g' "$1" 2>/dev/null || true; }
group_writable() { case "$(file_mode "$1")" in *[2367]?) return 0 ;; *) return 1 ;; esac; }
world_writable() { case "$(file_mode "$1")" in *[2367]) return 0 ;; *) return 1 ;; esac; }
timestamp() { date -u +%Y%m%d-%H%M%S; }

# Names the accounts in a group, also those that have it as their main group, without this user and
# root. Fails when this computer cannot tell.
group_others() {
  local gid="$1" name found
  if command -v getent >/dev/null 2>&1; then
    found="$(getent group "$gid")" || return 1
    found="${found##*:},$(getent passwd | awk -F: -v g="$gid" '$4 == g {printf "%s,", $1}')"
  elif command -v dscl >/dev/null 2>&1; then
    name="$(dscl . -search /Groups PrimaryGroupID "$gid" 2>/dev/null | awk 'NR == 1 {print $1}')"
    [ -n "$name" ] || return 1
    found="$(dscl . -read "/Groups/$name" 2>/dev/null)" || return 1
    case "$found" in *NestedGroups:*) return 1 ;; esac
    found="$(printf '%s\n' "$found" | sed -n 's/^GroupMembership://p') $(dscl . -list /Users PrimaryGroupID | awk -v g="$gid" '$2 == g {printf "%s ", $1}')"
  else
    return 1
  fi
  printf '%s' "$found" | tr ', ' '\n\n' | awk -v me="$(id -un)" 'NF && $0 != me && $0 != "root" && !seen[$0]++ {printf "%s%s", sep, $0; sep = " "}'
}

# GNU sync takes a path; other systems flush everything.
flush_path() { sync "$1" 2>/dev/null || sync; }

free_disk_mb() {
  local probe="$1"
  while [ ! -d "$probe" ] && [ "$probe" != "/" ]; do probe="$(dirname "$probe")"; done
  df -Pk "$probe" | awk 'NR==2 {printf "%d", int($4 / 1024)}'
}

dir_size_mb() {
  if [ -e "$1" ]; then
    du -sk "$1" 2>/dev/null | awk '{printf "%d", int(($1 + 1023) / 1024)}'
  else
    printf '0'
  fi
}

# Returns 0 equal, 1 newer, 2 older, 3 not comparable.
semver_cmp() {
  local a="${1#v}" b="${2#v}" x y _
  a="${a%%[-+]*}..." b="${b%%[-+]*}..."
  for _ in 1 2 3; do
    x="${a%%.*}" y="${b%%.*}"
    a="${a#*.}" b="${b#*.}"
    x="${x:-0}" y="${y:-0}"
    case "$x$y" in *[!0-9]*) return 3 ;; esac
    if [ "$((10#$x))" -gt "$((10#$y))" ]; then return 1; fi
    if [ "$((10#$x))" -lt "$((10#$y))" ]; then return 2; fi
  done
  return 0
}

older_than() {
  local rc=0
  semver_cmp "$1" "$2" || rc=$?
  [ "$rc" -ge 2 ]
}

valid_port() {
  case "$1" in ''|*[!0-9]*|??????*) return 1 ;; esac
  [ "$((10#$1))" -ge 1 ] && [ "$((10#$1))" -le 65535 ]
}

read_env_value() {
  local file="$1" want="$2" line val found=""
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in
      export[[:space:]]*) line="${line#export}"; line="${line#"${line%%[![:space:]]*}"}" ;;
    esac
    case "$line" in "$want"[[:space:]=]*) ;; *) continue ;; esac
    val="${line#"$want"}"
    val="${val#"${val%%[![:space:]]*}"}"
    case "$val" in =*) val="${val#=}" ;; *) continue ;; esac
    val="${val#"${val%%[![:space:]]*}"}"
    case "$val" in
      \"*) val="${val#\"}"; val="${val%%\"*}" ;;
      \'*) val="${val#\'}"; val="${val%%\'*}" ;;
      *)
        case "$val" in *[[:space:]]\#*) val="${val%%[[:space:]]\#*}" ;; esac
        val="${val%"${val##*[![:space:]]}"}"
        ;;
    esac
    found="$val"
  done < "$file"
  printf '%s' "$found"
}

# set_env_values SRC DEST: copies an env file and sets the KEY=VALUE lines given on standard
# input, in place where the key exists. Values never appear in process arguments.
set_env_values() {
  local src="$1" dest="$2" tmp="$SPOOL/env.new" new line key pair seen=" "
  new="$NL$(cat)$NL"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    key="${line%%=*}"
    case "$key" in '# UID'|'# GID'|'# ADMIN_PANEL_PORT') key="${key#??}" ;; esac
    pair="${new#*"$NL$key="}"
    if [ -z "$key" ] || [ "$pair" = "$new" ]; then
      printf '%s\n' "$line"
    elif ! list_contains "$seen" "$key"; then
      printf '%s=%s\n' "$key" "${pair%%"$NL"*}"
      seen="$seen$key "
    fi
  done < "$src" > "$tmp"
  while IFS= read -r line; do
    if [ -n "$line" ] && ! list_contains "$seen" "${line%%=*}"; then printf '%s\n' "$line" >> "$tmp"; fi
  done <<PAIRS
$new
PAIRS
  mv -f "$tmp" "$dest"
}

put_file() {
  cp "$1" "$SPOOL/file.new"
  chmod 600 "$SPOOL/file.new"
  mv -f "$SPOOL/file.new" "$2"
}

# ---------------------------------------------------------------- pin file

# load_pin FILE: checks every value and sets the PIN_KEYS variables. Unknown keys are ignored,
# so a later pin can add keys; MIN_CLI_VERSION tells older commands when that is not enough.
load_pin() {
  local file="$1" key val line
  for key in $PIN_KEYS; do printf -v "$key" '%s' ''; done
  [ -f "$file" ] || die "Pin file not found: $file"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|\#*) continue ;; *=*) ;; *) die "Invalid line in pin file: $file" ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    list_contains "$PIN_KEYS" "$key" || continue
    case "$val" in *[!A-Za-z0-9\ ._:/@-]*) die "Disallowed character in pin value for $key" ;; esac
    printf -v "$key" '%s' "$val"
  done < "$file"

  [ -n "$PIN_SCHEMA" ] || die "This is not a pin file, PIN_SCHEMA is missing: $file"
  case "${MIN_CLI_VERSION:=1}" in *[!0-9]*|?????*) die "Invalid MIN_CLI_VERSION in $file" ;; esac
  if [ "$PIN_SCHEMA" != "1" ] || [ "$MIN_CLI_VERSION" -gt "$CLI_VERSION" ]; then need_newer_command; fi
  local version_re='^v[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$' commit_re='^[0-9a-f]{40}$' sha_re='^[0-9a-f]{64}$'
  [[ "$RELEASE_VERSION" =~ $version_re ]] || die "Invalid RELEASE_VERSION in $file"
  [[ "$RELEASE_COMMIT" =~ $commit_re ]] || die "Invalid RELEASE_COMMIT in $file"
  [[ "$COMPOSE_SHA256" =~ $sha_re ]] || die "Invalid COMPOSE_SHA256 in $file"
  [[ "$ENV_EXAMPLE_SHA256" =~ $sha_re ]] || die "Invalid ENV_EXAMPLE_SHA256 in $file"
  : "${MIN_COMPOSE_VERSION:=2.24.4}"
  : "${CONTAINER_NAMES:=LibreChat admin-panel chat-mongodb chat-meilisearch vectordb rag_api}"
  # A pin chooses the version of an image, never another image.
  check_image_ref "$IMAGE_API" ghcr.io/librechat-ai/librechat
  check_image_ref "$IMAGE_ADMIN_PANEL" ghcr.io/librechat-ai/librechat-admin-panel
  check_image_ref "$IMAGE_RAG_API" ghcr.io/librechat-ai/librechat-rag-api-dev-lite
  check_image_ref "$IMAGE_MONGODB" docker.io/library/mongo
  check_image_ref "$IMAGE_MEILISEARCH" docker.io/getmeili/meilisearch
  check_image_ref "$IMAGE_VECTORDB" docker.io/pgvector/pgvector
}

check_image_ref() {
  local rest="${1#"$2":}" re='^[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$'
  if [ "$rest" = "$1" ] || ! [[ "$rest" =~ $re ]]; then
    die "The pin must name $2 with a tag and a digest, but it says: ${1:-nothing}"
  fi
}

pin_image() {
  case "$1" in
    api) printf '%s' "$IMAGE_API" ;;
    admin-panel) printf '%s' "$IMAGE_ADMIN_PANEL" ;;
    rag_api) printf '%s' "$IMAGE_RAG_API" ;;
    mongodb) printf '%s' "$IMAGE_MONGODB" ;;
    vectordb) printf '%s' "$IMAGE_VECTORDB" ;;
    meilisearch) printf '%s' "$IMAGE_MEILISEARCH" ;;
  esac
}

# Identity of a pin: version, commit, Compose hash and the six image digests. Empty when unusable.
pin_id() {
  [ -f "$1" ] || return 0
  (
    load_pin "$1" >/dev/null 2>&1
    printf '%s\n' "$RELEASE_VERSION" "$RELEASE_COMMIT" "$COMPOSE_SHA256" "$IMAGE_API" "$IMAGE_ADMIN_PANEL" \
      "$IMAGE_RAG_API" "$IMAGE_MONGODB" "$IMAGE_VECTORDB" "$IMAGE_MEILISEARCH" | sha256_stream
  ) || true
}

render_pin_compose() {
  local dest="$1" tmp="$SPOOL/pin-compose.new" mongo="" meili="" volumes=""
  if [ "$(detect_os)" = "Darwin" ]; then
    mongo=$'\n    user: !reset null\n    volumes: !override\n      - mongodb-data:/data/db'
    meili=$'\n    user: !reset null\n    volumes: !override\n      - meili-data:/meili_data'
    volumes=$'\n\nvolumes:\n  mongodb-data:\n  meili-data:'
  fi
  cat > "$tmp" <<EOF
# Managed by the LibreChat installer and CLI, and written again on every start.
# Put your own settings in docker-compose.override.yml instead.
services:
  api:
    image: ${IMAGE_API}
    ports: !override
      - "127.0.0.1:\${PORT:-3080}:\${PORT:-3080}"
  admin-panel:
    image: ${IMAGE_ADMIN_PANEL}
    ports: !override
      - "127.0.0.1:\${ADMIN_PANEL_PORT:-3000}:3000"
  mongodb:
    image: ${IMAGE_MONGODB}${mongo}
  meilisearch:
    image: ${IMAGE_MEILISEARCH}${meili}
  vectordb:
    image: ${IMAGE_VECTORDB}
  rag_api:
    image: ${IMAGE_RAG_API}${volumes}
EOF
  mv -f "$tmp" "$dest"
}

# ---------------------------------------------------------------- downloads

fetch_url() {
  case "$1" in
    https://*) curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 60 "$1" -o "$2" 2>/dev/null ;;
    file://*) curl -fsSL "$1" -o "$2" 2>/dev/null ;;
    *) die "Refusing non-HTTPS URL: $1" ;;
  esac
}

# Downloads a file of the loaded pin's commit and accepts it only with the expected hash.
fetch_verified_file() {
  local rel="$1" expected="$2" dest="$3" tmp="$SPOOL/download" actual
  local url="${LIBRECHAT_RAW_BASE_URL:-$DEFAULT_RAW_BASE_URL}/${RELEASE_COMMIT}/${rel}"
  if ! fetch_url "$url" "$tmp"; then
    rm -f "$tmp"
    die "Could not download $url. Check the network connection and retry."
  fi
  actual="$(sha256_file "$tmp")"
  if [ "$actual" != "$expected" ]; then
    rm -f "$tmp"
    die "SHA-256 verification failed for $rel (expected $expected, got $actual). The download may be cut or changed."
  fi
  mv -f "$tmp" "$dest"
}

# ---------------------------------------------------------------- Docker

# Every call of docker goes through here, so that what it says about an error is shown without control codes and secrets.
docker() {
  local said rc=0
  { said="$(command docker "$@" 2>&1 >&3 3>&-)" || rc=$?; } 3>&1
  [ -z "$said" ] || scrub_secrets <<<"$said" >&2 || true
  return "$rc"
}

check_docker_ready() {
  local min_ver="${1:-2.24.4}" os info_err compose_ver
  os="$(detect_os)"
  if ! type -P docker >/dev/null; then
    log_err "Docker is not installed."
    if [ "$os" = "Darwin" ]; then
      log_info "Install Docker Desktop for Mac: https://docs.docker.com/desktop/install/mac-install/"
    else
      log_info "Install Docker Engine with Compose v2: https://docs.docker.com/engine/install/"
    fi
    exit 1
  fi
  if ! info_err="$(docker info 2>&1 >/dev/null)"; then
    case "$info_err" in
      *"ermission denied"*)
        log_err "Your user cannot access the Docker daemon socket."
        log_info "Next step: run 'sudo usermod -aG docker \"\$USER\"', log out and back in, then retry."
        ;;
      *)
        log_err "Docker is installed, but the Docker daemon is not running."
        if [ "$os" = "Darwin" ]; then
          log_info "Next step: start Docker Desktop (open -a Docker), wait until it is ready, then retry."
        else
          log_info "Next step: start Docker (sudo systemctl start docker) and retry."
        fi
        ;;
    esac
    exit 1
  fi
  if ! compose_ver="$(docker compose version --short 2>/dev/null)"; then
    log_err "Docker Compose v2 is required (docker compose)."
    log_info "Install the Compose plugin: https://docs.docker.com/compose/install/"
    exit 1
  fi
  if older_than "$compose_ver" "$min_ver"; then
    log_err "Docker Compose $compose_ver is too old. Version $min_ver or newer is required."
    log_info "Upgrade Docker Desktop or the docker-compose-plugin package, then retry."
    exit 1
  fi
}

# Says so when other computers can reach LibreChat although its ports are published for this one only.
old_engine() {
  local version
  [ "$(detect_os)" = "Linux" ] || return 0
  version="$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)"
  if older_than "$version" 28.0.0; then
    printf '%s' "Docker Engine ${version:-unknown} is older than 28: computers in your network can reach ports that are published for this computer only. Update Docker Engine."
  fi
}

override_file() {
  local f
  for f in "$INSTALL_DIR/docker-compose.override.yml" "$INSTALL_DIR/docker-compose.override.yaml"; do
    if [ -f "$f" ]; then printf '%s' "$f"; return; fi
  done
}

# compose_with ENV BASE PIN OVERRIDE args...: every Compose call goes through here, so each one
# uses this install's own project name. "pull" draws the download itself, and "logs" is cleaned by the caller.
compose_with() {
  local env="$1" base="$2" pin="$3" override="$4" verb="${5:-} ${6:-}"
  shift 4
  if [ -n "$override" ]; then set -- -f "$override" "$@"; fi
  set -- compose -p "$PROJECT" --env-file "$env" -f "$base" -f "$pin" "$@"
  (
    cd "$INSTALL_DIR" || exit 1
    case "$verb" in
      "pull --quiet") docker "$@" ;;
      pull*|logs*|--progress*) command docker "$@" ;;
      # The path, because bash 3.2 turns every error of "command docker" in a pipe into 1.
      up*) "$(type -P docker)" "$@" 2>&1 | scrub_secrets >&2 || exit "${PIPESTATUS[0]}" ;;
      *) docker "$@" ;;
    esac
  )
}

compose() {
  local base="$INSTALL_DIR/docker-compose.yml"
  [ -f "$base" ] || base="$base.next"
  compose_with "$INSTALL_DIR/.env" "$base" "$INSTALL_DIR/docker-compose.pin.yml" "$(override_file)" "$@"
}

# project_ps FILTER... : containers of this install, found by label so that no file is needed.
project_ps() { docker ps --filter "label=com.docker.compose.project=$PROJECT" "$@"; }

# Sets RUNNING (our services) and EXTRA (services from the user's own override).
query_running() {
  local out svc
  out="$(project_ps --filter label=com.docker.compose.oneoff=False --format '{{.Label "com.docker.compose.service"}}')" \
    || die "Could not ask Docker which services are running."
  RUNNING="$(keep_known "$ALL_SERVICES" "$out")"
  EXTRA=""
  for svc in $out; do
    if ! list_contains "$ALL_SERVICES" "$svc"; then EXTRA="${EXTRA:+$EXTRA }$svc"; fi
  done
}

# container_ids [-a] SERVICE...: containers of these services, without one-off containers.
container_ids() {
  local all="-q" svc id
  if [ "$1" = "-a" ]; then all="-aq"; shift; fi
  for svc in "$@"; do
    id="$(project_ps "$all" --filter label=com.docker.compose.oneoff=False --filter "label=com.docker.compose.service=$svc")" || return 1
    [ -z "$id" ] || printf '%s\n' "$id"
  done
}

# Our own one-off containers. A killed command can leave one.
run_job() { compose run --rm --no-deps -T --label "$JOB_LABEL=1" --entrypoint sh api -c "$1"; }

end_jobs() {
  local ids
  ids="$(project_ps -aq --filter label=com.docker.compose.oneoff=True --filter "label=$JOB_LABEL=1")" || return 1
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm -f $ids >/dev/null
}

# Somebody else's "docker compose run". Ours are exactly those that end_jobs removes: the label has the value 1.
foreign_runs() {
  project_ps --filter label=com.docker.compose.oneoff=True --format "{{.Names}} {{.Label \"$JOB_LABEL\"}}" | awk '$0 != $1 " 1" {printf " %s", $1}'
}

# They can write to the data, so they have to finish first.
refuse_foreign_runs() {
  local names
  names="$(foreign_runs)" || die "Could not ask Docker for running commands."
  [ -n "$names" ] || return 0
  log_err "A command that you started still runs in a container and can write to the data:$names. No data was changed."
  log_info "Wait until it is finished, or end it with: docker stop$names"
  log_info "Then run your command again."
  exit 1
}

stop_services() {
  local ids
  ids="$(container_ids "$@")" || return 1
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker stop $ids >/dev/null
}

start_services() {
  local svc id ids="" missing=""
  [ "$TOUCHED" -ne 0 ] || TOUCHED=1
  for svc in "$@"; do
    id="$(container_ids -a "$svc")" || return 1
    # After a move a container still names folders in the old place. Compose makes it again.
    if [ -n "$id" ] && [ -z "$OLD_DIRS" ]; then ids="$ids $id"; else missing="$missing $svc"; fi
  done
  # shellcheck disable=SC2086
  if [ -n "$ids" ]; then docker start $ids >/dev/null || return 1; fi
  # shellcheck disable=SC2086
  if [ -n "$missing" ]; then compose up -d --no-deps $missing >/dev/null || return 1; fi
}

# Changes when somebody else starts one of the writers.
writer_state() {
  local ids
  # shellcheck disable=SC2086
  ids="$(container_ids -a $APP_SERVICES)" || return 1
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker inspect --format '{{.Id}} {{.State.Running}} {{.State.StartedAt}}' $ids
}

refuse_started() { die "LibreChat was started by hand while its data was saved. No data was changed. Run the command again."; }

# Stops the writers, starts the databases, and remembers the writers for check_paused. "docker stop" returns
# when they have ended, and Docker does not start them again by itself. One that runs was started since then.
pause_writers() {
  # shellcheck disable=SC2086
  stop_services $APP_SERVICES || die "Could not stop LibreChat. No data was changed."
  PAUSED="$(writer_state)" || die "Could not ask Docker about LibreChat. No data was changed."
  case "$PAUSED" in *" true "*) refuse_started ;; esac
  start_databases
}

# The stores are saved one after another, so a writer in between would make a mixed copy.
check_paused() {
  local now
  refuse_foreign_runs
  now="$(writer_state)" || die "Could not ask Docker about LibreChat. No data was changed."
  [ "$now" = "$PAUSED" ] || refuse_started
}

# Writers are removed before an import: "restart: always" would start a stopped one after a reboot.
# A running one is an error here, so there is no "-f".
remove_writers() {
  local ids
  # shellcheck disable=SC2086
  ids="$(container_ids -a $APP_SERVICES)" || return 1
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm $ids >/dev/null
}

start_databases() {
  local svc id missing=""
  J_STARTED_DB=""
  for svc in $DB_SERVICES; do
    list_contains "$J_ORIG_RUNNING" "$svc" || J_STARTED_DB="${J_STARTED_DB:+$J_STARTED_DB }$svc"
    id="$(container_ids "$svc")" || die "Could not ask Docker about $svc."
    [ -n "$id" ] || missing="$missing $svc"
  done
  journal_write
  # shellcheck disable=SC2086
  [ -z "$missing" ] || start_services $missing || die "Could not start the databases."
  wait_for_databases
}

wait_for_databases() {
  local _
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    # shellcheck disable=SC2016
    if compose exec -T mongodb mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok' >/dev/null 2>&1 \
      && compose exec -T vectordb sh -c 'pg_isready -U "${POSTGRES_USER:-myuser}" -d "${POSTGRES_DB:-mydatabase}"' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "The databases (mongodb, vectordb) did not become ready."
}

# The running containers must have the images of the installed pin. An image that the user's own
# override replaces is left out, except LibreChat itself: its version could not be confirmed.
images_match() {
  local used svc want id image digests
  load_pin "$INSTALL_DIR/pin.env"
  used="$(compose config --images 2>/dev/null)" || { cause "Docker Compose cannot read the installation files."; return 1; }
  for svc in $ALL_SERVICES; do
    want="$(pin_image "$svc")"
    if ! list_contains "$(printf '%s' "$used" | tr '\n' ' ')" "$want"; then
      [ "$svc" = "api" ] || continue
      cause "Your override file replaces the LibreChat image, so its version cannot be confirmed (expected $want)."
      return 1
    fi
    id="$(container_ids "$svc")" || return 1
    if [ -z "$id" ]; then
      [ "$svc" = "api" ] || continue
      cause "The LibreChat container is not running."
      return 1
    fi
    image="$(docker inspect --format '{{.Config.Image}}' "$id" 2>/dev/null || true)"
    [ "$image" != "$want" ] || continue
    digests="$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null || true)"
    digests="$(docker image inspect --format '{{range .RepoDigests}}{{.}} {{end}}' "$digests" 2>/dev/null || true)"
    case "$digests" in *"${want##*@}"*) continue ;; esac
    cause "The running image of $svc (${image:-unknown}) does not match the pinned image ($want)."
    return 1
  done
}

get_port() {
  local p
  p="$(read_env_value "$INSTALL_DIR/.env" PORT)"
  p="${p:-3080}"
  valid_port "$p" || return 1
  printf '%s' "$p"
}

is_ready() {
  [ "$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 4 "${LIBRECHAT_HEALTH_URL:-http://127.0.0.1:$(get_port)/readyz}" 2>/dev/null || true)" = "200" ]
}

wait_for_ready() {
  local port url elapsed=0 step="${LIBRECHAT_POLL_INTERVAL:-2}" code
  port="$(get_port)" || { cause "PORT in $INSTALL_DIR/.env is not a port number."; return 1; }
  url="${LIBRECHAT_HEALTH_URL:-http://127.0.0.1:${port}/readyz}"
  detail "Waiting for LibreChat readiness at $url (limit: ${TIMEOUT}s)..."
  while [ "$elapsed" -lt "$TIMEOUT" ]; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 4 "$url" 2>/dev/null || true)"
    [ "$code" != "200" ] || return 0
    if [ "$elapsed" -ge 4 ] && [ -z "$(container_ids api)" ]; then
      cause "The LibreChat container stopped during startup."
      return 1
    fi
    sleep "$step"
    elapsed=$((elapsed + step))
  done
  cause "Timed out waiting for LibreChat readiness after ${TIMEOUT}s."
  return 1
}

# Starts the installed files and returns 0 only when the pinned images run and answer.
start_and_check() {
  local expected="${1:-}"
  check_files
  if [ -n "$expected" ] && [ "$(pin_id "$INSTALL_DIR/pin.env")" != "$expected" ]; then
    cause "pin.env does not belong to the version that must be started here."
    return 1
  fi
  [ "$TOUCHED" -ne 0 ] || TOUCHED=1
  # shellcheck disable=SC2046
  compose up -d $([ -z "$OLD_DIRS" ] || printf '%s' --force-recreate) || { cause "docker compose up failed." output; return 1; }
  images_match && wait_for_ready
}

show_failure_hint() {
  if ! is_plain; then
    WHY="$(compose logs --no-color --tail 40 api 2>&1 | scrub_secrets)" || true
    detail "Recent LibreChat API logs:"
    printf '%s\n' "$WHY" 2>/dev/null || true
    return 0
  fi
  log_info ""
  log_info "Recent LibreChat API logs (known secrets removed, check before sharing):"
  compose logs --no-color --tail 40 api 2>&1 | scrub_secrets || true
  log_info ""
}

# ---------------------------------------------------------------- accounts and sign-up

# What LibreChat tells everybody about itself. Only our own running container counts: with LibreChat stopped, another
# program can answer on this port.
public_config() {
  local id
  id="$(container_ids api)" || return 1
  { [ -n "$id" ] && [ "$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null)" = running ]; } || return 1
  curl -fsS --noproxy '*' --connect-timeout 2 --max-time 6 "http://127.0.0.1:$(get_port)/api/config" 2>/dev/null
}

# With LDAP, LibreChat always hides the sign-up form and calls it closed, whatever ALLOW_REGISTRATION is.
has_ldap() { local re='"ldap":[{]"enabled":true'; [[ "$1" =~ $re ]]; }

# signup_state CONFIG: open, closed, or ? when LibreChat did not say it.
signup_state() {
  local re='"registrationEnabled":(true|false)'
  if ! [[ "$1" =~ $re ]]; then printf '?'
  elif [ "${BASH_REMATCH[1]}" = true ]; then printf open
  elif has_ldap "$1"; then printf '?'
  else printf closed; fi
}

# Whether somebody has an account: 0, some, or ? when that is not certain. LibreChat asks the same question before it
# makes somebody the admin. Only the bundled database can be asked, and only when it stays the one in use.
accounts() {
  local dir="$INSTALL_DIR" id name count re='^[A-Za-z0-9_-]+$'
  id="$(container_ids api)" || id=""
  if [ -z "$id" ] || ! (check_container && check_settings "$dir" "$dir/.env" "$dir/docker-compose.yml" "$dir/docker-compose.pin.yml" "$(override_file)") >/dev/null 2>&1; then
    printf '?'
    return 0
  fi
  name="$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "MONGO_URI"}}URI {{println .}}{{end}}{{end}}' "$id" 2>/dev/null \
    | sed -n 's#^URI MONGO_URI=mongodb://[^/?]*/\{0,1\}\([^?]*\).*#\1#p')"
  # Without a name the driver uses "test".
  name="${name:-test}"
  [[ "$name" =~ $re ]] || { printf '?'; return 0; }
  count="$(compose exec -T mongodb mongosh --quiet --eval "db.getSiblingDB(\"$name\").users.countDocuments({}, { limit: 1 })" 2>/dev/null | tr -d '[:space:]')" || count=""
  case "$count" in 0) printf 0 ;; [1-9]) printf some ;; *) printf '?' ;; esac
}

# Other ways to get an account than the sign-up form, as LibreChat names them.
other_signup() {
  local out="" re
  ! has_ldap "$1" || out="$out, LDAP"
  re='"openidLoginEnabled":true'; ! [[ "$1" =~ $re ]] || out="$out, OpenID"
  re='"samlLoginEnabled":true'; ! [[ "$1" =~ $re ]] || out="$out, SAML"
  re='"socialLoginEnabled":true'
  if [[ "$1" =~ $re ]] && [ "$(signup_next ALLOW_SOCIAL_REGISTRATION)" = open ]; then out="$out, social login"; fi
  printf '%s' "${out#, }"
}

# LibreChat takes only the word "true", in any case, as yes. It ignores spaces and tabs at both ends.
signup_word() {
  local word="$1"
  word="${word#"${word%%[![:space:]]*}"}"
  word="${word%"${word##*[![:space:]]}"}"
  if [ "$(printf '%s' "$word" | tr '[:upper:]' '[:lower:]')" = true ]; then printf open; else printf closed; fi
}

# signup_fixed NAME: this setting as the Compose files set it, with a "=" before it, because an empty value counts too.
# It wins over the .env that LibreChat reads. Compose writes a tab as \t, in double quotes.
signup_fixed() {
  local out
  out="$(compose config 2>/dev/null)" || return 1
  printf '%s\n' "$out" | awk -v name="$1" '
    /^[^ ]/ { top = $0 }
    /^  [^ ]/ { service = $0 }
    /^    [^ -]/ { key = $0; next }
    top == "services:" && service == "  api:" && key == "    environment:" && sub("^      " name ": ", "") {
      if (/^"/) gsub(/\\t/, "\t")
      gsub(/^["\047]|["\047]$/, ""); if ($0 != "null") print "=" $0 }'
}

# signup_next NAME: what the settings say, for the next start: open or closed.
signup_next() {
  local fixed
  fixed="$(signup_fixed "$1")" || fixed=""
  fixed="${fixed:-=$(read_env_value "$INSTALL_DIR/.env" "$1")}"
  signup_word "${fixed#=}"
}

# signup_env VALUE FILE: prints FILE with another ALLOW_REGISTRATION. LibreChat uses the last line with this name, so
# only that one is changed, and only its value. Every other byte stays.
signup_env() {
  local end=""
  [ -n "$(tail -c 1 "$2")" ] || end='\n'
  LC_ALL=C awk -v value="$1" -v end="$end" '
    { line[NR] = $0 }
    /^[ \t]*(export[ \t]+)?ALLOW_REGISTRATION[ \t]*=/ { n = NR }
    END {
      last = NR
      if (!n) { n = ++last; line[n] = "ALLOW_REGISTRATION="; end = "\n" }
      match(line[n], /^[^=]*=[ \t]*/)
      head = substr(line[n], 1, RLENGTH); rest = substr(line[n], RLENGTH + 1)
      if (match(rest, /^("[^"]*"|\047[^\047]*\047)/)) { head = head substr(rest, 1, 1); rest = substr(rest, RLENGTH) }
      else sub(/^[^#\r]*[^# \t\r]/, "", rest)
      line[n] = head value (rest ~ /^#/ ? " " : "") rest
      for (i = 1; i <= last; i++) printf "%s%s", line[i], (i < last ? "\n" : end)
    }' "$2"
}

# ---------------------------------------------------------------- redaction

# Upper and lower case without the "I" flag, which older macOS sed does not have.
any_case() {
  printf '%s' "$1" | awk '{ out = ""
    for (i = 1; i <= length($0); i++) { c = substr($0, i, 1)
      if (c ~ /[a-z]/) out = out "[" c toupper(c) "]"; else out = out c }
    print out }'
}

# The one rule for a secret, the same as in install.ps1: the name of the setting ends in one of these words. A number,
# or a word that says which copy it is, can follow. Passwords in addresses count too, whatever the name is.
SECRET_NAME='(KEY|SECRET|TOKEN|PASS|PASSWORD|PASSWD|PASSPHRASE|_PWD|CREDS|CREDS_IV|CREDENTIAL|AUTH|AUTHORIZATION|AUTH_HEADER|HEADERS|PRIVATE|JWK|ACCESS_KEY_ID|_STRING)S?(_?[0-9]+|_(PREVIOUS|OLD|NEW|BASE64|JSON|DEV|TEST|PROD))?$'

# secret_values FILE...: every secret value of these .env files, the longest first. A value over several lines also
# gives one for each line. From 8 characters on, or from 4 when the name says that it is a secret. A file that cannot
# be read gives none: its secrets cannot be found, and text is still shown without control codes.
secret_values() {
  local file
  for file in "$@"; do
    if [ -f "$file" ] && [ -r "$file" ]; then plain_text < "$file" || return 1; printf '\n'; fi
  done | LC_ALL=C awk -v secret="$SECRET_NAME" '
    # BSD sed takes only short lines, so a long value is cut. All parts stay long: none can be a word of its own.
    function cut(text, least,   size) {
      gsub(/^[ \t]+|[ \t]+$/, "", text)
      if (length(text) < least || text ~ /^-----[A-Z0-9 ]+-----$/) return
      for (; length(text) > 100; text = substr(text, size + 1)) {
        size = length(text) < 200 ? int(length(text) / 2) : 100
        print substr(text, 1, size)
      }
      print text
    }
    function show(text, least,   part, count, n) {
      if (text !~ /\n/) cut(text, least)
      count = split(text, part, /\\n|\n/)
      if (count > 1) for (n = 1; n <= count; n++) cut(part[n], least)
    }
    function unescape(text,   out, at, c) {
      while ((at = index(text, "\\")) > 0) {
        c = substr(text, at + 1, 1)
        out = out substr(text, 1, at - 1) (c ~ /[nr]/ ? "\n" : c)
        text = substr(text, at + 2)
      }
      return out text
    }
    function decode(text,   out, at, c) {
      while ((at = match(text, /%[0-9A-Fa-f][0-9A-Fa-f]/)) > 0) {
        c = substr(text, at, 3)
        out = out substr(text, 1, at - 1) (tolower(c) in byte ? byte[tolower(c)] : c)
        text = substr(text, at + 3)
      }
      return out text
    }
    # take LINE: one setting. Only double quotes know a backslash as an escape.
    function take(text,   name, quote, least, part, count, n) {
      if (!match(text, /^[ \t]*(export[ \t]+)?[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=[ \t]*/)) return
      name = toupper(substr(text, 1, RLENGTH)); text = substr(text, RLENGTH + 1)
      sub(/[ \t]*=[ \t]*$/, "", name)
      quote = substr(text, 1, 1)
      if (!(quote in closed)) sub(/(^|[ \t]+)#.*/, "", text)
      else if (match(text, closed[quote])) text = substr(text, 2, RLENGTH - 2)
      else { text = substr(text, 2); sub(quote "[^" quote "]*$", "", text); quote = "" }
      if (tolower(text) ~ /^[ \t]*(true|false|null|none|user_provided)?[ \t]*$/) return
      least = name ~ secret && name !~ /MAX_TOKENS$/ ? 4 : 8
      if (least == 8 && text !~ /:\/\/.*@/) return
      show(text, least)
      if (quote == "\"" && text ~ /\\/) { text = unescape(text); show(text, least) }
      count = split(text, part, "://")
      for (n = 2; n <= count; n++) if (match(part[n], /^[^:\/]*:[^\/]*@/)) {
        text = substr(part[n], 1, RLENGTH - 1); sub(/^[^:]*:/, "", text)
        show(text, 8); show(decode(text), 8)
      }
    }
    BEGIN {
      closed["\""] = "^\"(\\\\.|[^\"\\\\])*\""; closed["\047"] = "^\047[^\047]*\047"; closed["`"] = "^`[^`]*`"
      for (n = 32; n < 256; n++) byte["%" sprintf("%02x", n)] = sprintf("%c", n)
    }
    # Every line counts for itself. A value in quotes that is still open at the end of its line goes on to the closing one.
    {
      take($0)
      if (mark != "") all = all "\n" $0
      else if (match($0, /^[ \t]*(export[ \t]+)?[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=[ \t]*["\047`]/)) { head = RLENGTH; mark = substr($0, head, 1); all = $0 }
      if (mark != "" && match(substr(all, head), closed[mark])) { if (all ~ /\n/) take(all); mark = "" }
    }' | { [ -z "$UI_SECRETS" ] || printf '%s\n' "$UI_SECRETS"; cat; } | LC_ALL=C awk 'length($0) > 3 && !seen[$0]++ { print length($0), $0 }' | LC_ALL=C sort -rn | cut -d' ' -f2-
}

# secret_rules: values on stdin, a sed command for each on stdout, so that no value is an argument of a program. It
# finds the value also in an address (%40) and behind a backslash. A short one counts only as a whole word, and the \n
# of a text in one line is no part of a word.
secret_rules() {
  LC_ALL=C awk '
    function hex(n) { return n < 10 ? n : "[" substr("AaBbCcDdEeFf", n * 2 - 19, 2) "]" }
    BEGIN { for (i = 32; i < 256; i++) code[sprintf("%c", i)] = i; end = sprintf("%c", 1); print "# secrets" }
    {
      out = ""; groups = 2
      for (i = 1; i <= length($0); i++) {
        c = substr($0, i, 1)
        if (c ~ /[A-Za-z0-9_-]/ || !(c in code)) { out = out c; continue }
        groups++
        out = out "(" (c == " " ? "[ +]" : "\\\\?" (index("][\\.^$*+?(){}|", c) ? "\\" : "") c) "|%" hex(int(code[c] / 16)) hex(code[c] % 16) ")"
      }
      if (length($0) >= 8) { print "s" end out end "[REDACTED]" end "g"; next }
      out = "s" end "(^|[^A-Za-z0-9_]|\\\\[nrt])" out "($|[^A-Za-z0-9_])" end "\\1[REDACTED]\\" groups end "g"
      # Twice, because two words can share the character between them.
      print out; print out
    }'
}

# Takes the control codes and the known secrets out of text of other programs. Known are those of the installed .env
# and of an unpacked backup, and those from before in UI_SECRETS. Never for our own sentences: they begin with UI_MARK.
scrub_secrets() {
  local values words quote='["'\'']'
  values="$(secret_values "$INSTALL_DIR/.env" ${STAGE:+"$STAGE/env"})" || return 1
  words="$(any_case '(api[_-]?key|access[_-]?key|master[_-]?key|private[_-]?key|creds[_-]?(key|iv)|secret([_-]?key)?|token|password|passwd|passphrase|credentials?)')"
  # One script in the order of its lines: the sed of busybox runs every "-e" before a "-f".
  LC_ALL=C sed -E -f <(
    printf '%s\n' "${CODES[@]}" "/^$UI_MARK/b"
    printf '%s' "${values:+$values$NL}" | secret_rules
    printf '%s\n' \
      "s#([A-Za-z][A-Za-z0-9+.-]*://)[^[:space:]/\"'<>]*@#\\1[REDACTED]@#g" \
      "s/($(any_case authorization)\\\\?${quote}?[[:space:]]*[:=][[:space:]]*\\\\?${quote}?)([A-Za-z]+[[:space:]]+)?[^[:space:]\"',;\\\\]+/\\1[REDACTED]/g" \
      "s/(($(any_case '(bearer|basic)'))[[:space:]]+)[A-Za-z0-9._~+\\/-]{8,}=*/\\1[REDACTED]/g" \
      "s/([A-Za-z0-9_-]*${words}\\\\?${quote}?[[:space:]]*[:=][[:space:]]*)(\\\\?\"[^\"]*\"|'[^']*'|[^[:space:]\"',;\\&}]+)/\\1[REDACTED]/g" \
      's/(sk|pk|rk|gsk|xai|ghp|gho|ghs|github_pat|xox[abprs]|glpat|hf|r8)[_-][A-Za-z0-9_-]{12,}/[REDACTED]/g' \
      's/AIza[A-Za-z0-9_-]{20,}/[REDACTED]/g' \
      's/(AKIA|ASIA)[A-Z0-9]{16}/[REDACTED]/g' \
      's/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/[REDACTED]/g' \
      's/(\[REDACTED\]){2,}/[REDACTED]/g'
  )
}

# ---------------------------------------------------------------- journal
#
# One journal describes unfinished work. A phase is written before the step it names, and the
# next phase only after that step is complete and checked. What a phase means to each command
# is decided in resume() and nowhere else.
#
#   backup:dump, update:pull, update:backup, restore:save    nothing was changed yet
#   update:switch                                            files may be mixed, data unchanged
#   update:start, update:rollback_save                       the new version may have written data
#   restore:import, update:rollback_import                   data is mixed, no app container exists
#   restore:start, update:rollback_start                     import complete, the app may have run
#
# While the app must not run (switch and import), docker-compose.yml is not in the folder, only
# docker-compose.yml.next. So a plain "docker compose up" cannot start it either.

journal_write() {
  local file="$INSTALL_DIR/.librechat-journal" tmp="$SPOOL/journal.new" key var
  {
    printf 'JOURNAL_SCHEMA=2\n'
    for key in $JOURNAL_KEYS; do var="J_$key"; printf '%s=%s\n' "$key" "${!var}"; done
    printf 'JOURNAL_END=1\n'
  } > "$tmp" || true
  if [ "$(tail -n 1 "$tmp" 2>/dev/null)" != "JOURNAL_END=1" ]; then
    rm -f "$tmp"
    die "Could not write $file. Check the free disk space."
  fi
  flush_path "$tmp"
  mv -f "$tmp" "$file" || die "Could not write $file."
  flush_path "$INSTALL_DIR"
  JOURNAL_LIVE=1
}

journal_reset() {
  local key
  for key in $JOURNAL_KEYS; do printf -v "J_$key" '%s' ''; done
}

# enter PHASE [STEP]
enter() {
  # shellcheck disable=SC2034
  J_PHASE="$1" J_STEP="${2:-}"
  case "$1" in *start) sync ;; esac
  journal_write
  case "$1" in *start) release_compose ;; esac
}

release_compose() {
  local file="$INSTALL_DIR/docker-compose.yml"
  [ ! -f "$file.next" ] || mv -f "$file.next" "$file" || die "Could not write $file."
}

journal_clear() {
  sync
  rm -f "$INSTALL_DIR/.librechat-journal"
  flush_path "$INSTALL_DIR"
  JOURNAL_LIVE=0
}

# Returns 0 when read, 1 when there is none, 2 when it cannot be understood.
journal_read() {
  local file="$INSTALL_DIR/.librechat-journal" line key need var seen=" " sha_re='^[0-9a-f]{64}$'
  journal_reset
  [ -e "$file" ] || return 1
  { [ -f "$file" ] && [ -r "$file" ]; } || return 2
  while IFS= read -r line; do
    key="${line%%=*}"
    if list_contains "$JOURNAL_KEYS" "$key"; then printf -v "J_$key" '%s' "${line#*=}"; else key="$line"; fi
    seen="$seen$key "
  done < "$file"
  for key in JOURNAL_SCHEMA=2 $JOURNAL_KEYS JOURNAL_END=1; do list_contains "$seen" "$key" || return 2; done

  case "$J_OP:$J_PHASE" in
    backup:dump) need="FROM_VERSION" ;;
    update:pull|update:backup) need="FROM_VERSION TARGET_VERSION FROM_PIN TARGET_PIN" ;;
    update:switch|update:start|update:rollback_save|update:rollback_import|update:rollback_start)
      need="FROM_VERSION TARGET_VERSION FROM_PIN TARGET_PIN BACKUP_PATH BACKUP_SHA256" ;;
    restore:save|restore:import|restore:start) need="TARGET_VERSION TARGET_PIN BACKUP_PATH BACKUP_SHA256" ;;
    *) return 2 ;;
  esac
  case "$J_PHASE" in *import|rollback_start) [ "$J_EMPTY_TARGET" = "1" ] || need="$need SAFETY_BACKUP SAFETY_SHA256" ;; esac
  for key in $need; do var="J_$key"; [ -n "${!var}" ] || return 2; done
  for var in J_FROM_PIN J_TARGET_PIN J_BACKUP_SHA256 J_SAFETY_SHA256; do
    [ -z "${!var}" ] || [[ "${!var}" =~ $sha_re ]] || return 2
  done
  [ "$(keep_known "$ALL_SERVICES" "$J_ORIG_RUNNING")" = "$J_ORIG_RUNNING" ] || return 2
  [ "$(keep_known "$DB_SERVICES" "$J_STARTED_DB")" = "$J_STARTED_DB" ] || return 2
  case "$J_TIMEOUT" in *[!0-9]*) return 2 ;; esac
}

unknown_journal() {
  log_err "The file $INSTALL_DIR/.librechat-journal describes unfinished work that this command does not understand."
  log_info "It was kept and nothing was changed. Run the installer again to renew the command:"
  log_info "  $(installer_line)"
  log_info "Then run: $(cmd_line doctor)"
  log_info "If this message stays, keep the file and $INSTALL_DIR/backups, and ask for help first."
}

# The data in the safety copy belongs to this version.
safety_version() {
  if [ "$J_OP" = "update" ]; then printf '%s' "$J_TARGET_VERSION"; else printf '%s' "${J_FROM_VERSION:-unknown}"; fi
}

# archive_ok PATH SHA256: the file is there and is the one that was recorded, checked right now.
archive_ok() { [ -n "$2" ] && [ -f "$1" ] && [ "$(sha256_file "$1")" = "$2" ]; }
safety_ok() { archive_ok "$J_SAFETY_BACKUP" "$J_SAFETY_SHA256"; }

# These two are the only messages that offer older data, so a damaged copy is never offered.
say_safety() {
  [ -z "$J_CONFIG_COPY" ] || log_info "Copy of your settings from before: $J_CONFIG_COPY"
  [ -n "$J_SAFETY_BACKUP" ] || return 1
  if safety_ok; then
    brief "Safety copy of the data from before (LibreChat $(safety_version)): $J_SAFETY_BACKUP" \
      "$(if [ "$J_OP" = update ]; then printf 'What %s wrote is saved in' "${J_TARGET_VERSION#v}"; else printf 'The data from before is saved in'; fi) $(short_path "$J_SAFETY_BACKUP")"
  else
    caution "Warning: the safety copy is missing or damaged. It must be at: $J_SAFETY_BACKUP"
    return 1
  fi
}

say_update_backup() {
  if archive_ok "$J_BACKUP_PATH" "$J_BACKUP_SHA256"; then
    brief "Backup from before the update: $J_BACKUP_PATH" "Your data from before is saved in $(short_path "$(dirname "$J_BACKUP_PATH")")"
  else
    caution "Warning: the backup from before the update is missing or damaged: $J_BACKUP_PATH"
  fi
}

# Says what is unfinished, where the safety copy is and which command goes on.
explain_journal() {
  local next change=0 label="Continue the $J_OP" ask="" all="This replaces all LibreChat data in $INSTALL_DIR with"
  [ "$COMMAND" = home ] || log_info ""
  case "$J_OP:$J_PHASE" in
    backup:dump|restore:save|update:pull|update:backup)
      log_info "Unfinished $J_OP: nothing was changed yet, but services may be stopped."
      next="$(cmd_line start)" label="Start LibreChat"
      ;;
    update:switch)
      log_info "Unfinished update from $J_FROM_VERSION to $J_TARGET_VERSION: the new version never ran and your data was not changed."
      ask="This puts the files of $J_FROM_VERSION back in the place of those of $J_TARGET_VERSION. Your data is not changed."
      ;;
    update:start|update:rollback_save)
      log_info "Unfinished update from $J_FROM_VERSION to $J_TARGET_VERSION: the new version may already have run, and none of your data was replaced."
      ask="This tries $J_TARGET_VERSION once more. If it does not start, the backup from before the update ($J_FROM_VERSION) replaces all LibreChat data in $INSTALL_DIR. The data from now is saved first."
      ;;
    *import)
      log_info "Unfinished $J_OP: the data is only partly replaced, so LibreChat stays stopped until this is finished."
      if [ "$J_OP" = update ]; then ask="$all the backup from before the update (LibreChat $J_FROM_VERSION)."
      else ask="$all the backup ${J_BACKUP_PATH##*/} (LibreChat $J_TARGET_VERSION)."; fi
      ;;
    *start)
      log_info "Unfinished $J_OP: all data is in place. Only the check that LibreChat runs is missing." ;;
  esac
  say_safety || true
  [ "$J_FROM_VERSION" = "$J_TARGET_VERSION" ] || change=1
  set --
  if [ -n "$J_TIMEOUT" ] && [ "$J_TIMEOUT" != "180" ]; then set -- --timeout "$J_TIMEOUT"; fi
  if [ "$WITHOUT_SAFETY" -eq 1 ]; then set -- --without-safety-copy "$@"; change=1; fi
  case "$J_OP:$J_PHASE" in
    *import)
      if archive_ok "$J_BACKUP_PATH" "$J_BACKUP_SHA256"; then
        :
      elif safety_ok; then
        log_info "The archive $J_BACKUP_PATH is gone or was changed. The safety copy is complete and brings back LibreChat $(safety_version)."
        label="Bring back the safety copy" ask="$all the safety copy ${J_SAFETY_BACKUP##*/} (LibreChat $(safety_version))."
        next="$(restore_line "$J_SAFETY_BACKUP" 1 "$J_BACKUP_OVERRIDE" "$@")"
      else
        log_info "The archive is gone or was changed. Put the original back first: $J_BACKUP_PATH"
      fi
      ;;
  esac
  if [ -z "${next:-}" ] && [ "$J_OP" = "update" ] && [ "$WITHOUT_SAFETY" -eq 0 ]; then
    if [ "$J_YES" = "1" ]; then set -- --yes "$@"; fi
    next="$(cmd_line update "$@")"
  elif [ -z "${next:-}" ]; then
    next="$(restore_line "$J_BACKUP_PATH" "$change" "$J_BACKUP_OVERRIDE" "$@")"
  fi
  offer "$label" "To continue, run:" "$next" "$ask"
}

# Unfinished work that leaves no doubt about the installed version, or none at all.
version_is_certain() {
  local rc=0
  journal_read || rc=$?
  case "$rc:$J_OP:$J_PHASE" in 1:*|0:backup:dump|0:update:pull|0:update:backup|0:restore:save) return 0 ;; *) return 1 ;; esac
}

# For the commands that only read.
show_journal() {
  local rc=0
  journal_read || rc=$?
  case "$rc" in 0) explain_journal ;; 2) unknown_journal ;; esac
}

# Stops databases that ran only for a dump and starts what ran before. The databases stay when somebody
# started LibreChat or a command of their own meanwhile, because that uses them.
services_back() {
  local used
  if [ -n "$J_STARTED_DB" ]; then
    # shellcheck disable=SC2086
    used="$(container_ids $APP_SERVICES && foreign_runs)" || { log_err "Could not ask Docker whether the databases are in use."; return 1; }
    # shellcheck disable=SC2086
    [ -n "$used" ] || stop_services $J_STARTED_DB || { log_err "Could not stop $J_STARTED_DB."; return 1; }
  fi
  # shellcheck disable=SC2086
  if [ -n "$J_ORIG_RUNNING" ] && ! start_services $J_ORIG_RUNNING; then
    log_err "Could not start these services again: $J_ORIG_RUNNING."
    return 1
  fi
}

go_back() {
  services_back || return 1
  rm -f "$INSTALL_DIR/pin.env.next" "$INSTALL_DIR/docker-compose.yml.next" "$INSTALL_DIR/docker-compose.pin.yml.next"
  journal_clear
}

SIGNUP_OLD="" SIGNUP_ID="" # the old .env while the new one is not confirmed, and the container from before

# Puts the old bytes of .env back. Nothing may stop that halfway. False, with a message, when it did not work.
signup_undo() {
  local rc=0
  # After Ctrl+C in this moment it is called again, and the file is back already.
  (trap '' INT TERM HUP; [ ! -e "$SIGNUP_OLD" ] || mv -f "$SIGNUP_OLD" "$INSTALL_DIR/.env") || rc=1
  flush_path "$INSTALL_DIR"
  SIGNUP_OLD=""
  [ "$rc" -eq 0 ] || log_err "The old .env could not be put back. It says ALLOW_REGISTRATION=$(read_env_value "$INSTALL_DIR/.env" ALLOW_REGISTRATION) now, and that counts from the next start."
  return "$rc"
}

# The sign-up setting did not work, or the command ends before that is known: the old bytes go back, and LibreChat
# starts again unless it is still the container from before. Says which state is in force.
signup_back() {
  local id="" now old=1 config
  [ -n "$SIGNUP_OLD" ] || return 0
  signup_undo || old=0
  [ -n "$SIGNUP_ID" ] || return 0
  id="$(container_ids api)" || id=""
  if [ "$old" -eq 1 ] && [ "$id" != "$SIGNUP_ID" ]; then
    step "Starting with the setting from before"
    detail "Starting LibreChat with the setting from before..."
    { compose up -d --no-deps --force-recreate api && wait_for_ready; } || true
  fi
  config="$(public_config)" || config=""
  now="$(signup_state "$config")"
  if [ "$now" = '?' ]; then
    if [ "$old" -eq 1 ]; then
      ! has_ldap "$config" || step_ok "Running"
      log_info "The old setting is back in .env."
    fi
    if has_ldap "$config"; then log_info "$(signup_now '?')"; return 0; fi
    log_err "LibreChat does not answer, so it is not known whether sign-up is open."
    offer "Start LibreChat" "To start it, run:" "$(cmd_line start)"
  elif [ "$old" -eq 1 ]; then
    step_ok "Running"
    log_info "The old setting is back. Sign-up is $now."
  else
    log_info "Sign-up is $now."
  fi
}

on_exit() {
  local rc=$? dir now
  trap - EXIT INT TERM HUP
  set +e
  [ -z "$HOME_JOB" ] || kill -- "-$HOME_JOB" 2>/dev/null
  if [ "$UI" = rich ]; then
    # Somebody can press Ctrl+C once more while the services start again.
    trap 'ui_reset; exit 129' HUP
    trap 'ui_reset; exit 130' INT
    trap 'ui_reset; exit 143' TERM
    ui_reset
    say_end "$rc"
  fi
  signup_back
  if [ "$rc" -ne 0 ] && [ "$JOURNAL_LIVE" -eq 1 ]; then
    case "$J_OP:$J_PHASE" in
      backup:dump|restore:save|update:pull|update:backup)
        step "Starting what ran before"
        if go_back; then
          now="$(query_running 2>/dev/null; keep_known "$RUNNING" "$ALL_SERVICES")" || now="not known"
          if [ "$now" = "$(keep_known "$J_ORIG_RUNNING" "$ALL_SERVICES")" ]; then
            brief "Your data was not changed. Running again as before: ${now:-nothing was running}." "Your data was not changed. ${now:+Everything runs again as before.}"
          else
            log_info "Your data was not changed. Running now: ${now:-nothing}."
          fi
        else
          explain_journal
        fi
        ;;
      *) explain_journal ;;
    esac
  fi
  step_end
  [ "$UI" = plain ] || say_data "$rc"
  if [ -n "$UPDATE_LOCK_HELD" ]; then
    # Refused before remove_old_work: the old lock file comes back as it was.
    if [ -n "$OLD_LOCK" ]; then printf '%s\n' "$OLD_LOCK" > "$SPOOL/lock" && mv -f "$SPOOL/lock" "$UPDATE_LOCK_HELD"
    else rm -f "$UPDATE_LOCK_HELD"; fi
  fi
  for dir in "$WORK" "$SPOOL" "$TEMP_WORK"; do [ -z "$dir" ] || rm -rf "$dir"; done
  if [ "$UI" = rich ]; then
    choose_next "$rc"
    rc=$?
    say_bye
    ui_reset
  fi
  exit "$rc"
}

# The new look: an error that was not shown yet, for example of a program that ended the script.
say_end() {
  [ "$COMMAND" != home ] || [ "$1" -lt 128 ] || return 0
  case "$1" in
    0) ;;
    129|130|143) log_info ""; log_info "Stopped." ;;
    *)
      ui_save
      [ "$UI_SAID" -eq 1 ] || { UI_CAUSE="$(tail -n 3 <<<"$UI_OUTPUT")"; log_err "This did not work."; }
      ;;
  esac
}

# The new look: every failure says what it means for the data, and where the details are. Only what is certain: a
# command that started nothing and replaced nothing did not change data. After data was replaced only the command itself
# can say what is there now. Unfinished work has its own text.
say_data() {
  local rc=0
  # These two write no log file.
  case "$COMMAND" in doctor|home) return 0 ;; esac
  [ "$1" -ne 0 ] || { ui_save; return 0; }
  journal_read || rc=$?
  case "$rc:$UI_SHOWN" in
    1:*othing" was changed"*|1:*"o data was changed"*|1:*"data was not changed"*|1:*"data is as it was before"*) ;;
    1:*)
      if [ ! -e "$INSTALL_DIR/.librechat-managed" ]; then [ -n "$UPDATE_LOCK_HELD" ] || log_info "Nothing was changed."
      elif [ "$TOUCHED" -eq 0 ]; then log_info "Your data was not changed."
      elif [ "$TOUCHED" -eq 1 ]; then log_info "This command did not delete or replace any data."; fi
      ;;
  esac
  ui_save
  [ -z "$UI_LOG" ] || [ "$CANCELLED" -eq 1 ] || hint "Details: $(short_path "$UI_LOG")"
}

# The last lines after an install.
say_bye() {
  local name
  [ -n "$BYE" ] || return 0
  name="$(prog_name)"
  # Without a special character the short form works in a terminal too.
  if [ -n "$PATH_LINE" ]; then case "$(short_path "$CLI_INSTALLED_PATH")" in *[!A-Za-z0-9._/~-]*) ;; *) name="$(short_path "$CLI_INSTALLED_PATH")" ;; esac; fi
  hint "Type $name whenever you need it."
  [ -n "$PATH_LINE" ] || return 0
  hint "To type only librechat, add its folder to your PATH:"
  log_info "  $PATH_LINE"
}

# choose_next RC: the next step as a choice, after the lock and the work folders are gone. The chosen command is a new
# one, and its exit code counts. Without an answer the commands stay there as text.
choose_next() {
  local rc="$1" i arg again keep="$OFFERS" at why
  if [ "$rc" -gt 0 ] && [ "$rc" -lt 128 ] && [ "$COMMAND" != home ] && [ "$CANCELLED" -eq 0 ] && [ "$COMMAND" != doctor ]; then
    if [ "$OFFERS" -eq 0 ]; then
      again="$(sh_quote "$BASH") $(sh_quote "$0")"
      for arg in "${ARGS[@]}"; do again="$again $(sh_quote "$arg")"; done
      offer "Try again" "" "$again" "$([ "$COMMAND" != restore ] || printf -- -)"
    fi
    if [ -z "$WHY" ] && [ -e "$INSTALL_DIR/.librechat-managed" ]; then offer "Check for problems" "" "$(cmd_line doctor)"; fi
  fi
  # Nothing that replaces data is marked at the start.
  at=0
  [ -n "$WHY" ] || [ -z "${OFFER_ASK[0]:-}" ] || at="$OFFERS"
  while [ "$OFFERS" -gt 0 ] && [ "$rc" -lt 128 ] && [ "$UI_KEYS" -eq 1 ]; do
    MENU=() NOTE=() why=0
    [ -z "$WHY" ] || { MENU[0]="See what went wrong"; why=1; }
    for ((i = 0; i < OFFERS; i++)); do MENU[${#MENU[@]}]="${OFFER_LABEL[i]}"; done
    MENU[${#MENU[@]}]="$LEAVE"
    log_info ""
    ui_menu "$at" || break
    i=$((CHOICE - why)) at="$OFFERS"
    if [ "$i" -lt 0 ]; then
      ui_lines <<<"$(tail -n 20 <<<"$WHY")"
      WHY=""
      continue
    fi
    [ "$i" -lt "$OFFERS" ] || break
    case "${OFFER_LINE[i]}" in '@'*) "${OFFER_LINE[i]#@}"; return "$rc" ;; esac
    agreed "$i" || break
    # In an exit handler a "return" without a number means the code from before.
    ui_run "$BASH" -c "${OFFER_LINE[i]}"
    return $?
  done
  for ((i = 0; i < keep; i++)); do
    [ -z "${OFFER_INTRO[i]}" ] || { hint "${OFFER_INTRO[i]}"; log_info "  ${OFFER_LINE[i]}"; }
  done
  return "$rc"
}

# new_work FOLDER: a private folder in FOLDER. The lock file names it before it exists, so that the
# next command can remove it when this one is killed. Nothing else is ever removed as a leftover.
new_work() {
  WORK="$1/.librechat-work.$(gen_random_hex 4)"
  printf 'WORK=%s\n' "${WORK#"$INSTALL_DIR/"}" >> "$INSTALL_DIR/.librechat.lock"
  mkdir "$WORK"
}

new_temp() {
  TEMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/librechat-work.XXXXXX")"
  WORK="$TEMP_WORK" SPOOL="$TEMP_WORK"
}

# The folders that the lock file names. They can hold secrets.
recorded_work() {
  local line re='/\.librechat-work\.[0-9a-f]{8}$'
  while IFS= read -r line; do
    case "$line" in WORK=/*) line="${line#WORK=}" ;; WORK=*) line="$INSTALL_DIR/${line#WORK=}" ;; *) continue ;; esac
    if [[ "$line" =~ $re ]] && [ -d "$line" ]; then printf '%s\n' "$line"; fi
  done < "$INSTALL_DIR/.librechat.lock"
}

# Removes the folders of a killed command. Only after check_place: the lock file of a copied install
# names folders of the original.
remove_old_work() {
  local dir
  [ -n "$OLD_LOCK" ] || return 0
  detail "Removing the temporary files of a command that no longer runs."
  while IFS= read -r dir; do [ -z "$dir" ] || [ "$dir" = "$SPOOL" ] || rm -rf "$dir"; done <<EOF
$(recorded_work)
EOF
  OLD_LOCK=""
}

# ---------------------------------------------------------------- lock

acquire_lock() {
  local lock="$INSTALL_DIR/.librechat.lock" gate="$INSTALL_DIR/.librechat.lock.reclaim" now owner=""
  now="$(date +%s)"
  # One process at a time may look at the lock and replace a stale one.
  if ! mkdir "$gate" 2>/dev/null; then
    [ $((now - $(file_mtime "$gate"))) -lt 30 ] || { rm -f "$gate/lock" && rmdir "$gate"; } 2>/dev/null || true
    mkdir "$gate" 2>/dev/null || die "Another LibreChat command is starting. Retry shortly."
  fi
  if [ -e "$lock" ]; then
    owner="$(read_env_value "$lock" PID)"
    case "$owner" in *[!0-9]*) owner="" ;; esac
    if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
      rmdir "$gate" 2>/dev/null || true
      die "Another LibreChat command is running (PID $owner, lock: $lock)."
    fi
    OLD_LOCK="$(cat "$lock")"
  fi
  SPOOL="$INSTALL_DIR/.librechat-work.$(gen_random_hex 4)"
  { printf 'PID=%s\nWORK=%s\n' "$$" "${SPOOL##*/}"; printf '%s\n' "$OLD_LOCK" | sed -n '/^WORK=/p'; } > "$gate/lock"
  mv -f "$gate/lock" "$lock"
  UPDATE_LOCK_HELD="$lock"
  rmdir "$gate" 2>/dev/null || true
  mkdir "$SPOOL"
  WORK="$SPOOL"
}

# ---------------------------------------------------------------- installed files

require_install_dir() {
  INSTALL_DIR="$(abs_dir "$INSTALL_DIR")"
  [ -d "$INSTALL_DIR" ] || die "Install directory does not exist: $INSTALL_DIR"
  [ -f "$INSTALL_DIR/.librechat-managed" ] || die "$INSTALL_DIR is not managed by the LibreChat installer."
  load_project
}

load_project() {
  local re='^librechat-[0-9a-f]{8}$'
  PROJECT="$(read_env_value "$INSTALL_DIR/.librechat-managed" PROJECT_NAME)"
  [[ "$PROJECT" =~ $re ]] || die "$INSTALL_DIR/.librechat-managed has no valid PROJECT_NAME line."
}

# Compares this folder with the one that the containers and the marker file name. Sets OLD_DIRS to
# the other folders, and COPY_OF when one of them still holds this install.
find_origin() {
  local out dir
  OLD_DIRS="" COPY_OF=""
  out="$(project_ps -a --format '{{.Label "com.docker.compose.project.working_dir"}}')" \
    || die "Could not ask Docker for the containers of this install. Nothing was changed."
  while IFS= read -r dir; do
    if [ -z "$dir" ] || [ "$dir" -ef "$INSTALL_DIR" ] || [[ "$NL$OLD_DIRS" == *"$NL$dir$NL"* ]]; then continue; fi
    OLD_DIRS="$OLD_DIRS$dir$NL"
    [ "$(read_env_value "$dir/.librechat-managed" PROJECT_NAME)" != "$PROJECT" ] || COPY_OF="$dir"
  done <<EOF
$(sed -n 's/^FOLDER=//p' "$INSTALL_DIR/.librechat-managed")
$out
EOF
}

# A copy would work on the containers of the original, so it is refused. In a moved folder the stored
# paths are corrected. An old folder without the marker file does not count: Docker makes the missing
# folders of a container again.
check_place() {
  local dir key var
  find_origin
  [ -z "$COPY_OF" ] || die "$INSTALL_DIR is a copy of $COPY_OF and would work on the containers and data of the original. Nothing was changed. Use the original: --dir $(sh_quote "$COPY_OF")"
  remove_old_work
  open_log
  [ -n "$OLD_DIRS" ] || return 0
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    log_info "This install was moved from $dir to $INSTALL_DIR. Correcting the stored paths..."
    read_note
    [ -z "$NOTE_PATH" ] || note_archive "$(moved_path "$NOTE_PATH" "$dir")" "$NOTE_SHA"
    if journal_read; then
      for key in BACKUP_PATH SAFETY_BACKUP CONFIG_COPY; do var="J_$key"; printf -v "$var" '%s' "$(moved_path "${!var}" "$dir")"; done
      journal_write
      JOURNAL_LIVE=0
    fi
    if [ "$DEFAULT_INSTALL_DIR" = "$dir" ] && [ -z "$CLI_INSTALLED_PATH" ]; then
      CLI_INSTALLED_PATH="$(self_path)"
      install_command
    fi
  done <<EOF
$OLD_DIRS
EOF
  write_marker
}

moved_path() {
  case "$1" in "$2"/*) printf '%s%s' "$INSTALL_DIR" "${1#"$2"}" ;; *) printf '%s' "$1" ;; esac
}

write_marker() {
  printf '%s\n' MANAGED_BY=librechat-installer INSTALL_SCHEMA=1 "PROJECT_NAME=$PROJECT" "FOLDER=$INSTALL_DIR" > "$SPOOL/marker.new"
  mv -f "$SPOOL/marker.new" "$INSTALL_DIR/.librechat-managed"
}

# For every command that can change something.
open_install() {
  require_install_dir
  check_docker_ready
  acquire_lock
  check_place
}

# Only the six pinned services and images may come from the base and pin files.
check_images() {
  local out svc image known=""
  out="$(compose_with "$1" "$2" "$3" "" --profile '*' config --services 2>/dev/null)" \
    || die "Docker Compose cannot read $2."
  for svc in $out; do list_contains "$ALL_SERVICES" "$svc" || die "$2 has a service that does not belong to LibreChat: $svc"; done
  for svc in $ALL_SERVICES; do
    list_contains "$(printf '%s' "$out" | tr '\n' ' ')" "$svc" || die "$2 has no service $svc."
    known="$known $(pin_image "$svc")"
  done
  out="$(compose_with "$1" "$2" "$3" "" --profile '*' config --images 2>/dev/null)" || die "Docker Compose cannot read $2."
  for image in $out; do list_contains "$known" "$image" || die "$2 uses an image that is not in the pin: $image"; done
}

# The last archive that was made from this install or restored into it: only that one is known to
# hold the .env, and so the keys, of the data that is installed now.
# note_archive PATH SHA256
note_archive() {
  printf '%s\n' "$1" "$2" > "$SPOOL/note.new"
  mv -f "$SPOOL/note.new" "$INSTALL_DIR/.librechat-last-archive"
}

# Sets NOTE_PATH and NOTE_SHA.
read_note() {
  local file="$INSTALL_DIR/.librechat-last-archive"
  NOTE_PATH="" NOTE_SHA=""
  [ ! -f "$file" ] || { IFS= read -r NOTE_PATH && IFS= read -r NOTE_SHA; } < "$file" || true
}

needs_repair() {
  local from=""
  log_err "$1 Nothing was changed."
  if [ "${2:-}" = "archive" ]; then
    read_note
    ! archive_ok "$NOTE_PATH" "$NOTE_SHA" || from="$NOTE_PATH"
    log_info "The file must come from a backup of the data that is installed now, because its .env holds the keys for this data."
    if [ -n "$from" ]; then
      offer "Repair with the last backup" "To repair the installation, run:" "$(cmd_line repair --from "$from")"
    else
      log_info "To repair the installation, run:"
      log_info "  $(cmd_line repair --from /path/to/your-backup.tar.gz)"
    fi
  else
    offer "Repair the files" "To repair the installation, run:" "$(cmd_line repair)"
  fi
  detail "Then run your command again."
  exit 1
}

# The installed files must be complete and belong together. Loads the pin.
# The pin's Compose file is written again to its place, or to another FILE for a command that only reads.
check_files() {
  local dir="$INSTALL_DIR" out pinned="${1:-$INSTALL_DIR/docker-compose.pin.yml}"
  [ -f "$dir/.env" ] || needs_repair "$dir/.env is missing." archive
  [ -f "$dir/pin.env" ] || needs_repair "$dir/pin.env is missing." archive
  if ! out="$(load_pin "$dir/pin.env" 2>&1)"; then
    relay "$out"
    case "$out" in *"newer librechat command"*) exit 1 ;; esac
    needs_repair "$dir/pin.env cannot be used." archive
  fi
  load_pin "$dir/pin.env"
  [ -f "$dir/docker-compose.yml" ] || needs_repair "$dir/docker-compose.yml is missing."
  if [ "$(sha256_file "$dir/docker-compose.yml")" != "$COMPOSE_SHA256" ]; then
    log_info "Your own settings belong in docker-compose.override.yml, not in docker-compose.yml."
    needs_repair "$dir/docker-compose.yml was changed and does not match pin.env."
  fi
  [ "$(read_env_value "$dir/.env" COMPOSE_PROJECT_NAME)" = "$PROJECT" ] \
    || needs_repair "COMPOSE_PROJECT_NAME in $dir/.env is not $PROJECT."
  render_pin_compose "$pinned"
  check_images "$dir/.env" "$dir/docker-compose.yml" "$pinned"
}

# env_from SRC: installs an .env and keeps the values that belong to this computer and install. The
# override file can have another name than in SRC or be missing, and plain "docker compose" reads COMPOSE_FILE.
env_from() {
  local uid gid have was files
  uid="$(read_env_value "$INSTALL_DIR/.env" UID)"
  gid="$(read_env_value "$INSTALL_DIR/.env" GID)"
  have="$(override_file)" was="$(read_env_value "$1" COMPOSE_FILE)"
  # Every entry is read together with the separator before it, so the other ones stay as they are.
  files="$(printf '%s' "$was" | awk -v have="${have##*/}" '{
    left = ":" $0
    while (match(left, /^[;:][^;:]*/)) {
      entry = substr(left, 2, RLENGTH - 1); mark = substr(left, 1, 1); left = substr(left, RLENGTH + 1)
      if (entry ~ /^docker-compose[.]override[.]ya?ml$/) { if (have == "") continue; entry = have }
      out = out mark entry
    }
    print substr(out, 2) }')"
  {
    printf '%s\n' "COMPOSE_PROJECT_NAME=$PROJECT" "UID=${uid:-$(id -u)}" "GID=${gid:-$(id -g)}"
    [ "$files" = "$was" ] || printf '%s\n' "COMPOSE_FILE=$files"
  } | set_env_values "$1" "$INSTALL_DIR/.env"
}

# A missing .env comes from STAGE. The project name is corrected.
repair_env() {
  local dir="$INSTALL_DIR"
  if [ ! -f "$dir/.env" ]; then
    [ -n "$STAGE" ] || needs_repair "$dir/.env is missing." archive
    env_from "$STAGE/env"
    log_info "Took .env from the backup."
  elif [ "$(read_env_value "$dir/.env" COMPOSE_PROJECT_NAME)" != "$PROJECT" ]; then
    env_from "$dir/.env"
    log_info "Corrected COMPOSE_PROJECT_NAME in .env."
  fi
  chmod 600 "$dir/.env"
}

# repair --from: the backup must hold the keys of the data that is installed now.
check_repair_source() {
  read_note
  [ "$ARCHIVE_SHA" != "$NOTE_SHA" ] || return 0
  if archive_ok "$NOTE_PATH" "$NOTE_SHA"; then
    die "$1 is not the last backup of this install, so its keys may not fit the data. Nothing was changed. Use this one: $NOTE_PATH"
  fi
  [ "$1" != "$NOTE_PATH" ] || die "$1 was changed after it was recorded, so its keys may not fit the data. Nothing was changed. Put the original back, or use another backup of this data."
  log_info "Warning: the last recorded backup is gone, so it cannot be checked that the keys in $1 fit the data."
}

# Makes the installed files complete again. Changes no data and starts nothing.
repair_files() {
  local dir="$INSTALL_DIR" f image id aside pin=""
  # Both files are found before one of them is written.
  [ -f "$dir/.env" ] || [ -n "$STAGE" ] || needs_repair "$dir/.env is missing." archive
  if [ -z "$(pin_id "$dir/pin.env")" ]; then
    # The right pin is the one of the LibreChat image that this install already uses.
    id="$(container_ids -a api)" || die "Could not ask Docker about the LibreChat container."
    [ -n "$id" ] || die "pin.env is missing or damaged, and no LibreChat container shows which version the data belongs to. Nothing was changed. Put your own copy of pin.env back into $dir."
    image="$(docker inspect --format '{{.Config.Image}}' "$id")"
    printf '%s\n' "$DEFAULT_PIN_ENV" > "$WORK/default.pin.env"
    for f in "${STAGE:-$WORK}/pin.env" "$dir/pin.previous.env" "$WORK/default.pin.env"; do
      if [ -n "$(pin_id "$f")" ] && [ "$(read_env_value "$f" IMAGE_API)" = "$image" ]; then pin="$f"; break; fi
    done
    [ -n "$pin" ] || die "No matching pin.env was found (LibreChat image in use: $image). Nothing was changed. Use a backup of that version with --from."
  fi
  repair_env
  if [ -n "$pin" ]; then
    put_file "$pin" "$dir/pin.env"
    log_info "Took pin.env for LibreChat $(read_env_value "$pin" RELEASE_VERSION)."
  fi
  load_pin "$dir/pin.env"

  f="$dir/docker-compose.yml"
  if [ ! -f "$f" ] || [ "$(sha256_file "$f")" != "$COMPOSE_SHA256" ]; then
    fetch_verified_file docker-compose.yml "$COMPOSE_SHA256" "$WORK/docker-compose.yml"
    if [ -f "$f" ]; then
      aside="$f.edited-$(timestamp)"
      mv "$f" "$aside"
      log_info "Your changed docker-compose.yml was kept as $aside"
      log_info "Put your own settings in docker-compose.override.yml instead."
    fi
    put_file "$WORK/docker-compose.yml" "$f"
    log_info "Installed the original docker-compose.yml of LibreChat $RELEASE_VERSION."
  fi
  check_files
}

ensure_data_dirs() {
  mkdir -p "$INSTALL_DIR/images" "$INSTALL_DIR/uploads" "$INSTALL_DIR/logs" "$INSTALL_DIR/skill" "$INSTALL_DIR/backups"
  if [ "$(detect_os)" = "Linux" ]; then mkdir -p "$INSTALL_DIR/data-node" "$INSTALL_DIR/meili_data_v1.35.1"; fi
}

# ---------------------------------------------------------------- checks before a backup or restore

# Names the override file that is there, because a second one could win over it.
say_bundled() {
  local file
  file="$(override_file)"
  file="${file##*/}"
  log_info "For the bundled one, open ${file:-docker-compose.override.yml} in $INSTALL_DIR. Under environment of the service api, set MONGO_URI to mongodb://mongodb:27017/LibreChat (an env_file is not enough), and take out extra_hosts for mongodb. If that is not enough, move the file away."
}

# One message for every case. It never shows the address or what Compose said: both can hold a password.
refuse_database() {
  log_err "It is not certain that LibreChat uses the bundled MongoDB, and only that one can be saved and replaced here. No data was changed."
  log_info "An external database needs its own backup."
  say_bundled
  log_info "If you used --use-backup-override, the file in the backup counts. Leave out that option."
  # With unfinished work the exit handler names the next command.
  [ "$JOURNAL_LIVE" -eq 0 ] || exit 1
  log_info "Then start LibreChat with the new settings and run your command again. To start it, run:"
  log_info "  $(cmd_line start)"
  exit 1
}

# Reads the lines "URI MONGO_URI=<address>" and "HOST <name>=<address>" of the service api. True only for
# one address with one host, the bundled MongoDB, and when no HOST line leads that name somewhere else.
is_bundled() {
  awk '
    /^$/ { next }
    /^HOST / { sub(/^HOST ["\047]?/, ""); sub(/[=:].*/, ""); moved[tolower($0)] = 1; next }
    /^URI MONGO_URI=mongodb:\/\/([^\/?@]*@)?(chat-)?mongodb(:27017)?([\/?][^@]*)?$/ {
      found++; sub(/^URI MONGO_URI=mongodb:\/\/([^\/?@]*@)?/, ""); sub(/[:\/?].*/, ""); host = $0; next
    }
    { bad = 1 }
    END { exit !(found == 1 && !bad && !(host in moved)) }'
}

# What is about to be saved: the settings that the LibreChat container really has, also when it is stopped.
check_container() {
  local ids id
  ids="$(container_ids -a api)" || die "Could not ask Docker for the LibreChat container. Nothing was changed."
  for id in $ids; do
    docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "MONGO_URI"}}URI {{println .}}{{end}}{{end}}{{range .HostConfig.ExtraHosts}}HOST {{println .}}{{end}}' \
      "$id" 2>/dev/null | is_bundled || refuse_database
  done
}

# started_bundled VERSION DATA: false, with a warning, when the started LibreChat may use another database. This is
# no refusal: the work is done, and only a start brings new settings into use.
started_bundled() {
  if (check_container) >/dev/null 2>&1; then return 0; fi
  log_info "Warning: LibreChat $1 is running, but it may use another database. $2 is in the bundled MongoDB."
  log_info "If you want the other one, it needs its own backup."
  say_bundled
  log_info "Then start LibreChat with the new settings. To start it, run:"
  log_info "  $(cmd_line start)"
  return 1
}

# check_settings FOLDER ENV BASE PIN OVERRIDE [more -f]: what will run, as Compose itself resolves these
# files in this folder. The output holds every key, so it only goes through this pipe.
check_settings() {
  local dir="$1"
  shift
  compose_with "$@" --project-directory "$dir" config 2>/dev/null | awk '
    /^[^ ]/ { top = $0 }
    /^  [^ ]/ { service = $0 }
    /^    [^ -]/ { key = $0; next }
    top != "services:" || service != "  api:" { next }
    key == "    environment:" && sub(/^      MONGO_URI: /, "") { print "URI MONGO_URI=" $0 }
    key == "    extra_hosts:" && sub(/^ +(- )?/, "") { print "HOST " $0 }' | is_bundled || refuse_database
}

# check_next FOLDER ENV BASE PIN OVERRIDE: the same for files that are not in place yet. One more env_file is
# read last, so only "environment" can name the database: an import can replace what every other env_file holds.
check_next() {
  local name="unknown.env"
  [ "$1" != "$INSTALL_DIR" ] || name="${WORK##*/}/$name"
  printf 'MONGO_URI=unknown\n' > "$1/$name"
  printf 'services:\n  api:\n    env_file:\n      - %s\n' "$name" > "$WORK/next.yml"
  check_settings "$@" -f "$WORK/next.yml"
}

# check_restored OVERRIDE: what will run after the import of STAGE.
check_restored() {
  local dir="$INSTALL_DIR" apart
  [ -f "$dir/.env" ] || dir="$STAGE"
  set -- "$dir" "$STAGE/.env" "$STAGE/docker-compose.yml" "$STAGE/docker-compose.pin.yml" "$1"
  check_next "$@"
  apart="$(find_apart "$@")"
  case "$apart" in
    '') ;;
    '?') caution "Warning: it is not known whether this restore puts back images and uploads. If your settings name other folders for them, put those back yourself." \
      "Images and uploads may not come back. If you keep them in other folders, put those back yourself." ;;
    *) caution "Warning: this restore does not put back $apart. Your settings keep them outside $INSTALL_DIR. Put them back yourself." \
      "Not put back: $apart. You keep them in another place, so put them back yourself." ;;
  esac
}

# find_apart FOLDER ENV BASE PIN OVERRIDE: prints which of images and uploads LibreChat does not keep in this
# install, as Compose resolves these files in FOLDER, or "?" when that is not known. A service of our own shows
# how Compose writes the right folders. The output holds every key, so it only goes through this pipe.
find_apart() {
  local dir="$1" facts name rest place found=""
  shift
  printf 'services:\n  librechat-folders:\n    image: none\n    volumes:\n      - ./images:/app/client/public/images\n      - ./uploads:/app/uploads\n' > "$WORK/folders.yml"
  facts="$(compose_with "$@" -f "$WORK/folders.yml" --project-directory "$dir" config 2>/dev/null | awk '
    function plain(s, rest) {
      if (s ~ /^\047/) { s = substr(s, 2, length(s) - 2); gsub(/\047\047/, "\047", s) }
      else if (s ~ /^"/) {
        s = substr(s, 2, length(s) - 2); rest = s; gsub(/\\["\\]/, "", rest)
        if (rest ~ /\\/) return "?"
        gsub(/\\"/, "\"", s); gsub(/\\\\/, "\\", s)
      }
      gsub(/\$\$/, "$", s)
      return s
    }
    /^[^ ]/ { top = $0 }
    /^  [^ ]/ { service = $0 }
    /^    [^ -]/ { key = $0; next }
    top != "services:" || key != "    volumes:" { next }
    /^      - / { source = ""; sub(/^      - /, "        ") }
    sub(/^        source: /, "") { source = $0; next }
    sub(/^        target: /, "") {
      $0 = plain($0)
      if (service == "  api:" && !/^\//) print "?"
      sub(/\/+$/, "")
      if (service == "  librechat-folders:") right[$0] = source
      else if (service == "  api:") { target[++count] = $0; from[count] = source }
    }
    END {
      path["images"] = "/app/client/public/images"; path["uploads"] = "/app/uploads"
      for (name in path) {
        mounted = 0
        if (right[path[name]] == "") print "?"
        for (i = 1; i <= count; i++) {
          if (index(target[i] "/", path[name] "/") != 1) continue
          rest = substr(target[i], length(path[name]) + 1)
          if (rest == "") mounted = 1
          if (rest != "" || from[i] != right[path[name]]) print name "|" rest "|" plain(from[i])
        }
        if (!mounted) print name "||"
      }
    }')" || facts="?"
  while IFS='|' read -r name rest place; do
    case "$name:$place" in
      :*) ;;
      '?':*|*:'?') printf '?'; return 0 ;;
      # The same folder can be written in another way, or reached through a link.
      *:/*) [ "$place" = "$dir/$name$rest" ] || [ "$place" = "$INSTALL_DIR/$name$rest" ] || [ "$place" -ef "$INSTALL_DIR/$name$rest" ] || found="$found $name" ;;
      *) found="$found $name" ;;
    esac
  done <<<"$facts"
  case "$found" in *images*uploads*|*uploads*images*) printf 'images and uploads' ;; *images*) printf images ;; *uploads*) printf uploads ;; esac
}

# space_for DIR MB
space_for() {
  local free need="$2" min="${LIBRECHAT_BACKUP_MIN_FREE_MB:-512}"
  [ "$need" -ge "$min" ] || need="$min"
  free="$(free_disk_mb "$1")"
  if [ -n "$free" ] && [ "$free" -lt "$need" ]; then
    die "Not enough free disk space in $1 (${free} MB free, at least ${need} MB needed)."
  fi
}

backup_mb() {
  printf '%s' $((($(dir_size_mb "$INSTALL_DIR/images") + $(dir_size_mb "$INSTALL_DIR/uploads") + $(dir_size_mb "$INSTALL_DIR/data-node")) * 2 + 64))
}

# Everything that would make a backup impossible, found before anything is stopped.
check_savable() {
  local odd
  check_files
  check_container
  check_settings "$INSTALL_DIR" "$INSTALL_DIR/.env" "$INSTALL_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.pin.yml" "$(override_file)"
  odd="$(find "$INSTALL_DIR/images/" "$INSTALL_DIR/uploads/" \( ! -type f ! -type d \) -o \( -type f -links +1 \) 2>/dev/null || true)"
  [ -z "$odd" ] || die "Links and special files cannot be backed up. Nothing was changed. Replace this one with a plain file: ${odd%%"$NL"*}"
  APART="$(find_apart "$INSTALL_DIR" "$INSTALL_DIR/.env" "$INSTALL_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.pin.yml" "$(override_file)")"
  case "$APART" in
    '') ;;
    '?') caution "Warning: it is not known whether images and uploads will be in the backup. If your settings name other folders for them, save those separately." \
      "Images and uploads may not be in the backup. If you keep them in other folders, save those yourself." ;;
    *) caution "Warning: $APART will not be in the backup. Your settings keep them outside $INSTALL_DIR. Save them separately." \
      "Not in the backup: $APART. You keep them in another place, so save them yourself." ;;
  esac
}

# Names running services from the user's own override. They are never stopped here.
confirm_extra() {
  local line
  refuse_foreign_runs
  query_running
  [ -n "$EXTRA" ] || return 0
  caution "Warning: these services come from your own override file and keep running: $EXTRA" "Your own services keep running: $EXTRA"
  brief "If one of them writes to LibreChat's databases or folders now, that data can be lost or the copy can be mixed." \
    "If one of them writes to LibreChat's data now, that data can be lost or the copy can be mixed."
  [ "$YES" != "1" ] || return 0
  can_ask || die "Stop these services first, or add --yes to go on. Nothing was changed."
  if ! is_plain; then
    line="$UI_STEP"
    step_end
    if ui_ask "Go on?" "Go on" "Cancel"; then YES=1; else CANCELLED=1; die "Cancelled. Nothing was changed."; fi
    step "$line"
    return 0
  fi
  ask_line 'Go on? [y/N] '
  case "$REPLY" in y|Y|yes|YES) YES=1 ;; *) die "Cancelled. Nothing was changed." ;; esac
}

# Anything of this install that a restore would replace. A Docker error is never "empty".
target_has_data() {
  local out d
  out="$(project_ps -aq)" || die "Could not ask Docker for the containers of this install. Nothing was changed."
  [ -z "$out" ] || return 0
  out="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")" \
    || die "Could not ask Docker for the volumes of this install. Nothing was changed."
  [ -z "$out" ] || return 0
  for d in data-node images uploads; do
    [ -e "$INSTALL_DIR/$d" ] || continue
    out="$(find "$INSTALL_DIR/$d/" -mindepth 1 -maxdepth 1 2>&1)" || return 0
    [ -z "$out" ] || return 0
  done
  return 1
}

# ---------------------------------------------------------------- archives

safe_paths() {
  tar -tzf "$1" 2>/dev/null | awk '/^\// || /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad }'
}

plain_files_only() {
  local types
  types="$(tar -tvzf "$1" 2>/dev/null | cut -c1 | sort -u | tr -d '\n')" || return 1
  case "$types" in *[!d-]*) return 1 ;; esac
}

# open_archive FILE [SHA256]: unpacks into STAGE and accepts only a complete archive.
open_archive() {
  local archive="$1" want="${2:-}" pair rel hash f listed="manifest.env"
  local bad="The backup archive is not complete or was changed. Nothing was changed on this install. Archive: $archive. Reason:"
  [ -f "$archive" ] || die "Backup archive not found: $archive"
  ARCHIVE_SHA="$(sha256_file "$archive")"
  if [ -n "$want" ] && [ "$ARCHIVE_SHA" != "$want" ]; then die "$bad it is not the file that was recorded."; fi
  STAGE="$(mktemp -d "$WORK/stage.XXXXXX")"
  { safe_paths "$archive" && plain_files_only "$archive"; } || die "$bad it cannot be read, or it holds links or unsafe paths."
  tar -xzf "$archive" -C "$STAGE" --no-same-owner --no-same-permissions 2>/dev/null || die "$bad it could not be unpacked. Check the free disk space."

  [ "$(read_env_value "$STAGE/manifest.env" BACKUP_SCHEMA)" = "1" ] || die "$bad its manifest is missing or from another version."
  for pair in $ARCHIVE_FILES $ARCHIVE_OPTIONAL; do
    rel="${pair#*:}"
    hash="$(read_env_value "$STAGE/manifest.env" "SHA256_${pair%%:*}")"
    if [ -z "$hash" ] && [ ! -e "$STAGE/$rel" ] && list_contains "$ARCHIVE_OPTIONAL" "$pair"; then continue; fi
    { [ -f "$STAGE/$rel" ] && [ "$(sha256_file "$STAGE/$rel")" = "$hash" ]; } || die "$bad $rel does not match the manifest."
    listed="$listed $rel"
  done
  for f in "$STAGE"/* "$STAGE"/.[!.]* "$STAGE"/..?*; do
    [ -e "$f" ] || continue
    case "${f##*/}" in *[!A-Za-z0-9._-]*) die "$bad it holds a file that is not in the manifest." ;; esac
    list_contains "$listed" "${f##*/}" || die "$bad it holds a file that is not in the manifest: ${f##*/}"
  done
  for f in images uploads librechat-data; do safe_paths "$STAGE/$f.tar.gz" || die "$bad $f.tar.gz cannot be read or has unsafe paths."; done
  for f in images uploads librechat-data; do plain_files_only "$STAGE/$f.tar.gz" || die "$bad $f.tar.gz holds links or special files."; done
  for f in mongodb.archive.gz vectordb.sql.gz; do
    { gzip -t "$STAGE/$f" && [ "$(gzip -dc "$STAGE/$f" | head -c 1 | wc -c)" -gt 0 ]; } 2>/dev/null || die "$bad $f is damaged or empty."
  done

  load_pin "$STAGE/pin.env"
  [ "$(sha256_file "$STAGE/docker-compose.yml")" = "$COMPOSE_SHA256" ] || die "$bad docker-compose.yml does not match pin.env."
  check_docker_ready "$MIN_COMPOSE_VERSION"
  cp "$STAGE/env" "$STAGE/.env"
  render_pin_compose "$STAGE/docker-compose.pin.yml"
  check_images "$STAGE/.env" "$STAGE/docker-compose.yml" "$STAGE/docker-compose.pin.yml"
}

# make_archive DEST: after pause_writers. DEST appears only when the finished archive has been
# unpacked and checked, and no writer was started meanwhile. Sets ARCHIVE_SHA.
make_archive() {
  local dest="$1" payload pair rel keep_stage="$STAGE"
  mkdir -p "$(dirname "$dest")"
  [ ! -e "$dest" ] || die "The file already exists and was not replaced: $dest"
  new_work "$(dirname "$dest")"
  payload="$WORK/payload"
  mkdir "$payload"
  load_pin "$INSTALL_DIR/pin.env"

  detail "Saving MongoDB..."
  compose exec -T mongodb mongodump --archive --gzip > "$payload/mongodb.archive.gz" 2> "$WORK/mongodump.log" \
    || { tail -n 20 "$WORK/mongodump.log" >&2; cause_output; die "Saving MongoDB failed."; }
  detail "Saving pgvector..."
  # shellcheck disable=SC2016
  compose exec -T vectordb sh -c 'pg_dump -U "${POSTGRES_USER:-myuser}" -d "${POSTGRES_DB:-mydatabase}" --clean --if-exists --no-owner --no-privileges' \
    | gzip -c > "$payload/vectordb.sql.gz" || die "Saving pgvector failed."
  detail "Saving files..."
  run_job 'tar -C /app/data -czf - .' > "$payload/librechat-data.tar.gz" \
    || die "Saving the librechat-data volume failed."
  mkdir -p "$INSTALL_DIR/images" "$INSTALL_DIR/uploads"
  for rel in images uploads; do
    tar -C "$INSTALL_DIR/$rel" -czf "$payload/$rel.tar.gz" . || die "Saving $rel failed."
  done
  cp "$INSTALL_DIR/.env" "$payload/env"
  cp "$INSTALL_DIR/pin.env" "$INSTALL_DIR/docker-compose.yml" "$payload/"
  for pair in $ARCHIVE_OPTIONAL; do
    rel="${pair#*:}"
    [ ! -f "$INSTALL_DIR/$rel" ] || cp "$INSTALL_DIR/$rel" "$payload/$rel"
  done
  {
    printf '%s\n' BACKUP_SCHEMA=1 "CREATED_AT=$(timestamp)" "RELEASE_VERSION=$RELEASE_VERSION" "RELEASE_COMMIT=$RELEASE_COMMIT"
    for pair in $ARCHIVE_FILES $ARCHIVE_OPTIONAL; do
      rel="${pair#*:}"
      [ ! -f "$payload/$rel" ] || printf 'SHA256_%s=%s\n' "${pair%%:*}" "$(sha256_file "$payload/$rel")"
    done
  } > "$payload/manifest.env"
  tar -C "$payload" -czf "$WORK/archive.tar.gz" . || die "Writing the archive failed. Check the free disk space."
  rm -rf "$payload"

  detail "Checking the archive..."
  open_archive "$WORK/archive.tar.gz"
  rm -rf "$STAGE"
  flush_path "$WORK/archive.tar.gz"
  check_paused
  mv "$WORK/archive.tar.gz" "$dest"
  flush_path "$(dirname "$dest")"
  rm -rf "$WORK"
  STAGE="$keep_stage" WORK="$SPOOL"
  note_archive "$dest" "$ARCHIVE_SHA"
  case "$APART" in
    '') detail "Archive is complete: $dest" ;;
    '?') detail "Archive is written and checked: $dest"; detail "It is not known whether images and uploads are in it. If your settings name other folders for them, save those separately." ;;
    *) detail "Archive is written and checked: $dest"; detail "Not in it: $APART. Save them separately." ;;
  esac
}

# The same behind the check mark of the new look.
say_apart() { case "$APART" in '') ;; '?') printf 'perhaps without images and uploads' ;; *) printf 'without %s' "$APART" ;; esac; }

# ---------------------------------------------------------------- one engine for restore and rollback

# safety_copy LABEL: stops the writers and saves the current data. Before an import the caller also
# removes the writers, so that nothing can write in between. Sets SAFE_PATH; changes no data.
safety_copy() {
  SAFE_PATH="$INSTALL_DIR/backups/$1-$(timestamp).tar.gz"
  detail "Saving a safety copy of the current data..."
  pause_writers
  make_archive "$SAFE_PATH"
  check_paused
}

# An install without data still has settings that a restore replaces. They are copied first, and
# nothing is started for it. Sets J_CONFIG_COPY.
copy_settings() {
  local dir f
  dir="$INSTALL_DIR/backups/settings-$(timestamp)"
  for f in .env pin.env docker-compose.yml docker-compose.override.yml docker-compose.override.yaml librechat.yaml; do
    [ -f "$INSTALL_DIR/$f" ] || continue
    { mkdir -p "$dir" && put_file "$INSTALL_DIR/$f" "$dir/$f" && cmp -s "$INSTALL_DIR/$f" "$dir/$f" && flush_path "$dir/$f"; } \
      || die "Could not copy $f to $dir. Nothing was changed."
    J_CONFIG_COPY="$dir"
  done
  [ -z "$J_CONFIG_COPY" ] || log_info "Copy of your settings from before: $J_CONFIG_COPY"
}

# import_archive: replaces configuration and data with STAGE. The journal is in an import phase and
# the writers do not exist, so doing it again from the same archive is harmless.
import_archive() {
  local phase="import" base="$INSTALL_DIR/docker-compose.yml" ids d
  [ "$J_OP" != "update" ] || phase="rollback_import"
  TOUCHED=2
  refuse_foreign_runs
  enter "$phase" config
  [ ! -f "$base" ] || mv -f "$base" "$base.next" || die "Could not move $base."
  # shellcheck disable=SC2086
  ids="$(container_ids -a $APP_SERVICES)" || die "Could not ask Docker for the LibreChat containers."
  if [ -n "$ids" ]; then
    log_err "LibreChat was started by hand during the unfinished work. Going on would lose what it wrote since then, so nothing was changed now."
    log_info "If you need that data, open LibreChat and export it first. Then, or if you do not need it, run:"
    log_info "  docker rm -f $(printf '%s' "$ids" | tr '\n' ' ')"
    exit 1
  fi
  # Ends what a killed command may have left running, for example a mongorestore.
  # shellcheck disable=SC2086
  stop_services $APP_SERVICES $DB_SERVICES || die "Could not stop the databases."
  end_jobs || die "Could not end a container of an earlier command."

  detail "Replacing the configuration..."
  load_pin "$STAGE/pin.env"
  # Before .env, which names the override file.
  if [ "$J_BACKUP_OVERRIDE" = "1" ]; then
    for d in docker-compose.override.yml docker-compose.override.yaml; do
      if [ -f "$STAGE/$d" ]; then put_file "$STAGE/$d" "$INSTALL_DIR/$d"; else rm -f "$INSTALL_DIR/$d"; fi
    done
  fi
  env_from "$STAGE/env"
  note_archive "$J_BACKUP_PATH" "$J_BACKUP_SHA256"
  put_file "$STAGE/pin.env" "$INSTALL_DIR/pin.env"
  put_file "$STAGE/docker-compose.yml" "$base.next"
  render_pin_compose "$INSTALL_DIR/docker-compose.pin.yml"
  if [ -f "$STAGE/librechat.yaml" ]; then
    put_file "$STAGE/librechat.yaml" "$INSTALL_DIR/librechat.yaml"
  elif [ "$J_EMPTY_TARGET" != "1" ]; then
    rm -f "$INSTALL_DIR/librechat.yaml"
  fi
  ensure_data_dirs
  # shellcheck disable=SC2086
  compose up -d $DB_SERVICES >/dev/null || die "The databases did not start."
  wait_for_databases

  enter "$phase" mongodb
  detail "Replacing MongoDB..."
  compose exec -T mongodb mongosh --quiet --eval '
    const names = () => db.getMongo().getDBNames().filter((n) => !["admin", "config", "local"].includes(n));
    names().forEach((n) => db.getSiblingDB(n).dropDatabase());
    if (names().length > 0) { throw new Error("a database could not be removed"); }' >/dev/null \
    || die "MongoDB could not be emptied."
  compose exec -T mongodb mongorestore --quiet --drop --archive --gzip < "$STAGE/mongodb.archive.gz" || die "The MongoDB import failed."
  # The search index is not in the archive. This makes LibreChat build it again for the restored chats.
  compose exec -T mongodb mongosh --quiet --eval '
    db.getMongo().getDBNames().filter((n) => !["admin", "config", "local"].includes(n)).forEach((n) =>
      ["messages", "conversations"].forEach((c) => db.getSiblingDB(n).getCollection(c)
        .updateMany({ _meiliIndex: true }, { $set: { _meiliIndex: false, _meiliIndexAttempted: true } })));' >/dev/null \
    || die "The search index could not be reset."

  enter "$phase" pgvector
  detail "Replacing pgvector..."
  # One transaction: either the old content or the complete new content.
  # shellcheck disable=SC2016
  { empty_postgres_sql && gzip -dc "$STAGE/vectordb.sql.gz"; } \
    | compose exec -T vectordb sh -c 'psql -q -v ON_ERROR_STOP=1 --single-transaction -U "${POSTGRES_USER:-myuser}" -d "${POSTGRES_DB:-mydatabase}"' >/dev/null \
    || die "The pgvector import failed."

  enter "$phase" volume
  detail "Replacing files..."
  # The archive brings the content, not who may read or run it. The volume itself keeps its mode.
  # shellcheck disable=SC2016
  run_job 'm=$(stat -c %a /app/data 2>/dev/null || stat -f %Lp /app/data) && find /app/data -mindepth 1 -delete && tar -C /app/data -xzf - || exit 1
    chmod "$m" /app/data 2>/dev/null
    find /app/data -mindepth 1 -maxdepth 1 -exec chmod -R u+rwX {} + && find /app/data -mindepth 1 -type d -exec chmod 00755 {} + &&
    find /app/data -type f -exec chmod 644 {} + && sync' < "$STAGE/librechat-data.tar.gz" \
    || die "The librechat-data import failed."

  enter "$phase" files
  for d in images uploads; do
    mkdir -p "$STAGE/$d" "$INSTALL_DIR/$d"
    tar -xzf "$STAGE/$d.tar.gz" -C "$STAGE/$d" --no-same-owner --no-same-permissions || die "Unpacking $d failed. Check the free disk space."
    { chmod -R u+rwX "$STAGE/$d" && find "$STAGE/$d" -type d -exec chmod 00755 {} + && find "$STAGE/$d" -type f -exec chmod 644 {} +; } \
      || die "Setting the permissions of $d failed."
    find "$INSTALL_DIR/$d/" -mindepth 1 -delete || die "$INSTALL_DIR/$d could not be emptied."
    find "$STAGE/$d/" -mindepth 1 -maxdepth 1 -exec mv {} "$INSTALL_DIR/$d/" \; || die "Moving $d into place failed."
    [ -z "$(find "$STAGE/$d/" -mindepth 1 -maxdepth 1)" ] || die "Moving $d into place failed."
  done
  chmod 700 "$INSTALL_DIR"
  enter "${phase%import}start"
}

empty_postgres_sql() {
  cat <<'SQL'
DO $$ DECLARE s text; BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' LOOP
    EXECUTE format('DROP SCHEMA %I CASCADE', s);
  END LOOP;
END $$;
CREATE SCHEMA public;
ALTER SCHEMA public OWNER TO pg_database_owner;
COMMENT ON SCHEMA public IS 'standard public schema';
GRANT USAGE ON SCHEMA public TO PUBLIC;
SQL
}

# data_back [EXCEPT]
data_back() {
  if [ "$J_OP" = update ]; then printf 'Your data is as it was before the update'; else printf 'The data from the backup is back'; fi
  printf '%s.' "${1:+, except $1}"
}

# The import is complete: only start and check, never import.
start_imported() {
  local version="$J_TARGET_VERSION" pin="$J_TARGET_PIN" apart
  if [ "$J_OP" = "update" ]; then version="$J_FROM_VERSION" pin="$J_FROM_PIN"; fi
  # In an update the step "Going back" is still open.
  [ "$J_OP" = update ] || step "Starting ${version#v}"
  detail "Starting LibreChat $version..."
  if ! start_and_check "$pin"; then
    step_bad "${version#v} did not start"
    show_failure_hint
    die "The data of LibreChat $version is in place, but LibreChat is not confirmed as running."
  fi
  drop_old_files
  journal_clear
  if [ "$J_OP" = update ]; then
    step_ok "Running ${version#v} again"
    blank
  else
    step_ok "Running ${version#v}"
    address "http://localhost:$(get_port)"
  fi
  if started_bundled "$version" "The data from $J_BACKUP_PATH"; then
    apart="$(find_apart "$INSTALL_DIR" "$INSTALL_DIR/.env" "$INSTALL_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.pin.yml" "$(override_file)")"
    case "$apart" in
      '') brief "LibreChat $version is running with the data from $J_BACKUP_PATH" "$(data_back)" ;;
      '?') brief "LibreChat $version is running with the data from $J_BACKUP_PATH, but it is not known whether it uses the images and uploads from there" \
        "$(data_back) It is not known whether that includes images and uploads." ;;
      *) brief "LibreChat $version is running with the data from $J_BACKUP_PATH, but without $apart: your settings keep them in another place" \
        "$(data_back "$apart") You keep them in another place." ;;
    esac
  fi
  if say_safety; then
    detail "To bring that data back, run:"
    detail "  $(restore_line "$J_SAFETY_BACKUP" "$([ "$J_FROM_VERSION" = "$J_TARGET_VERSION" ] || printf 1)" "$J_BACKUP_OVERRIDE")"
  fi
}

drop_old_files() {
  rm -f "$INSTALL_DIR/pin.previous.env" "$INSTALL_DIR/docker-compose.previous.yml" \
    "$INSTALL_DIR/pin.env.next" "$INSTALL_DIR/docker-compose.yml.next" "$INSTALL_DIR/docker-compose.pin.yml.next"
}

# Before an import goes on: the recorded safety copy must still be there and unchanged.
require_safety() {
  if [ "$J_EMPTY_TARGET" = "1" ] || [ "$WITHOUT_SAFETY" -eq 1 ] || safety_ok; then return 0; fi
  log_err "The safety copy is missing or damaged, so nothing was changed. It must be at: $J_SAFETY_BACKUP"
  log_info "Put the file back. Only if it is lost for good, continue without it. To do that, run:"
  log_info "  $(restore_line "$J_BACKUP_PATH" 1 "$J_BACKUP_OVERRIDE" --without-safety-copy)"
  JOURNAL_LIVE=0
  exit 1
}

# ---------------------------------------------------------------- resume

# resume CALLER [ARCHIVE]: what each command does with unfinished work (see the table above).
# Returns when the caller may do its own work. For restore it sets RESTORE_MODE:
#   new     a restore of its own, with its question and safety copy
#   import  go on importing; the first safety copy stays recorded
#   start   the import of this archive is complete, only start and check
RESTORE_MODE="new"
resume() {
  local caller="$1" archive="${2:-}" rc=0
  journal_read || rc=$?
  case "$rc" in 1) return 0 ;; 2) unknown_journal; exit 1 ;; esac
  case "$J_TIMEOUT" in ''|180) ;; *) [ "$TIMEOUT" != "180" ] || TIMEOUT="$J_TIMEOUT" ;; esac
  case "$J_OP:$J_PHASE" in
    backup:dump|restore:save|update:pull|update:backup)
      log_info "The last $J_OP was interrupted before anything was changed. Putting the services back first..."
      go_back || { explain_journal; exit 1; }
      return 0
      ;;
  esac
  JOURNAL_LIVE=1
  case "$J_PHASE" in *start) release_compose ;; esac
  case "$caller:$J_OP:$J_PHASE" in
    update:update:switch) back_to_old_version; explained; exit 1 ;;
    update:update:start|update:update:rollback_save)
      title "$J_TARGET_VERSION" "$J_FROM_VERSION"
      brief "The update to $J_TARGET_VERSION was interrupted while the new version was starting. Checking that version first..." "The last update was interrupted while ${J_TARGET_VERSION#v} was starting."
      step "Starting ${J_TARGET_VERSION#v}"
      if start_and_check "$J_TARGET_PIN"; then
        finish_update
        log_info "Everything written since then was kept."
        started_bundled "$J_TARGET_VERSION" "The data of this install" || true
        exit 0
      fi
      step_bad "${J_TARGET_VERSION#v} did not start"
      show_failure_hint
      roll_back
      exit 1
      ;;
    update:update:rollback_import)
      title "$J_TARGET_VERSION" "$J_FROM_VERSION"
      detail "Going on with the return to LibreChat $J_FROM_VERSION..."
      step "Going back to ${J_FROM_VERSION#v}"
      require_safety
      open_archive "$J_BACKUP_PATH" "$J_BACKUP_SHA256"
      check_restored "$(override_file)"
      import_archive
      start_imported
      explained
      exit 1
      ;;
    update:update:rollback_start)
      title "$J_TARGET_VERSION" "$J_FROM_VERSION"
      step "Going back to ${J_FROM_VERSION#v}"
      start_imported
      explained
      exit 1
      ;;
    restore:update:start|restore:update:rollback_save) RESTORE_MODE="new" ;;
    restore:restore:import|restore:update:rollback_import) RESTORE_MODE="import" ;;
    restore:restore:start|restore:update:rollback_start)
      if { [ ! -e "$archive" ] && [ "$archive" = "$J_BACKUP_PATH" ]; } || [ "$(sha256_file "$archive" 2>/dev/null)" = "$J_BACKUP_SHA256" ]; then
        RESTORE_MODE="start"
      else
        RESTORE_MODE="new"
      fi
      ;;
    *) die "An unfinished $J_OP has to be completed first." ;;
  esac
}

# The switch was interrupted. The new version never ran and the data is unchanged, so the complete
# old set of files goes back. Each file is taken from wherever it matches the recorded old pin.
back_to_old_version() {
  local f pin="" base=""
  title "$J_TARGET_VERSION" "$J_FROM_VERSION"
  brief "The update to $J_TARGET_VERSION was interrupted before the new version ran. Going back to $J_FROM_VERSION..." "The last update was interrupted before ${J_TARGET_VERSION#v} ran."
  step "Going back to ${J_FROM_VERSION#v}"
  for f in "$INSTALL_DIR/pin.env" "$INSTALL_DIR/pin.previous.env" archive; do
    if [ "$f" = "archive" ]; then old_files_from_backup pin.previous.env; f="$STAGE/pin.env"; fi
    if [ "$(pin_id "$f")" = "$J_FROM_PIN" ]; then pin="$f"; break; fi
  done
  [ -n "$pin" ] || die "The old pin.env was not found, not in the backup either. Nothing was started."
  cp "$pin" "$WORK/pin.env"
  load_pin "$WORK/pin.env"
  for f in "$INSTALL_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.previous.yml" archive; do
    if [ "$f" = "archive" ]; then old_files_from_backup docker-compose.previous.yml; f="$STAGE/docker-compose.yml"; fi
    if [ -f "$f" ] && [ "$(sha256_file "$f")" = "$COMPOSE_SHA256" ]; then base="$f"; break; fi
  done
  [ -n "$base" ] || die "The old docker-compose.yml was not found, not in the backup either. Nothing was started."
  [ -f "$INSTALL_DIR/.env" ] || old_files_from_backup .env
  repair_env
  load_pin "$WORK/pin.env"
  put_file "$WORK/pin.env" "$INSTALL_DIR/pin.env"
  render_pin_compose "$INSTALL_DIR/docker-compose.pin.yml"
  [ "$base" = "$INSTALL_DIR/docker-compose.yml" ] || put_file "$base" "$INSTALL_DIR/docker-compose.yml"
  check_files
  services_back || die "The files of LibreChat $J_FROM_VERSION are back, but its services did not start."
  if list_contains "$J_ORIG_RUNNING" api; then
    { images_match && wait_for_ready; } || die "The files of LibreChat $J_FROM_VERSION are back, but it is not confirmed as running."
    step_ok "Running ${J_FROM_VERSION#v} again"
    blank
    brief "LibreChat $J_FROM_VERSION is running again. Your data was not changed." "Your data was not changed."
  else
    step_ok "The files of ${J_FROM_VERSION#v} are back"
    blank
    brief "The files of LibreChat $J_FROM_VERSION are back. It was not running before the update and was not started." "Your data was not changed. LibreChat was not running before, so it was not started."
  fi
  drop_old_files
  journal_clear
  say_update_backup
  offer "Try the update again" "To try the update again, run: " "$(cmd_line update)"
}

old_files_from_backup() {
  [ -z "$STAGE" ] || return 0
  if ! archive_ok "$J_BACKUP_PATH" "$J_BACKUP_SHA256"; then
    die "Cannot go back to LibreChat $J_FROM_VERSION: $INSTALL_DIR/$1 is missing or changed, and the backup $J_BACKUP_PATH is missing or damaged. Nothing was started. Put one of them back."
  fi
  log_info "$1 is missing. Taking it from the backup made before the update."
  open_archive "$J_BACKUP_PATH" "$J_BACKUP_SHA256"
}

finish_update() {
  drop_old_files
  journal_clear
  detail "Updated LibreChat from $J_FROM_VERSION to $J_TARGET_VERSION."
  step_ok "Running ${J_TARGET_VERSION#v}"
  address "http://localhost:$(get_port)"
  say_update_backup
}

# The new version was started but is not ready. Its data is saved before the old data goes back.
roll_back() {
  local source=0
  detail "LibreChat $J_TARGET_VERSION is not ready. Going back to $J_FROM_VERSION..."
  step "Going back to ${J_FROM_VERSION#v}"
  if archive_ok "$J_BACKUP_PATH" "$J_BACKUP_SHA256"; then
    source=1
    open_archive "$J_BACKUP_PATH" "$J_BACKUP_SHA256"
  fi
  check_savable
  [ "$source" -eq 0 ] || check_restored "$(override_file)"
  space_for "$INSTALL_DIR/backups" "$(backup_mb)"
  YES=1
  confirm_extra
  enter rollback_save
  safety_copy "failed-update-$J_TARGET_VERSION"
  J_SAFETY_BACKUP="$SAFE_PATH" J_SAFETY_SHA256="$ARCHIVE_SHA"
  if [ "$source" -eq 0 ]; then
    keep_new_version
    return 0
  fi
  remove_writers || die "Could not remove the LibreChat containers. No data was changed."
  import_archive
  start_imported
}

# The backup from before the update is gone, so there is no way back to it. The installed files and
# the current data belong together and are saved: the update ends here, and every command works again.
keep_new_version() {
  local other
  drop_old_files
  journal_clear
  log_err "Cannot go back to LibreChat $J_FROM_VERSION: the backup from before the update is missing or damaged: $J_BACKUP_PATH"
  brief "LibreChat $J_TARGET_VERSION stays installed with all current data. It was not ready and is stopped now." \
    "${J_TARGET_VERSION#v} stays installed with all current data, and is stopped now."
  say_safety || true
  log_info "If you find the missing file, put it back and use: $(restore_line "$J_BACKUP_PATH" 1 "")"
  other="$(other_archive)"
  if [ -n "$other" ]; then
    offer "Try ${J_TARGET_VERSION#v} again" "To try the installed version with the current data again, use: " "$(cmd_line start)"
    log_info "Another backup was checked and is complete: LibreChat ${other%%"$NL"*}. Newer chats are only in the safety copy. To go back to it, run:"
    log_info "  $(restore_line "${other#*"$NL"}" 1 "")"
  else
    offer "Try ${J_TARGET_VERSION#v} again" "No other complete backup was found in $INSTALL_DIR/backups. To try the installed version with the current data again, run:" "$(cmd_line start)"
  fi
}

# Prints version and time, and the path, of the newest complete archive in the backup folder. Those
# of the version that did not become ready are left out.
other_archive() {
  local f
  for f in "$INSTALL_DIR"/backups/*.tar.gz; do printf '%s %s\n' "$(file_mtime "$f")" "$f"; done | sort -rn | cut -d' ' -f2- \
    | while IFS= read -r f; do
      if (
        open_archive "$f" >/dev/null 2>&1
        [ "$RELEASE_VERSION" != "$J_TARGET_VERSION" ] || exit 1
        printf '%s, made %s\n%s' "$RELEASE_VERSION" "$(read_env_value "$STAGE/manifest.env" CREATED_AT)" "$f"
      ); then break; fi
      rm -rf "$WORK"/stage.??????
    done || true
}

# ---------------------------------------------------------------- commands

require_arg() { [ "$#" -ge 2 ] || die "$1 needs a value."; }

set_timeout() {
  case "$1" in ''|*[!0-9]*|??????*) die "--timeout needs a number of seconds." ;; esac
  TIMEOUT="$((10#$1))"
}

is_headless() {
  if [ -n "${CI:-}${SSH_CONNECTION:-}${SSH_TTY:-}" ]; then return 0; fi
  [ "$(detect_os)" = "Linux" ] && [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]
}

open_url() {
  if is_headless; then return 0; fi
  if [ "$(detect_os)" = "Darwin" ]; then
    open "$1" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$1" >/dev/null 2>&1 || true
  fi
}

print_ready_guide() {
  local url="$1" env="$INSTALL_DIR/.env"
  log_info "$(cat <<EOF

LibreChat is ready at $url

Next steps:
1. Open $url and create your account now. The first account is the admin.
2. Close the sign-up afterwards, so that nobody else can create an account:
   set ALLOW_REGISTRATION=false in $env, then run:
     $(cmd_line stop)
     $(cmd_line start)
3. Sign in and add an API key for your provider (OpenAI, Anthropic, Google, or others) in the
   model menu, or add keys to $env and run the same two commands.

Useful commands:
  $(cmd_line status)    Show the version and the state of the services
  $(cmd_line logs)      Show recent logs (known secrets removed, check before sharing)
  $(cmd_line backup)    Save everything in one archive
  $(cmd_line restore)   Bring back an archive. $BACKUP_WARNING
  $(cmd_line update)    Update to a newer reviewed release
  $(cmd_line stop)      Stop LibreChat without deleting data
  $(cmd_line doctor)    Look for common problems
EOF
)"
}

# run_start OPEN GUIDE
run_start() {
  local url first=0
  check_files
  step "Starting"
  detail "Starting LibreChat $RELEASE_VERSION..."
  if ! start_and_check; then
    step_bad "LibreChat ${RELEASE_VERSION#v} did not start"
    show_failure_hint
    detail "Run $(cmd_line doctor) to look for common problems."
    exit 1
  fi
  url="http://localhost:$(get_port)"
  if is_plain; then
    [ "$1" -eq 0 ] || open_url "$url"
    if [ "$2" -eq 1 ]; then print_ready_guide "$url"; else log_info "LibreChat $RELEASE_VERSION is ready at $url"; fi
    return 0
  fi
  if [ "$2" -eq 1 ] && [ "$(signup_state "$(public_config)")" = open ] && [ "$(accounts)" = 0 ]; then first=1; fi
  step_ok "Running"
  address "$url"
  [ "$first" -eq 0 ] || hint "The first account you create is the admin."
  if [ "$2" -eq 0 ]; then
    [ "$1" -eq 0 ] || open_url "$url"
    return 0
  fi
  if [ "$1" -eq 1 ] && ! is_headless; then offer "Open LibreChat" "" "@open_ready"; fi
  LEAVE="Not now" BYE=1
}

open_ready() { open_url "http://localhost:$(get_port)"; }

cmd_start() {
  local browser=1
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --timeout) require_arg "$@"; set_timeout "$2"; shift 2 ;;
      --no-open) browser=0; shift ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      *) die "Unknown option for start: $1" ;;
    esac
  done
  ui_start start
  step "Checking"
  open_install
  resume start
  title "$(read_env_value "$INSTALL_DIR/pin.env" RELEASE_VERSION)"
  run_start "$browser" 0
}

only_dir_option() {
  local cmd="$1"
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      *) die "Unknown option for $cmd: $1" ;;
    esac
  done
}

cmd_stop() {
  local services left rc=0
  only_dir_option stop "$@"
  ui_start stop
  step "Stopping"
  open_install
  detail "Stopping LibreChat (all data is kept)..."
  # shellcheck disable=SC2086
  stop_services $APP_SERVICES || die "Could not stop LibreChat."
  # "start" also starts the services of the override file, so they belong to this install.
  services="$(compose --profile '*' config --services 2>/dev/null)" || services="$ALL_SERVICES"
  # shellcheck disable=SC2086
  { stop_services $services && end_jobs; } || die "Could not stop all services."
  left="$(project_ps --format '{{.Names}}')" || die "Could not ask Docker which services are running."
  detail "LibreChat is stopped."
  step_ok "Stopped"
  hint "All data is kept."
  [ -z "$left" ] || log_info "Not touched, because no Compose file of this install starts them: $(printf '%s' "$left" | tr '\n' ' ')"
  journal_read || rc=$?
  case "$rc:$J_OP:$J_PHASE" in
    1:*) ;;
    0:backup:dump|0:restore:save|0:update:pull|0:update:backup)
      # Nothing was changed, and the user wants everything stopped.
      drop_old_files
      journal_clear
      ;;
    *) show_journal ;;
  esac
}

# signup [open|closed]: whether the form for new accounts works. LibreChat reads .env only when its container is made,
# so a running one is made again, without the databases. Only its own answer counts as done.
cmd_signup() {
  local want="" value=false file id="" now="?" fixed refusal="" n config=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      open|closed) want="$1"; shift ;;
      --yes) YES=1; shift ;;
      --timeout) require_arg "$@"; set_timeout "$2"; shift 2 ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      *) die "Unknown option for signup: $1. Use open or closed." ;;
    esac
  done
  if [ -z "$want" ]; then show_signup; return; fi
  [ "$want" = closed ] || value=true

  ui_start signup
  step "Checking sign-up"
  open_install
  n=0
  journal_read || n=$?
  case "$n" in
    0) log_err "Sign-up was not changed, because other work is unfinished."; explain_journal; exit 1 ;;
    2) unknown_journal; exit 1 ;;
  esac
  check_files
  file="$INSTALL_DIR/.env"
  { [ ! -L "$file" ] && [ -O "$file" ]; } || die "$file is a link or belongs to another user. Nothing was changed. Set ALLOW_REGISTRATION=$value there yourself."
  id="$(container_ids api)" || die "Could not ask Docker about the LibreChat container. Nothing was changed."
  if [ -n "$id" ]; then config="$(public_config)" || config=""; now="$(signup_state "$config")"; fi
  if [ "$(signup_next ALLOW_REGISTRATION)" = "$want" ] && [ "$now" = "$want" ]; then say_signup "$want" "$config"; return 0; fi

  if [ "$want" = closed ] && [ "$now" != closed ] && ! has_ldap "$config"; then
    case "$(accounts)" in
      some) ;;
      0) ask_close "There is no account yet. With sign-up closed, nobody can create the first one." ;;
      *) ask_close "It is not known whether there is an account. Without one, nobody can sign in when sign-up is closed." ;;
    esac
  fi

  if [ -n "$id" ] && [ "$now" != "$want" ] && ! (images_match); then
    die "The running LibreChat is not the installed one, and a new start would change it. Sign-up was not changed."
  fi
  # The copies keep mode, owner and group. The owner can have taken away the right to write.
  { cp -p "$file" "$WORK/env.old" && cp -p "$file" "$WORK/env.next" && chmod u+w "$WORK/env.next" \
    && signup_env "$value" "$file" > "$WORK/env.next" && chmod "$(file_mode "$file")" "$WORK/env.next" \
    && [ "$(read_env_value "$WORK/env.next" ALLOW_REGISTRATION)" = "$value" ]; } || die "Could not write the new .env. Nothing was changed."

  flush_path "$WORK/env.next"
  SIGNUP_OLD="$WORK/env.old" SIGNUP_ID="$id"
  mv -f "$WORK/env.next" "$file" || { SIGNUP_OLD=""; die "Could not write the new .env. Nothing was changed."; }
  flush_path "$INSTALL_DIR"
  # Asked with the new file in its place, because an env_file can be this .env too.
  if ! fixed="$(signup_fixed ALLOW_REGISTRATION)"; then refusal="Docker Compose cannot read the settings. Nothing was changed."
  elif [ -n "$fixed" ] && [ "$(signup_word "${fixed#=}")" != "$want" ]; then
    fixed="$(override_file)"
    refusal="Your ${fixed##*/} sets ALLOW_REGISTRATION, and that wins over .env. Nothing was changed. $(signup_now "$now") Change it there."
  fi
  if [ -n "$refusal" ]; then signup_undo || exit 1; die "$refusal"; fi
  if [ -z "$id" ]; then
    SIGNUP_OLD=""
    detail "LibreChat is not running. Sign-up is $want from the next start."
    step_ok "Sign-up is $want from the next start"
    return 0
  fi
  if [ "$now" != "$want" ]; then
    TOUCHED=1
    if [ "$want" = open ]; then step "Opening sign-up"; else step "Closing sign-up"; fi
    detail "Starting LibreChat again with the new setting..."
    compose up -d --no-deps --force-recreate api || { cause "docker compose up failed." output; signup_failed; }
    wait_for_ready || signup_failed
    config="$(public_config)" || config=""
    now="$(signup_state "$config")"
    # The container is new and nothing wins over its .env, so "closed" is true now. The form stays hidden with "open".
    if [ "$now" = '?' ] && has_ldap "$config"; then now=closed; fi
    if [ "$now" = '?' ]; then cause "LibreChat did not say whether sign-up is $want."; signup_failed; fi
    if [ "$now" != "$want" ]; then
      log_err "Sign-up is still $now. Another setting decides this, not ALLOW_REGISTRATION in .env. That can be LDAP, for example."
      signup_back
      exit 1
    fi
  fi
  SIGNUP_OLD=""
  say_signup "$want" "$config"
}

signup_failed() {
  step_bad "LibreChat did not start with the new setting"
  show_failure_hint
  signup_back
  exit 1
}

say_signup() { detail "Sign-up is $1.$(has_ldap "$2" || printf ' LibreChat confirms it.')"; step_ok "Sign-up is $1"; say_others "$1" "$2"; }
# say_others open|closed CONFIG: "closed" is the form for email and password.
say_others() {
  local others
  others="$(other_signup "$2")"
  [ "$1" = open ] || [ -z "$others" ] || caution "New people can still get an account through: $others."
}
signup_now() { case "$1" in '?') printf 'It is not known whether sign-up is open now.' ;; *) printf 'Sign-up is %s.' "$1" ;; esac; }

# Nobody may be locked out by accident.
ask_close() {
  [ "$YES" -ne 1 ] || return 0
  if [ "$UI_KEYS" -eq 1 ]; then
    step_end
    log_info "$1"
    if ui_ask "Close sign-up anyway?" "Close it" "Keep it as it is"; then step "Closing sign-up"; return 0; fi
    log_info "Nothing was changed."
    exit 0
  fi
  log_err "$1 Nothing was changed."
  log_info "To close it anyway, run:"
  log_info "  $(cmd_line signup closed --yes)"
  exit 1
}

show_signup() {
  local now next config
  require_install_dir
  check_docker_ready
  next="$(signup_next ALLOW_REGISTRATION)"
  if [ -z "$(container_ids api)" ]; then log_info "LibreChat is not running. Sign-up is $next from the next start."; return 0; fi
  config="$(public_config)" || config=""
  now="$(signup_state "$config")"
  if has_ldap "$config"; then
    log_info "With LDAP, LibreChat does not say whether sign-up is open. The settings say $next."
    say_others closed "$config"
    return 0
  fi
  [ "$now" != '?' ] || die "LibreChat does not answer, so it is not known whether sign-up is open."
  log_info "Sign-up is $now."
  say_others "$now" "$config"
  [ "$now" = "$next" ] || log_info "The settings say $next. LibreChat reads them when it starts."
}

cmd_status() {
  local version commit port id image="" running="nothing, LibreChat is stopped"
  only_dir_option status "$@"
  require_install_dir
  version="$(read_env_value "$INSTALL_DIR/pin.env" RELEASE_VERSION)"
  commit="$(read_env_value "$INSTALL_DIR/pin.env" RELEASE_COMMIT)"
  port="$(get_port)" || port="unknown"
  log_info "Install dir: $INSTALL_DIR"
  if version_is_certain; then log_info "Installed:   ${version:-unknown} (${commit:-unknown})"
  else log_info "Installed:   not certain, because work is unfinished (see below)"; fi
  log_info "URL:         http://localhost:$port"
  check_docker_ready
  id="$(container_ids api)" || die "Could not ask Docker which services are running."
  if [ -n "$id" ]; then
    image="$(docker inspect --format '{{.Config.Image}}' "$id")"
    running="$image"
    case "$image" in ghcr.io/librechat-ai/librechat:*) running="${image#*:}"; running="${running%%@*}" ;; esac
    if ! is_ready; then running="not confirmed, a container of $running is up, but LibreChat does not answer"
    elif ! (images_match); then running="not confirmed, a container of $running answers, but it does not belong to the installed files"; fi
  fi
  log_info "Running:     $running"
  [ -z "$image" ] || [ "$image" = "$(read_env_value "$INSTALL_DIR/pin.env" IMAGE_API)" ] \
    || log_info "Warning:     the running LibreChat image is not the installed one: $image"
  project_ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}' | plain_text || die "Could not ask Docker for the containers."
  show_journal
}

cmd_logs() {
  local tail_n=80 follow="" service=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --tail) require_arg "$@"; tail_n="$2"; shift 2 ;;
      -f|--follow) follow="-f"; shift ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      -*) die "Unknown option for logs: $1" ;;
      *) service="$1"; shift ;;
    esac
  done
  require_install_dir
  check_docker_ready
  # shellcheck disable=SC2086
  compose logs --no-color --tail "$tail_n" $follow $service 2>&1 | scrub_secrets
}

cmd_version() {
  local version rc=0
  only_dir_option version "$@"
  require_install_dir
  version="$(read_env_value "$INSTALL_DIR/pin.env" RELEASE_VERSION)"
  if ! version_is_certain; then
    log_err "The installed version is not certain, because work is unfinished."
    show_journal
    exit 1
  fi
  log_info "${version:-unknown}"
  journal_read || rc=$?
  [ "$rc" -eq 1 ] || log_info "Warning: unfinished work is recorded. Run $(cmd_line status) for the next step." >&2
}

cmd_doctor() {
  local problems=0 version mode key val out port self found="" line free need
  only_dir_option doctor "$@"
  INSTALL_DIR="$(abs_dir "$INSTALL_DIR")"
  ui_start doctor
  ok() { detail "[ok] $*"; }
  # A check that ran by itself can answer with more than one line. The new look shows the first one.
  warn() { detail "[warn] $*"; found="$found${1%%"$NL"*}$NL"; }
  fail() { detail "[fail] $*"; line="${1#Error: }"; line="${line%%"$NL"*}"; found="$found${line% Nothing was changed.}$NL"; problems=$((problems + 1)); }

  blank
  step "Docker"
  detail "LibreChat doctor"
  detail "OS/Arch:     $(detect_os) / $(detect_arch)"
  detail "Install dir: $INSTALL_DIR"
  [ "$(id -u)" -ne 0 ] || warn "running as root: files that this command makes belong to root"
  if out="$(check_docker_ready 2>&1)"; then
    ok "Docker is reachable, Compose $(docker compose version --short)"
    out="$(old_engine)"
    [ -z "$out" ] || warn "$out"
  else
    fail "$out"
    # The second line is the next step.
    found="${out#Error: }"
  fi
  part "Docker" "Files and permissions"

  if [ -d "$INSTALL_DIR" ]; then
    mode="$(file_mode "$INSTALL_DIR")"
    if [ ! -O "$INSTALL_DIR" ]; then fail "the install folder belongs to another user (id $(file_owner "$INSTALL_DIR"))"
    elif [ "$mode" != "700" ]; then warn "the install folder has mode $mode. Run: chmod 700 $(sh_quote "$INSTALL_DIR")"
    else ok "the install folder is yours and has mode 700"; fi
  fi
  self="$(self_path)"
  if [ -n "$self" ]; then
    if out="$(check_bin_dir "$(dirname "$self")" 2>&1)"; then ok "owner, mode and group of $(dirname "$self") let only you and root write there (not checked: folders above it, access lists)"; else fail "$out"; fi
  fi

  if [ -f "$INSTALL_DIR/.librechat-managed" ] && (load_project) 2>/dev/null; then
    load_project
    ok "managed install, Compose project $PROJECT"
    if out="$(find_origin 2>&1)"; then find_origin; else fail "$out"; fi
    if [ -n "$COPY_OF" ]; then fail "this folder is a copy of $COPY_OF and must not be used"
    elif [ -n "$OLD_DIRS" ]; then warn "this install was moved. The next start corrects the stored paths"; fi
    new_temp
    if [ ! -f "$INSTALL_DIR/docker-compose.yml" ] && [ -f "$INSTALL_DIR/docker-compose.yml.next" ]; then
      fail "unfinished work: the files are only partly replaced, see below"
    elif val="$(check_files "$WORK/pin.yml" 2>&1)"; then
      ok "all files match the pin of LibreChat $(read_env_value "$INSTALL_DIR/pin.env" RELEASE_VERSION)"
    else
      fail "$val"
      # The command is in the text of the check. One with a placeholder cannot be a choice.
      val="$(printf '%s\n' "$val" | awk 'take { sub(/^ +/, ""); print; exit } /^To repair the installation, run:$/ { take = 1 }')"
      if ! is_plain && [ -n "$val" ]; then
        case "$val" in */path/to/your-backup.tar.gz*) log_info "To repair, run:"; log_info "  $val" ;; *) offer "Repair the files" "" "$val" ;; esac
      fi
    fi
  else
    fail "$INSTALL_DIR is not a managed install"
  fi

  if [ -f "$INSTALL_DIR/.env" ]; then
    mode="$(file_mode "$INSTALL_DIR/.env")"
    if [ "$mode" = "600" ]; then ok ".env has mode 600"; else warn ".env has mode $mode. Run: chmod 600 $(sh_quote "$INSTALL_DIR/.env")"; fi
    part "Files and permissions" "Keys and secrets"
    for key in CREDS_KEY CREDS_IV JWT_SECRET JWT_REFRESH_SECRET MEILI_MASTER_KEY ADMIN_PANEL_SESSION_SECRET; do
      val="$(read_env_value "$INSTALL_DIR/.env" "$key")"
      if [ "${#val}" -ge 32 ]; then ok "$key is set"; else fail "$key is missing or too short"; fi
    done
    part "Keys and secrets" "LibreChat answers"
    if port="$(get_port)"; then
      if is_ready; then ok "LibreChat answers on port $port"
      else
        warn "LibreChat does not answer on port $port"
        if ! is_plain && [ "$problems" -eq 0 ] && ! [ -e "$INSTALL_DIR/.librechat-journal" ]; then offer "Start LibreChat" "" "$(cmd_line start)"; fi
      fi
    else
      fail "PORT in .env is not a port number"
    fi
    if [ -z "$found" ]; then step_ok "LibreChat answers"
    elif [ -n "$port" ]; then step_bad "LibreChat does not answer"
    else part "LibreChat does not answer"; fi
  else
    part "Files and permissions"
  fi
  detail "[info] free disk space: $(free_disk_mb "$INSTALL_DIR") MB"
  if ! is_plain; then
    step "Disk space"
    # What the next backup needs.
    free="$(free_disk_mb "$INSTALL_DIR")" need="$(backup_mb)"
    [ "$need" -ge "${LIBRECHAT_BACKUP_MIN_FREE_MB:-512}" ] || need="${LIBRECHAT_BACKUP_MIN_FREE_MB:-512}"
    if [ -n "$free" ] && [ "$free" -lt "$need" ]; then
      found="$free MB free, $need MB needed for a backup"
      part "Disk almost full"
      for val in "$INSTALL_DIR"/backups/*.tar.gz; do
        if [ -f "$val" ]; then offer "Show old backups" "" "@show_backups"; break; fi
      done
    else
      step_ok "Disk space"
    fi
  fi
  if [ -f "$INSTALL_DIR/.librechat.lock" ]; then
    val="$(read_env_value "$INSTALL_DIR/.librechat.lock" PID)"
    if kill -0 "$val" 2>/dev/null; then log_info "[info] another librechat command is running (PID $val)"
    elif [ -z "$COPY_OF" ] && [ -n "$(recorded_work)" ]; then warn "leftover of an interrupted command, the next start, backup or update removes it: $(recorded_work | tr '\n' ' ')"; fi
  fi
  if [ -d "$INSTALL_DIR" ]; then show_journal; fi

  if [ "$problems" -gt 0 ]; then
    detail "Doctor found $problems problem(s)."
    exit 1
  fi
  detail "Doctor found no problems."
}

# Only a list. What is not needed any more is for the user to decide and to delete.
show_backups() {
  local f
  log_info "Backups in $(short_path "$INSTALL_DIR/backups"), oldest first:"
  for f in "$INSTALL_DIR"/backups/*.tar.gz; do printf '%s %s\n' "$(file_mtime "$f")" "$f"; done | sort -n | cut -d' ' -f2- \
    | while IFS= read -r f; do printf '  %s  %s MB\n' "${f##*/}" "$(dir_size_mb "$f")"; done | plain_text | ui_lines
  hint "Nothing was deleted. A backup that you delete is gone for good."
}

# ---------------------------------------------------------------- home
#
# Home only reads. Everything it offers is a command of its own, with its own lock and its own questions.

HOME_JOB="" HOME_ROW=0

# Looks for a newer release in the background. The answer comes as a small text behind "Update". In a process group of
# its own, so that the download ends with it.
home_look() {
  rm -f "$SPOOL/news"
  set -m
  {
    (
      rc=0
      fetch_pin "" "$SPOOL/news.pin" >/dev/null
      compare_pins "$SPOOL/news.pin" || rc=$?
      case "$rc" in 0) printf 'up to date' ;; 1) printf '%s is ready' "${RELEASE_VERSION#v}" ;; 3) printf 'new files are ready' ;; esac
    ) > "$SPOOL/news.new" || : > "$SPOOL/news.new"
    mv -f "$SPOOL/news.new" "$SPOOL/news"
  } </dev/null 2>/dev/null 3<&- 4>&- 6<&- &
  HOME_JOB=$!
  set +m
}
# True when the answer came just now.
home_news() {
  [ "${NOTE[HOME_ROW]}" = looking ] && [ -f "$SPOOL/news" ] && NOTE[HOME_ROW]="$(cat "$SPOOL/news")"
}

# When the newest archive in the backup folder was made. A copy of a version that did not start is no backup.
last_backup() {
  local f new="" age
  for f in "$INSTALL_DIR"/backups/*.tar.gz; do
    case "$f" in */failed-update-*) ;; *) if [ -f "$f" ] && { [ -z "$new" ] || [ "$f" -nt "$new" ]; }; then new="$f"; fi ;; esac
  done
  [ -n "$new" ] || { printf 'none yet'; return; }
  age=$((($(date +%s) - $(file_mtime "$new")) / 60))
  if [ "$age" -lt 2 ]; then printf 'just now'
  elif [ "$age" -lt 120 ]; then printf '%s minutes ago' "$age"
  elif [ "$age" -lt 2880 ]; then printf '%s hours ago' $((age / 60))
  else printf '%s days ago' $((age / 1440)); fi
}

home_item() { MENU[${#MENU[@]}]="$1" NOTE[${#NOTE[@]}]="$2" ACTION[${#ACTION[@]}]="$3"; }

# Returns 1 when this is no terminal with somebody in front of it, or nothing is installed here.
cmd_home() {
  local version port out id="" now next config="" mark="" at=0 i rc ACTION
  INSTALL_DIR="$(abs_dir "$INSTALL_DIR")"
  { [ -f "$INSTALL_DIR/.librechat-managed" ] && (load_project) 2>/dev/null; } || return 1
  ui_start home
  if [ "$UI" = rich ] && [ "$UI_KEYS" -eq 0 ]; then
    UI=plain
    exec >&4 2>&4
  fi
  [ "$UI" = rich ] || return 1
  load_project
  new_temp
  home_look
  while :; do
    step "Looking"
    OFFERS=0 MENU=() NOTE=() ACTION=() HOME_ROW=0
    version=""
    ! version_is_certain || version="$(read_env_value "$INSTALL_DIR/pin.env" RELEASE_VERSION)"
    port="$(get_port)" || port=""
    now="" next=""
    if ! out="$(check_docker_ready 2>&1)"; then
      home_title "$version" odd "not known"
      relay "$out"
      home_item "Look again" "" again
    elif ! out="$(find_origin 2>&1)" || { find_origin; [ -n "$COPY_OF" ]; }; then
      home_title "$version" odd "not known"
      relay "${out:-Error: This folder is a copy of $(short_path "$COPY_OF"). Use the original.}"
    else
      id="$(container_ids api)" || id=""
      next="$(signup_next ALLOW_REGISTRATION)"
      if [ -z "$id" ]; then
        home_title "$version" off "stopped"
      elif [ -z "$port" ] || ! is_ready; then
        home_title "$version" odd "does not answer"
      else
        home_title "$version" on "running" "http://localhost:$port"
        config="$(public_config)" || config=""
        now="$(signup_state "$config")"
      fi
      show_journal
      [ "$OFFERS" -eq 0 ] || blank
      for ((i = 0; i < OFFERS; i++)); do home_item "${OFFER_LABEL[i]}" "" "!$i"; done
      if [ -n "$now" ]; then
        is_headless || home_item "Open in browser" "" open
      elif [ "$OFFERS" -eq 0 ]; then home_item "Start" "" start; fi
      case "$now" in
        '') out="$next from the next start" ;;
        '?') out="not known$(! has_ldap "$config" || printf ' with LDAP (the settings say %s)' "$next")" ;;
        "$next") out="$now (a change restarts LibreChat)" ;;
        *) out="$now (the settings say $next)" ;;
      esac
      case "$now" in ''|'?') now="$next" ;; esac
      home_item "Sign-up" "$out" "signup $([ "$now" = open ] && printf closed || printf open)"
      home_item "Back up" "$(last_backup)" backup
      HOME_ROW="${#MENU[@]}"
      home_item "Update" looking update
      # With unfinished work the installed version is not certain.
      if [ "$OFFERS" -eq 0 ]; then home_news || true; else NOTE[HOME_ROW]="" HOME_ROW=0; fi
      home_item "Logs" "" logs
    fi
    home_item "Check for problems" "" doctor
    [ -z "$id" ] || home_item "Stop" "" stop
    step_end
    # The same line stays marked. At the start it is the first one that replaces no data.
    for ((at = 0; at < OFFERS; at++)); do [ -n "${OFFER_ASK[at]}" ] || break; done
    for ((i = ${#MENU[@]} - 1; i >= 0; i--)); do if [ "${ACTION[i]%% *}" = "$mark" ]; then at="$i"; fi; done
    out=""
    [ "$HOME_ROW" -eq 0 ] || out=home_news
    if ! ui_menu "$at" "$out"; then break; fi
    at="$CHOICE" mark="${ACTION[CHOICE]%% *}" rc=0
    case "${ACTION[CHOICE]}" in
      again) ;;
      open) open_url "http://localhost:$port" ;;
      '!'*)
        i="${mark#!}" mark=""
        ! agreed "$i" || ui_run "$BASH" -c "${OFFER_LINE[i]}" || rc=$?
        ;;
      logs)
        hint "Live log. Ctrl+C ends it."
        # Ctrl+C goes to both, and only the log has to end.
        trap ':' INT
        home_run logs --follow || rc=$?
        trap 'exit 130' INT
        rc=0
        ;;
      stop) ! ui_ask "Stop LibreChat? All data is kept." "Stop" "Keep it running" || home_run stop || rc=$? ;;
      *)
        # shellcheck disable=SC2086
        home_run ${ACTION[CHOICE]} || rc=$?
        [ "$mark" != update ] || home_look
        ;;
    esac
    [ "$rc" -lt 128 ] || exit "$rc"
    id=""
  done
  # What was offered here was seen, and the answer was no.
  OFFERS=0
}

home_run() {
  set -- "$@" --dir "$INSTALL_DIR"
  [ "$VERBOSE" -eq 0 ] || set -- "$@" --verbose
  ui_run "$BASH" "$(self_path)" "$@"
}

cmd_repair() {
  local from="" rc=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --from) require_arg "$@"; from="$(abs_file "$2")"; shift 2 ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      *) die "Unknown option for repair: $1" ;;
    esac
  done
  ui_start repair
  step "Checking files"
  open_install
  journal_read || rc=$?
  case "$rc:$J_PHASE" in
    2:*) unknown_journal; exit 1 ;;
    0:switch|0:*import) JOURNAL_LIVE=1; die "An unfinished $J_OP has to be completed first. It puts the right files in place itself." ;;
  esac
  if [ -n "$from" ]; then
    open_archive "$from"
    check_repair_source "$from"
  fi
  repair_files
  step_ok "Files are complete"
  brief "The files of LibreChat $RELEASE_VERSION are complete. No data was changed, nothing was started or stopped." \
    "No data was changed, and nothing was started or stopped."
  show_journal
}

cmd_backup() {
  local dest="" version
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --yes) YES=1; shift ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      -*) die "Unknown option for backup: $1" ;;
      *) dest="$(abs_file "$1")"; shift ;;
    esac
  done
  ui_start backup
  step "Checking"
  open_install
  resume backup
  check_savable
  version="$RELEASE_VERSION"
  [ -n "$dest" ] || dest="$INSTALL_DIR/backups/librechat-backup-$(timestamp).tar.gz"
  [ ! -e "$dest" ] || die "The file already exists and was not replaced: $dest"
  mkdir -p "$(dirname "$dest")"
  space_for "$(dirname "$dest")" "$(backup_mb)"
  confirm_extra

  journal_reset
  J_OP="backup" J_FROM_VERSION="$version" J_BACKUP_PATH="$dest" J_ORIG_RUNNING="$RUNNING" J_YES="$YES"
  enter dump
  step "Backing up"
  detail "Pausing LibreChat for the backup..."
  pause_writers
  make_archive "$dest"
  step_ok "Backed up" "$(say_apart)"
  [ -z "$RUNNING" ] || step "Starting LibreChat again"
  go_back || die "The backup is complete, but the services did not start again."
  if ! list_contains "$RUNNING" api; then step_end
  elif images_match && wait_for_ready; then step_ok "Running again"
  else
    step_end
    caution "Warning: LibreChat was started again but does not answer yet. Check: $(cmd_line status)" "LibreChat was started again but does not answer yet."
    if ! is_plain; then ui_cause; log_info "To check, run:"; log_info "  $(cmd_line status)"; fi
  fi
  blank
  brief "The archive holds your keys and all chats. Keep it private. The search index is not in it and is built again." \
    "Saved in $(short_path "$dest")" "It holds your keys and all chats, so keep it private."
}

cmd_restore() {
  local archive="" change=0 override=0 fresh=1 empty=0
  local version pin sha installed installed_pin size current theirs f expected="RESTORE" live
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --yes) YES=1; shift ;;
      --allow-version-change) change=1; shift ;;
      --use-backup-override) override=1; shift ;;
      --without-safety-copy) WITHOUT_SAFETY=1; shift ;;
      --timeout) require_arg "$@"; set_timeout "$2"; shift 2 ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      -*) die "Unknown option for restore: $1" ;;
      *) archive="$1"; shift ;;
    esac
  done
  [ -n "$archive" ] || die "Usage: $(prog_name) restore <backup.tar.gz> [--yes] [--allow-version-change] [--use-backup-override]. $BACKUP_WARNING"
  archive="$(abs_file "$archive")"
  ui_start restore
  step "Checking the backup"
  open_install
  resume restore "$archive"
  live="$JOURNAL_LIVE"
  if [ "$RESTORE_MODE" = "start" ]; then
    log_info "This archive was already imported completely. Only starting and checking LibreChat now..."
    start_imported
    log_info "To import the archive again and replace newer data, run the restore once more."
    return 0
  fi

  open_archive "$archive"
  sha="$ARCHIVE_SHA" version="$RELEASE_VERSION" pin="$(pin_id "$STAGE/pin.env")"
  detail "Archive is complete (LibreChat $version)."
  installed="$(read_env_value "$INSTALL_DIR/pin.env" RELEASE_VERSION)"
  if [ "$installed" = "$version" ]; then title "$version"; else title "$version" "$installed"; fi
  step_ok "The backup is complete"
  installed_pin="$(pin_id "$INSTALL_DIR/pin.env")"
  if [ "$RESTORE_MODE" = "import" ] && [ "$sha" = "$J_BACKUP_SHA256" ]; then
    fresh=0
    [ "$J_BACKUP_OVERRIDE" != "1" ] || override=1
  fi

  current="$(override_file)" theirs=""
  for f in "$STAGE/docker-compose.override.yaml" "$STAGE/docker-compose.override.yml"; do [ ! -f "$f" ] || theirs="$f"; done
  if [ "$override" -eq 1 ]; then
    log_info "The override file of the backup will replace the installed one."
    check_restored "$theirs"
  else
    check_restored "$current"
    if [ -n "$theirs" ] && { [ -z "$current" ] || [ "$(sha256_file "$theirs")" != "$(sha256_file "$current")" ]; }; then
      log_info "The backup has another ${theirs##*/}. It is not used. The installed one stays."
      log_info "To use the one of the backup, add --use-backup-override."
    fi
  fi

  # Everything that can refuse comes before the first change.
  size=$(($(dir_size_mb "$archive") * 3 + 64))
  if [ "$RESTORE_MODE" = "new" ]; then
    if target_has_data; then
      check_savable
      size=$((size + $(backup_mb)))
    else
      empty=1
    fi
  else
    require_safety
  fi
  space_for "$INSTALL_DIR" "$size"

  if [ "$fresh" -eq 1 ]; then
    log_info "$BACKUP_WARNING"
    if [ -n "$installed" ] && [ "$installed" != "$version" ]; then
      expected="RESTORE $version"
      log_info "The backup is from LibreChat $version, installed is $installed."
      if [ "$YES" -eq 1 ] && [ "$change" -ne 1 ]; then
        log_err "Changing the version needs --allow-version-change. Nothing was changed. To go on, run:"
        log_info "  $(restore_line "$archive" 1 "$override")"
        exit 1
      fi
    fi
    if [ "$YES" -ne 1 ]; then
      if ! can_ask; then
        log_err "A restore needs a confirmation. Nothing was changed. To go on, run:"
        log_info "  $(restore_line "$archive" "$([ "$expected" = "RESTORE" ] || printf 1)" "$override")"
        exit 1
      fi
      step_end
      blank
      ask_line "This replaces all LibreChat data in $INSTALL_DIR. Type \"$expected\" to continue: "
      if [ "$REPLY" != "$expected" ]; then
        log_info "Cancelled. Nothing was changed."
        CANCELLED=1
        explained
        exit 1
      fi
    fi
  fi
  confirm_extra
  step "Getting ${version#v}"
  detail "Getting the images of LibreChat $version..."
  compose_with "$STAGE/.env" "$STAGE/docker-compose.yml" "$STAGE/docker-compose.pin.yml" "" pull --quiet --policy missing \
    || { cause_output; die "Could not download the images of LibreChat $version. Nothing was changed."; }

  record_restore() {
    J_OP="restore" J_TARGET_VERSION="$version" J_TARGET_PIN="$pin" J_BACKUP_PATH="$archive" J_BACKUP_SHA256="$sha"
    J_YES="$YES" J_BACKUP_OVERRIDE="$override" J_TIMEOUT="$TIMEOUT"
  }
  if [ "$RESTORE_MODE" = "import" ]; then
    # The first safety copy and set of services stay recorded.
    if [ "$fresh" -eq 1 ]; then
      [ "$J_OP" != "update" ] || J_FROM_VERSION="$J_TARGET_VERSION" J_FROM_PIN="$J_TARGET_PIN"
      record_restore
    fi
    J_BACKUP_PATH="$archive" J_BACKUP_OVERRIDE="$override"
  else
    if [ "$live" -eq 0 ]; then
      journal_reset
      J_FROM_VERSION="$installed" J_FROM_PIN="$installed_pin" J_ORIG_RUNNING="$RUNNING" J_EMPTY_TARGET="$empty"
      record_restore
      enter save
    fi
    # With an earlier unfinished journal, that one stays until the new safety copy is complete.
    SAFE_PATH="" ARCHIVE_SHA=""
    J_CONFIG_COPY=""
    if [ "$empty" -eq 1 ]; then
      copy_settings
    else
      step "Saving the data from now"
      safety_copy pre-restore
      step_ok "Saved the data from now"
      remove_writers || die "Could not remove the LibreChat containers. No data was changed."
    fi
    J_FROM_VERSION="$installed" J_FROM_PIN="$installed_pin" J_EMPTY_TARGET="$empty"
    J_SAFETY_BACKUP="$SAFE_PATH" J_SAFETY_SHA256="$ARCHIVE_SHA"
    record_restore
  fi
  step "Replacing the data"
  import_archive
  step_ok "The data is in place"
  start_imported
}

fetch_pin() {
  local url="${LIBRECHAT_PIN_URL:-$DEFAULT_PIN_URL}"
  if [ -n "$1" ]; then
    [ -f "$1" ] || die "Pin file not found: $1. Nothing was changed."
    cp "$1" "$2"
  else
    detail "Looking for a reviewed release at $url..."
    fetch_url "$url" "$2" || die "The reviewed release is not available right now. Nothing was changed."
  fi
}

# compare_pins NEW: 0 same, 1 newer, 2 older, 3 same version with other files. Leaves NEW loaded.
compare_pins() {
  local rc=0
  load_pin "$INSTALL_DIR/pin.env"
  CUR_VERSION="$RELEASE_VERSION"
  load_pin "$1"
  [ "$(pin_id "$1")" != "$(pin_id "$INSTALL_DIR/pin.env")" ] || return 0
  semver_cmp "$RELEASE_VERSION" "$CUR_VERSION" || rc=$?
  [ "$rc" -ne 0 ] || rc=3
  return "$rc"
}

cmd_update() {
  local check=0 pin_file="" downgrade=0 rc=0 next backup
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --check) check=1; shift ;;
      --yes) YES=1; shift ;;
      --pin-file) require_arg "$@"; pin_file="$(abs_file "$2")"; shift 2 ;;
      --allow-downgrade) downgrade=1; shift ;;
      --timeout) require_arg "$@"; set_timeout "$2"; shift 2 ;;
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      *) die "Unknown option for update: $1" ;;
    esac
  done

  if [ "$check" -eq 1 ]; then
    require_install_dir
    show_journal
    new_temp
    fetch_pin "$pin_file" "$WORK/pin.env"
    compare_pins "$WORK/pin.env" || rc=$?
    case "$rc" in
      0) log_info "LibreChat is up to date ($CUR_VERSION)." ;;
      2) log_info "The installed version $CUR_VERSION is newer than the reviewed one ($RELEASE_VERSION). No update available." ;;
      3) log_info "New files or images for $CUR_VERSION are available." ;;
      *) log_info "Update available: $CUR_VERSION -> $RELEASE_VERSION" ;;
    esac
    return 0
  fi

  ui_start update
  step "Looking for an update"
  open_install
  resume update
  check_savable
  fetch_pin "$pin_file" "$WORK/pin.env"
  compare_pins "$WORK/pin.env" || rc=$?
  if [ "$rc" -eq 0 ]; then
    detail "LibreChat is up to date ($CUR_VERSION)."
    step_ok "LibreChat ${CUR_VERSION#v} is up to date"
    return 0
  elif [ "$rc" -eq 2 ] && [ "$downgrade" -ne 1 ]; then
    log_info "The installed version $CUR_VERSION is newer than the reviewed one ($RELEASE_VERSION). Nothing was changed."
    set -- --allow-downgrade
    [ -z "$pin_file" ] || set -- "$@" --pin-file "$pin_file"
    log_info "To go to the older version anyway, run:"
    log_info "  $(cmd_line update "$@")"
    CANCELLED=1
    explained
    exit 1
  fi
  title "$RELEASE_VERSION" "$CUR_VERSION"
  step "Downloading"
  check_docker_ready "$MIN_COMPOSE_VERSION"
  # Room for this backup and for a safety copy if the new version has to be taken back.
  space_for "$INSTALL_DIR/backups" "$(($(backup_mb) * 2))"
  fetch_verified_file docker-compose.yml "$COMPOSE_SHA256" "$WORK/docker-compose.yml"
  render_pin_compose "$WORK/docker-compose.pin.yml"
  check_next "$INSTALL_DIR" "$INSTALL_DIR/.env" "$WORK/docker-compose.yml" "$WORK/docker-compose.pin.yml" "$(override_file)"
  confirm_extra

  # 1. Download while the old version keeps running.
  journal_reset
  J_OP="update" J_FROM_VERSION="$CUR_VERSION" J_TARGET_VERSION="$RELEASE_VERSION" J_ORIG_RUNNING="$RUNNING"
  J_FROM_PIN="$(pin_id "$INSTALL_DIR/pin.env")" J_TARGET_PIN="$(pin_id "$WORK/pin.env")" J_YES="$YES" J_TIMEOUT="$TIMEOUT"
  enter pull
  next="$INSTALL_DIR/docker-compose.yml.next"
  put_file "$WORK/docker-compose.yml" "$next"
  render_pin_compose "$INSTALL_DIR/docker-compose.pin.yml.next"
  put_file "$WORK/pin.env" "$INSTALL_DIR/pin.env.next"
  check_images "$INSTALL_DIR/.env" "$next" "$INSTALL_DIR/docker-compose.pin.yml.next"
  detail "Downloading the images of $J_TARGET_VERSION while $J_FROM_VERSION keeps running..."
  pull_images "$next" "$INSTALL_DIR/docker-compose.pin.yml.next" || { cause_output; die "Could not download the images of $J_TARGET_VERSION."; }
  step_ok "Downloaded"

  # 2. Back up. The writers stay stopped until the new version starts.
  enter backup
  step "Backing up"
  detail "Pausing LibreChat for the backup before the update..."
  pause_writers
  backup="$INSTALL_DIR/backups/pre-update-$J_FROM_VERSION-to-$J_TARGET_VERSION-$(timestamp).tar.gz"
  make_archive "$backup"
  step_ok "Backed up" "$(say_apart)"
  J_BACKUP_PATH="$backup" J_BACKUP_SHA256="$ARCHIVE_SHA"

  # 3. Switch the files. The old ones stay until the update is finished.
  put_file "$INSTALL_DIR/pin.env" "$INSTALL_DIR/pin.previous.env"
  enter switch
  mv -f "$INSTALL_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.previous.yml"
  mv -f "$INSTALL_DIR/docker-compose.pin.yml.next" "$INSTALL_DIR/docker-compose.pin.yml"
  mv -f "$INSTALL_DIR/pin.env.next" "$INSTALL_DIR/pin.env"

  # 4. Start. From here on the new version can write data.
  enter start
  step "Starting ${J_TARGET_VERSION#v}"
  detail "Starting LibreChat $J_TARGET_VERSION..."
  if start_and_check "$J_TARGET_PIN"; then
    finish_update
    return 0
  fi
  step_bad "${J_TARGET_VERSION#v} did not start"
  show_failure_hint
  roll_back
  exit 1
}

pull_images() {
  set -- "$INSTALL_DIR/.env" "$1" "$2" ""
  # Compose before 2.29 cannot report numbers. Only a command that reads the files says so.
  if ! is_plain && compose_with "$@" --progress json config -q >/dev/null 2>&1; then set -- "$@" --progress json; fi
  pull_once "$@" && return 0
  detail "The download failed. Trying once more..."
  sleep "${LIBRECHAT_POLL_INTERVAL:-2}"
  pull_once "$@"
}
pull_once() {
  local rc=0
  if is_plain; then compose_with "$@" pull; return; fi
  # The moving sign has to know the folder of the numbers.
  step "$UI_STEP"
  compose_with "$@" pull 2>&1 | pull_numbers || rc=$?
  rm -f "$SPOOL/numbers"
  return "$rc"
}

# Reads what "docker compose --progress json pull" writes, and keeps for the moving sign how much is here. A percentage
# exists only while Docker has named the size of every part that is not finished. Before that it is the amount. Both never
# go back. Every other line goes on, and from an error only its first line.
pull_numbers() {
  LC_ALL=C awk -v file="$SPOOL/numbers" '
    function field(name, value) {
      if (!match($0, "\"" name "\":(\"[^\"]*\"|[0-9]+)")) return ""
      value = substr($0, RSTART + length(name) + 3, RLENGTH - length(name) - 3)
      gsub(/"/, "", value)
      return value
    }
    BEGIN { percent = -1 }
    /^[{]"error":true,"message":"/ { sub(/^[^:]*:[^:]*:"/, ""); sub(/"[}]$/, ""); sub(/\\n.*/, "") }
    !/^[{]"/ { print; next }
    {
      id = field("id"); parent = field("parent_id"); text = field("text"); size = field("total") + 0
      # 1 waits, 2 is coming, 3 is here. An image waits until it names its parts. Two images can share a part.
      if (parent == "") { if (text == "Pulling") state[id] = 1; else delete state[id] }
      else {
        delete state[parent]
        known = 1
        if (state[id] == 3) ;
        else if (text == "Downloading" && size > 0) { state[id] = 2; here[id] = field("current") + 0; whole[id] = size }
        else if (text ~ /^(Verifying Checksum|Download complete|Already exists|Pull complete|Extracting)$/) { state[id] = 3; here[id] = whole[id] }
        else if (text == "Downloading" || !state[id]) state[id] = 1
      }
      sum = all = open = busy = 0
      for (id in state) { sum += here[id]; all += whole[id]; open += state[id] == 1; busy += state[id] == 2 }
      if (!known) next
      if (sum > most) most = sum
      if (!open && all > 0) { now = int(most * 100 / all); if (now > 99) now = 99; if (now > percent) percent = now }
      if (!open && !busy) show = "Unpacking"
      else if (percent >= 0) show = percent "%"
      else if (most >= 1000000000) show = sprintf("%.1f GB", int(most / 100000000) / 10)
      else show = most >= 1000000 ? int(most / 1000000) " MB" : ""
      if (show != was) { print show > file; close(file); was = show }
    }'
}

# ---------------------------------------------------------------- installer

install_usage() {
  cat <<EOF
LibreChat installer (macOS and Linux)

Usage: install.sh [options]

Options:
  --dir <path>         Install folder (default: ~/.librechat)
  --bin-dir <path>     Folder for the librechat command (default: ~/.local/bin)
  --port <port>        Local port for LibreChat (default: 3080)
  --admin-port <port>  Local port for the admin panel (default: 3000)
  --pin-file <path>    Use a local reviewed pin.env file
  --timeout <seconds>  How long to wait until LibreChat is ready (default: 180)
  --non-interactive    Never ask and do not open a browser (also: --yes)
  --no-open            Do not open the browser after the start
  --verbose            Show every detail. They are also in librechat-command.log in the install folder
  -h, --help           Show this help

Running it again renews the librechat command, repairs missing files and keeps your data.
EOF
}

gen_random_hex() {
  local out
  out="$(od -An -tx1 -N "$1" /dev/urandom | tr -d ' \n\r\t')"
  case "$out" in *[!0-9a-f]*) die "Could not create a random secret." ;; esac
  [ "${#out}" -eq $(($1 * 2)) ] || die "Could not create a random secret."
  printf '%s' "$out"
}

is_port_in_use() {
  local port="$1" out=""
  case ",${LIBRECHAT_BUSY_PORTS:-}," in *",$port,"*) return 0 ;; esac
  if command -v ss >/dev/null 2>&1; then
    out="$(ss -ltn 2>/dev/null | awk '{print $4}' || true)"
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    return
  elif command -v netstat >/dev/null 2>&1; then
    out="$(netstat -an 2>/dev/null | grep -i LISTEN | awk '{print $4}' || true)"
  fi
  printf '%s\n' "$out" | awk -v p="$port" '{ n = split($0, a, /[:.]/); if (a[n] == p) found = 1 } END { exit !found }'
}

check_port_free() {
  if is_port_in_use "$1"; then die "Port $1 is already in use. Choose another one with $2 <port>."; fi
}

write_override_if_missing() {
  [ -z "$(override_file)" ] || return 0
  cat > "$INSTALL_DIR/docker-compose.override.yml" <<'EOF'
# Your own LibreChat settings. The installer and 'librechat update' never overwrite this file.
# To mount librechat.yaml, create it in this folder, delete the last line (services: {}) and remove the "# " before these lines:
# services:
#   api:
#     volumes:
#       - type: bind
#         source: ./librechat.yaml
#         target: /app/librechat.yaml
services: {}
EOF
}

# Compose uses fixed container names, so only one LibreChat can exist on a computer.
check_container_names() {
  local out name project
  out="$(docker ps -a --format '{{.Names}} {{.Label "com.docker.compose.project"}}')" || die "Could not ask Docker for its containers."
  while read -r name project; do
    if list_contains "$CONTAINER_NAMES" "$name" && [ "$project" != "$PROJECT" ]; then
      die "A container with the name $name already exists (Compose project: ${project:-none}). LibreChat uses fixed container names, so remove that install first."
    fi
  done <<EOF
$out
EOF
}

# Whoever can write to this folder can replace the command.
check_bin_dir() {
  local owner others
  [ -d "$1" ] || return 0
  owner="$(file_owner "$1")"
  if [ "$owner" != "$(id -u)" ] && [ "$owner" != "0" ]; then die "The command folder $1 belongs to another user (id $owner). Choose another one with --bin-dir."; fi
  if world_writable "$1"; then die "Everybody can write to the command folder $1. Choose another one with --bin-dir."; fi
  if group_writable "$1"; then
    others="$(group_others "$(file_group "$1")")" || others="this computer cannot tell who"
    [ -z "$others" ] || die "Other people in its group can write to the command folder $1 ($others). Choose another one with --bin-dir, or run: chmod g-w $(sh_quote "$1")"
  fi
}

# Returns 0 when the folder holds an install made by this installer.
check_install_dir() {
  local dir="$INSTALL_DIR"
  [ -e "$dir" ] || return 1
  [ -d "$dir" ] || die "This is not a folder: $dir"
  [ -O "$dir" ] || die "The folder $dir belongs to another user (id $(file_owner "$dir")). Choose another one with --dir."
  if [ -f "$dir/.librechat-managed" ] && [ -O "$dir/.librechat-managed" ]; then return 0; fi
  if [ -n "$(find "$dir/" -mindepth 1 -maxdepth 1 ! -name '.librechat.lock*' ! -name '.librechat-work.*')" ]; then
    die "$dir is not empty and was not made by this installer. Nothing was changed. Choose an empty folder with --dir."
  fi
  if world_writable "$dir"; then die "Everybody can write to $dir. Choose another folder with --dir."; fi
  return 1
}

install_command() {
  local quoted
  new_work "$(dirname "$CLI_INSTALLED_PATH")"
  quoted="$(sh_quote "$INSTALL_DIR" | sed 's/[&|\\]/\\&/g')"
  sed "s|^DEFAULT_INSTALL_DIR=.*|DEFAULT_INSTALL_DIR=${quoted}|" "$0" > "$WORK/librechat"
  chmod 755 "$WORK/librechat"
  mv -f "$WORK/librechat" "$CLI_INSTALLED_PATH"
  rm -rf "$WORK"
  WORK="$SPOOL"
  DEFAULT_INSTALL_DIR="$INSTALL_DIR"
  detail "Installed the command: $CLI_INSTALLED_PATH"
  case ":$PATH:" in
    *":$(dirname "$CLI_INSTALLED_PATH"):"*) ;;
    *)
      PATH_LINE="export PATH=$(sh_quote "$(dirname "$CLI_INSTALLED_PATH")"):\"\$PATH\""
      detail "To run 'librechat' without the full path, add its folder to your PATH:"
      detail "  $PATH_LINE"
      ;;
  esac
}

cmd_install() {
  local bin_dir="${LIBRECHAT_BIN_DIR:-${HOME:-}/.local/bin}" pin_file="${LIBRECHAT_PIN_FILE:-}"
  local port="" admin_port="" browser=1 managed=0 have keys=piped
  INSTALL_DIR="${LIBRECHAT_DIR:-${HOME:-}/.librechat}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dir) require_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
      --bin-dir) require_arg "$@"; bin_dir="$2"; shift 2 ;;
      --port) require_arg "$@"; port="$2"; shift 2 ;;
      --admin-port) require_arg "$@"; admin_port="$2"; shift 2 ;;
      --pin-file) require_arg "$@"; pin_file="$(abs_file "$2")"; shift 2 ;;
      --timeout) require_arg "$@"; set_timeout "$2"; shift 2 ;;
      --non-interactive|--yes) browser=0 keys=silent; shift ;;
      --no-open) browser=0; shift ;;
      -h|--help) install_usage; exit 0 ;;
      *) die "Unknown option: $1. Run with --help." ;;
    esac
  done
  if [ -z "${HOME:-}" ]; then
    case "$INSTALL_DIR:$bin_dir" in /.librechat:*|*:/.local/bin) die "HOME is not set. Use --dir <path> and --bin-dir <path>." ;; esac
  fi
  ui_start install "$keys"
  # The new look asks before it opens a browser, and the answer comes from the terminal, not from stdin.
  if is_plain; then [ -t 0 ] || browser=0; fi
  [ -z "$port" ] || valid_port "$port" || die "This is not a port number: $port"
  [ -z "$admin_port" ] || valid_port "$admin_port" || die "This is not a port number: $admin_port"
  case "$(detect_os)" in Linux|Darwin) ;; *) die "Unsupported OS: $(detect_os). This installer supports macOS and Linux." ;; esac
  case "$(detect_arch)" in x86_64|amd64|arm64|aarch64) ;; *) die "Unsupported CPU: $(detect_arch). LibreChat supports amd64 and arm64." ;; esac
  command -v curl >/dev/null 2>&1 || die "curl is needed. Install curl and retry."
  if [ "$(id -u)" -eq 0 ]; then
    caution "Warning: you run this as root. LibreChat and all its files will belong to root. A normal user in the docker group is enough."
  fi

  INSTALL_DIR="$(abs_dir "$INSTALL_DIR")"
  bin_dir="$(abs_dir "$bin_dir")"
  new_temp
  if [ -n "$pin_file" ]; then
    [ -f "$pin_file" ] || die "Pin file not found: $pin_file"
    cp "$pin_file" "$TEMP_WORK/pin.env"
  else
    printf '%s\n' "$DEFAULT_PIN_ENV" > "$TEMP_WORK/pin.env"
  fi
  load_pin "$TEMP_WORK/pin.env"
  title "$RELEASE_VERSION"
  step "Checking Docker"
  check_docker_ready "$MIN_COMPOSE_VERSION"
  have="$(old_engine)"
  step_ok "Docker is ready"
  [ -z "$have" ] || caution "Warning: $have" "Other computers in your network can reach LibreChat, because Docker Engine is older than 28. Update Docker Engine."
  check_bin_dir "$bin_dir"
  CLI_INSTALLED_PATH="$bin_dir/librechat"
  if [ -e "$CLI_INSTALLED_PATH" ] && ! grep -q 'LibreChat local stack installer and CLI' "$CLI_INSTALLED_PATH" 2>/dev/null; then
    die "$CLI_INSTALLED_PATH exists and is another program. Choose another folder with --bin-dir."
  fi
  if check_install_dir; then managed=1; fi

  if [ "$managed" -eq 1 ]; then
    chmod 700 "$INSTALL_DIR"
    acquire_lock
    load_project
    check_place
    # An installer that was killed before it wrote .env left nothing to keep.
    if [ ! -f "$INSTALL_DIR/.env" ] && [ ! -e "$INSTALL_DIR/.librechat-journal" ] && ! target_has_data; then managed=0; fi
  fi

  if [ "$managed" -eq 0 ]; then
    port="${port:-${LIBRECHAT_PORT:-3080}}" admin_port="${admin_port:-${LIBRECHAT_ADMIN_PORT:-3000}}"
    { valid_port "$port" && valid_port "$admin_port"; } || die "This is not a port number: $port or $admin_port"
    [ "$port" != "$admin_port" ] || die "LibreChat and the admin panel need two different ports."
    check_container_names
    LIBRECHAT_BACKUP_MIN_FREE_MB="" space_for "$INSTALL_DIR" "${LIBRECHAT_MIN_DISK_MB:-6144}"
    check_port_free "$port" --port
    check_port_free "$admin_port" --admin-port
    step "Downloading"
    detail "Installing LibreChat $RELEASE_VERSION into $INSTALL_DIR..."
    fetch_verified_file docker-compose.yml "$COMPOSE_SHA256" "$TEMP_WORK/docker-compose.yml"
    fetch_verified_file .env.example "$ENV_EXAMPLE_SHA256" "$TEMP_WORK/env.example"

    mkdir -p "$INSTALL_DIR"
    chmod 700 "$INSTALL_DIR"
    if [ -z "$UPDATE_LOCK_HELD" ]; then
      acquire_lock
      if check_install_dir; then die "Another installer worked in $INSTALL_DIR at the same time. Run the installer again."; fi
      remove_old_work
    fi
    [ -n "$PROJECT" ] || PROJECT="librechat-$(gen_random_hex 4)"
    have="$(docker volume ls -q --filter "name=${PROJECT}_")" || die "Could not ask Docker for its volumes."
    [ -z "$have" ] || die "Docker volumes named ${PROJECT}_* already exist. Nothing was changed. Run the installer again."
    write_marker
    open_log
    ensure_data_dirs
    put_file "$TEMP_WORK/pin.env" "$INSTALL_DIR/pin.env"
    put_file "$TEMP_WORK/docker-compose.yml" "$INSTALL_DIR/docker-compose.yml"
    # LibreChat saves scheduled chats only when it knows that no other process uses its database.
    # An override file that is already there can name another database.
    if [ -z "$(override_file)" ]; then
      printf '\n%s\n%s\n' "# Only right while one LibreChat process uses this database." SCHEDULES_SINGLE_PROCESS=true >> "$TEMP_WORK/env.example"
    fi
    write_override_if_missing
    have="$(override_file)"
    set_env_values "$TEMP_WORK/env.example" "$INSTALL_DIR/.env" <<EOF
COMPOSE_PROJECT_NAME=$PROJECT
COMPOSE_FILE=docker-compose.yml:docker-compose.pin.yml:${have##*/}
PORT=$port
ADMIN_PANEL_PORT=$admin_port
DOMAIN_CLIENT=http://localhost:$port
DOMAIN_SERVER=http://localhost:$port
UID=$(id -u)
GID=$(id -g)
CREDS_KEY=$(gen_random_hex 32)
CREDS_IV=$(gen_random_hex 16)
JWT_SECRET=$(gen_random_hex 32)
JWT_REFRESH_SECRET=$(gen_random_hex 32)
MEILI_MASTER_KEY=$(gen_random_hex 32)
ADMIN_PANEL_SESSION_SECRET=$(gen_random_hex 32)
EOF
  fi

  (umask 022 && mkdir -p "$bin_dir")
  # First of all, so that unfinished work is read by the newest command.
  install_command

  if [ "$managed" -eq 1 ]; then
    step "Checking files"
    detail "Found an existing install in $INSTALL_DIR. Checking its files, your data and keys stay..."
    resume install
    repair_files
    have="$(read_env_value "$INSTALL_DIR/.env" PORT)"
    [ -z "$port" ] || [ "$port" = "${have:-3080}" ] \
      || die "This install uses port ${have:-3080}. To change it, edit PORT, DOMAIN_CLIENT and DOMAIN_SERVER in $INSTALL_DIR/.env, then run $(cmd_line stop) and $(cmd_line start)."
    have="$(read_env_value "$INSTALL_DIR/.env" ADMIN_PANEL_PORT)"
    [ -z "$admin_port" ] || [ "$admin_port" = "${have:-3000}" ] \
      || die "This install uses admin port ${have:-3000}. To change it, edit ADMIN_PANEL_PORT in $INSTALL_DIR/.env, then run $(cmd_line start)."
    ensure_data_dirs
    write_override_if_missing
    step_ok "Files are complete"
  else
    check_files
    detail "Downloading the images of LibreChat $RELEASE_VERSION..."
    pull_images "$INSTALL_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.pin.yml" \
      || { cause_output; die "Could not download the images. Run the installer again when the network is available."; }
    step_ok "Downloaded"
  fi
  run_start "$browser" 1
}

# ---------------------------------------------------------------- main

cli_usage() {
  cat <<EOF
Usage: librechat <command> [options]

Commands:
  start      Start LibreChat and wait until it is ready
  stop       Stop LibreChat and the services of your override file (all data is kept)
  update     Back up, update to the newest reviewed release, go back if it does not start
             --check only looks, --yes, --allow-downgrade, --pin-file <file>
  signup     Show whether new people can create an account: signup [open|closed]
             --yes closes it also while there is no account
  status     Show the version, the address and the services
  logs       Show recent logs (known secrets removed, check before sharing)
             --tail <lines>, --follow, or the name of a service
  doctor     Look for common problems
  repair     Put back missing or changed installation files. Changes no data
             --from <backup.tar.gz> for a missing .env or pin.env
  backup     Save everything in one archive: backup [file] [--yes]
  restore    Bring back an archive: restore <backup.tar.gz>
             $BACKUP_WARNING
             --yes, --allow-version-change
             --use-backup-override  also use the override file of the backup
  version    Show the installed version, or say which work is unfinished
  help       Show this help

All commands accept --dir <path> for another install folder, and --verbose for every detail.
EOF
}

cli_main() {
  local cmd arg i
  # --verbose can stand anywhere. Plain mode shows everything anyway.
  for ((i = $#; i > 0; i--)); do
    arg="$1"
    shift
    if [ "$arg" = --verbose ]; then VERBOSE=1; else set -- "$@" "$arg"; fi
  done
  cmd="${1:-}"
  for arg in "$@" "${LIBRECHAT_DIR:-}" "${LIBRECHAT_BIN_DIR:-}" "${HOME:-}" "$PWD"; do refuse_line_break "$arg"; done
  [ "$#" -eq 0 ] || shift
  COMMAND="$cmd" ARGS=("$cmd" "$@")
  INSTALL_DIR="${LIBRECHAT_DIR:-$DEFAULT_INSTALL_DIR}"
  trap on_exit EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  case "$cmd" in
    __install) cmd_install "$@" ;;
    '') COMMAND=home; cmd_home || { COMMAND=help; cli_usage; } ;;
    # Home of another folder. In plain mode there is no home, and this stays an unknown command.
    --dir) COMMAND=home INSTALL_DIR="${1:-}"; if [ "$#" -ne 1 ] || ! cmd_home; then die "Unknown command: $cmd. Run: $(prog_name) help"; fi ;;
    signup) cmd_signup "$@" ;;
    start) cmd_start "$@" ;;
    stop) cmd_stop "$@" ;;
    update) cmd_update "$@" ;;
    status) cmd_status "$@" ;;
    logs) cmd_logs "$@" ;;
    doctor) cmd_doctor "$@" ;;
    repair) cmd_repair "$@" ;;
    backup) cmd_backup "$@" ;;
    restore) cmd_restore "$@" ;;
    version|--version|-v) cmd_version "$@" ;;
    help|--help|-h) cli_usage ;;
    *) die "Unknown command: $cmd. Run: $(prog_name) help" ;;
  esac
}

cli_main "$@"
LIBRECHAT_CLI_EOF

  bash "$tmp_cli" __install "$@"
}

main "$@"
