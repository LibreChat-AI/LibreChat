#!/usr/bin/env bash
set -euo pipefail

CHART_PATH="${CHART_PATH:-helm/librechat/Chart.yaml}"
DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"
BASE_REF="${BASE_REF:-refs/remotes/origin/${DEFAULT_BRANCH}}"
BACKFILL_FROM_VERSION="${BACKFILL_FROM_VERSION:-1.9.0}"
PUSH_TAGS="${PUSH_TAGS:-false}"
TAG_PREFIX="${TAG_PREFIX:-chart-}"
GITHUB_SERVER_URL="${GITHUB_SERVER_URL:-https://github.com}"
DISPATCH_WORKFLOW="${DISPATCH_WORKFLOW:-}"
RELEASE_EXISTING_TAG="${RELEASE_EXISTING_TAG:-}"
CHART_REGISTRY="${CHART_REGISTRY:-ghcr.io}"
# The repository the charts sit under, as helmcharts.yml names it; derived from the owner when unset.
CHART_REPOSITORY="${CHART_REPOSITORY:-}"
# Every chart helmcharts.yml publishes under one version.
RELEASE_CHARTS=(librechat librechat-rag-api)
# GitHub refuses a ref created by a token without the `workflows` permission when the commit holds
# workflow file changes; in practice, a workflow file version found at no branch or tag tip.
# GITHUB_TOKEN can never hold that permission, so a chart version bumped in the middle of a
# promotion that also changes workflows cannot be tagged from here.
WORKFLOW_REFUSAL='to create or update workflow'
SEMVER_REGEX='^(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(-[0-9A-Za-z-]+([.][0-9A-Za-z-]+)*)?([+][0-9A-Za-z-]+([.][0-9A-Za-z-]+)*)?$'

fail() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

git_auth_header() {
  token="$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')"
  printf 'AUTHORIZATION: basic %s' "$token"
}

git_with_auth() {
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    git -c "http.extraheader=$(git_auth_header)" "$@"
    return
  fi

  git "$@"
}

dispatch_release() {
  tag="$1"
  release_commit="${2:-}"

  if [ -z "$DISPATCH_WORKFLOW" ]; then
    return
  fi

  if [ -z "${GITHUB_REPOSITORY:-}" ]; then
    fail "GITHUB_REPOSITORY is required to dispatch ${DISPATCH_WORKFLOW}"
  fi

  if [[ ! "$GITHUB_REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    fail "Unexpected repository name: ${GITHUB_REPOSITORY}"
  fi

  if [[ ! "$DISPATCH_WORKFLOW" =~ ^[A-Za-z0-9_.-]+[.]ya?ml$ ]]; then
    fail "Unexpected workflow file: ${DISPATCH_WORKFLOW}"
  fi

  token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
  if [ -z "$token" ]; then
    fail "GH_TOKEN or GITHUB_TOKEN is required to dispatch ${DISPATCH_WORKFLOW}"
  fi

  command -v gh >/dev/null ||
    fail "GitHub CLI is required to dispatch ${DISPATCH_WORKFLOW}"

  release_inputs=(-f "chart_tag=${tag}")
  if [ -n "$release_commit" ]; then
    release_inputs+=(-f "chart_sha=${release_commit}")
  fi

  GH_TOKEN="$token" gh workflow run "$DISPATCH_WORKFLOW" \
    --repo "$GITHUB_REPOSITORY" \
    --ref "$DEFAULT_BRANCH" \
    "${release_inputs[@]}"
}

chart_repository() {
  chart="$1"
  if [ -n "$CHART_REPOSITORY" ]; then
    printf '%s/%s' "$CHART_REPOSITORY" "$chart"
    return
  fi

  if [[ ! "${GITHUB_REPOSITORY:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    fail "GITHUB_REPOSITORY is required to look up published charts"
  fi

  # Must match the repository helmcharts.yml publishes to; OCI names are lowercase.
  owner="${GITHUB_REPOSITORY%%/*}"
  printf '%s/librechat-chart/%s' "${owner,,}" "$chart"
}

# Succeeds when the registry holds the chart version and returns 1 when it does not. Anything
# else is an outage, and failing keeps it from being read as either answer.
chart_published() {
  chart="$1"
  version="$2"
  repository="$(chart_repository "$chart")" || exit 1
  token_url="https://${CHART_REGISTRY}/token?service=${CHART_REGISTRY}&scope=repository:${repository}:pull"
  credentials=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    credentials=(-u "x-access-token:${GITHUB_TOKEN}")
  fi

  registry_token="$(curl -fsS --max-time 30 "${credentials[@]}" "$token_url" | jq -er '.token')" ||
    fail "Unable to get a pull token for ${CHART_REGISTRY}/${repository}"

  # Helm stores SemVer build metadata with '_' because OCI tags cannot hold '+'.
  status="$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${registry_token}" \
    -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
    "https://${CHART_REGISTRY}/v2/${repository}/manifests/${version//+/_}")" ||
    fail "Unable to reach ${CHART_REGISTRY} for ${repository}:${version}"

  case "$status" in
    200) return 0 ;;
    404) return 1 ;;
    *) fail "Unexpected status ${status} from ${CHART_REGISTRY} for ${repository}:${version}" ;;
  esac
}

# helmcharts.yml publishes the charts of a version one after the other and skips those already out,
# so a run that stopped in between is finished by releasing the version again.
release_published() {
  for chart_name in "${RELEASE_CHARTS[@]}"; do
    chart_published "$chart_name" "$1" || return 1
  done
}

# The chart is the deliverable, so a version GitHub will not let this token tag is still released,
# once, from its commit. The tag is left for a maintainer whose credential can create it.
release_untagged() {
  tag="$1"
  commit="$2"
  version="${tag#${TAG_PREFIX}}"

  printf '::warning::GitHub refused %s at %s: this token cannot create a ref holding workflow file changes. A maintainer can run: git push origin %s:refs/tags/%s\n' \
    "$tag" "$(git rev-parse --short "$commit")" "$commit" "$tag"
  printf '%s\t%s\n' "$tag" "$commit" >>"$untagged_file"

  if [ -z "$DISPATCH_WORKFLOW" ]; then
    return
  fi

  if release_published "$version"; then
    printf 'Chart %s is already published; only %s is missing.\n' "$version" "$tag"
    return
  fi

  printf 'Dispatching release workflow for %s from %s.\n' "$version" "$commit"
  dispatch_release "$tag" "$commit"
}

summarize_untagged() {
  if [ ! -s "$untagged_file" ] || [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
    return
  fi

  {
    printf '### Chart tags a maintainer has to push\n\n'
    printf 'GitHub refuses these tags from the workflow token because the commits hold workflow file changes. The charts are released from the commits either way.\n\n'
    printf '```bash\n'
    while IFS="$(printf '\t')" read -r tag commit; do
      printf 'git push origin %s:refs/tags/%s\n' "$commit" "$tag"
    done <"$untagged_file"
    printf '```\n'
  } >>"$GITHUB_STEP_SUMMARY"
}

version_less_than() {
  left="${1%%[-+]*}"
  right="${2%%[-+]*}"

  IFS=. read -r left_major left_minor left_patch <<<"$left"
  IFS=. read -r right_major right_minor right_patch <<<"$right"

  if (( left_major != right_major )); then
    (( left_major < right_major ))
    return
  fi

  if (( left_minor != right_minor )); then
    (( left_minor < right_minor ))
    return
  fi

  (( left_patch < right_patch ))
}

validate_chart_tag() {
  tag="$1"
  version="${tag#${TAG_PREFIX}}"

  git check-ref-format "refs/tags/${tag}" >/dev/null ||
    fail "Refusing to use invalid tag ${tag}"

  if [[ "$tag" != "${TAG_PREFIX}"* || ! "$version" =~ $SEMVER_REGEX ]]; then
    fail "Chart tags must use the form ${TAG_PREFIX}<semver>, for example ${TAG_PREFIX}2.0.5"
  fi
}

dispatch_existing_tag() {
  tag="$1"

  if [ -z "$tag" ]; then
    return
  fi

  validate_chart_tag "$tag"

  if [ "$PUSH_TAGS" != "true" ]; then
    printf 'Would dispatch release workflow for existing %s.\n' "$tag"
    return
  fi

  if ! git_with_auth ls-remote --exit-code --tags origin "refs/tags/${tag}" >/dev/null 2>&1; then
    fail "Remote tag ${tag} does not exist"
  fi

  printf 'Dispatching release workflow for existing %s.\n' "$tag"
  dispatch_release "$tag"
}

chart_version_at() {
  git show "${1}:${CHART_PATH}" 2>/dev/null | awk '
    /^version:[[:space:]]*/ {
      value = $0
      sub(/^version:[[:space:]]*/, "", value)
      sub(/[[:space:]]*#.*/, "", value)
      gsub(/^[[:space:]"'\''"]+|[[:space:]"'\''"]+$/, "", value)
      print value
      exit
    }
  '
}

case "$PUSH_TAGS" in
  true | false) ;;
  *) fail "PUSH_TAGS must be true or false" ;;
esac

if [[ ! "$BACKFILL_FROM_VERSION" =~ $SEMVER_REGEX ]]; then
  fail "BACKFILL_FROM_VERSION must be a valid SemVer value"
fi

git rev-parse --verify "${BASE_REF}^{commit}" >/dev/null ||
  fail "Unable to resolve ${BASE_REF}; fetch ${DEFAULT_BRANCH} before running this script"

history_file="$(mktemp)"
versions_file="$(mktemp)"
seen_file="$(mktemp)"
missing_file="$(mktemp)"
untagged_file="$(mktemp)"
push_log="$(mktemp)"
cleanup() {
  rm -f "$history_file" "$versions_file" "$seen_file" "$missing_file" "$untagged_file" "$push_log"
}
trap cleanup EXIT

git log --first-parent --reverse --format=%H "$BASE_REF" -- "$CHART_PATH" >"$history_file"

if [ ! -s "$history_file" ]; then
  fail "No history found for ${CHART_PATH} on ${BASE_REF}"
fi

while IFS= read -r commit; do
  version="$(chart_version_at "$commit")"

  if [ -z "$version" ]; then
    continue
  fi

  if [[ ! "$version" =~ $SEMVER_REGEX ]]; then
    fail "${CHART_PATH} has invalid SemVer '${version}' at ${commit}"
  fi

  if version_less_than "$version" "$BACKFILL_FROM_VERSION"; then
    continue
  fi

  if grep -Fqx "$version" "$seen_file"; then
    continue
  fi

  printf '%s\n' "$version" >>"$seen_file"
  printf '%s\t%s\n' "$version" "$commit" >>"$versions_file"
done <"$history_file"

if [ ! -s "$versions_file" ]; then
  fail "No chart versions found in ${CHART_PATH}"
fi

while IFS="$(printf '\t')" read -r version commit; do
  tag="${TAG_PREFIX}${version}"

  validate_chart_tag "$tag"

  if git rev-parse --quiet --verify "refs/tags/${tag}" >/dev/null; then
    continue
  fi

  printf '%s\t%s\n' "$tag" "$commit" >>"$missing_file"
done <"$versions_file"

if [ ! -s "$missing_file" ]; then
  printf 'All chart versions on %s already have %s tags.\n' "$BASE_REF" "$TAG_PREFIX"
  dispatch_existing_tag "$RELEASE_EXISTING_TAG"
  exit 0
fi

while IFS="$(printf '\t')" read -r tag commit; do
  short_commit="$(git rev-parse --short "$commit")"

  if [ "$PUSH_TAGS" != "true" ]; then
    printf 'Would create %s at %s.\n' "$tag" "$short_commit"
    continue
  fi

  if git_with_auth ls-remote --exit-code --tags origin "refs/tags/${tag}" >/dev/null 2>&1; then
    printf 'Remote tag %s already exists; dispatching release workflow.\n' "$tag"
    dispatch_release "$tag"
    continue
  fi

  git tag "$tag" "$commit"

  pushed=true
  git_with_auth push origin "refs/tags/${tag}" 2>"$push_log" || pushed=false
  cat "$push_log" >&2

  if [ "$pushed" = true ]; then
    printf 'Created %s at %s.\n' "$tag" "$short_commit"
    dispatch_release "$tag"
    continue
  fi

  if git_with_auth ls-remote --exit-code --tags origin "refs/tags/${tag}" >/dev/null 2>&1; then
    printf 'Remote tag %s was created concurrently; dispatching release workflow.\n' "$tag"
    dispatch_release "$tag"
    continue
  fi

  git tag -d "$tag" >/dev/null

  if grep -Fq "$WORKFLOW_REFUSAL" "$push_log"; then
    release_untagged "$tag" "$commit"
    continue
  fi

  fail "Failed to push ${tag}"
done <"$missing_file"

summarize_untagged
dispatch_existing_tag "$RELEASE_EXISTING_TAG"
