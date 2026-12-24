#!/usr/bin/env bash
set -Eeuo pipefail

: "${GITHUB_SHA:?GITHUB_SHA is required}"
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]] || { echo 'GITHUB_SHA must be a full commit SHA.' >&2; exit 1; }
worker=stream-bullets
database=9d80f5b9-9099-4efc-9797-c5ca1314bfbf
# `pnpm build:production` writes the Build Output Specification here, with DEPLOYED_COMMIT set to this commit.
output=${BUILD_OUTPUT:-.cloudflare/output/v1}
# Each smoke check reads the page until it comes from the expected Worker version, at most this many times.
smoke_attempts=${SMOKE_ATTEMPTS:-12}
smoke_delay=${SMOKE_DELAY:-5}
# Each smoke check also stops after this many seconds, so a slow edge leaves the job time to roll back.
smoke_budget=${SMOKE_BUDGET:-300}

current_version() {
  pnpm exec wrangler deployments list --name "$worker" --json |
    jq -er 'sort_by(.created_on) | last | .versions | if length == 1 and .[0].percentage == 100 then .[0].version_id else error("A single active version is required for rollback") end'
}

# The commit in the X-StreamBullets-Revision header of a response, or nothing for a version without the header.
# sed exits 0 without a match, so a missing header does not trigger the ERR trap.
revision_of() {
  sed -En 's/^X-StreamBullets-Revision:[[:space:]]*([a-f0-9]{40})[[:space:]]*$/\1/Ip' <<< "$1" | tail -n 1
}

# Deploy only a production build of this commit: a wrong build would serve another revision or the test bindings.
build_mode=$(jq -er '.buildContext.mode' "$output/config.json")
built_worker=$(jq -er '.name' "$output/workers/default/worker.config.json")
built_commit=$(jq -er '.env.DEPLOYED_COMMIT.value' "$output/workers/default/worker.config.json")
if [[ "$build_mode" != prod || "$built_worker" != "$worker" || "$built_commit" != "$GITHUB_SHA" ]]; then
  echo "::error::Build Output is not the production build of $GITHUB_SHA. Run DEPLOYED_COMMIT=$GITHUB_SHA pnpm build:production." >&2
  exit 1
fi

previous_version=$(current_version)
[[ "$previous_version" =~ ^[a-f0-9-]{36}$ ]] || { echo 'Invalid rollback version.' >&2; exit 1; }
headers=$(curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 10 --max-time 30 \
  --header 'Cache-Control: no-cache' --dump-header - --output /dev/null https://streambullets.com/)
if ! grep -Eiq '^X-StreamBullets-Binary-Labels:[[:space:]]*1[[:space:]]*$' <<< "$headers"; then
  echo '::error::Deploy the binary-label compatible reader before applying migrations or deploying this Worker.' >&2
  exit 1
fi
# The revision the previous version serves: empty for a version from before the header.
previous_revision=$(revision_of "$headers")
if [[ "$previous_revision" == "$GITHUB_SHA" ]]; then
  echo '::error::Production already serves this commit, so the smoke check could not tell the versions apart.' >&2
  exit 1
fi
if [[ "$(current_version)" != "$previous_version" ]]; then
  echo '::error::The active Worker changed during compatibility verification. Retry deployment.' >&2
  exit 1
fi

pnpm exec cf d1 migrations apply "$database" --dir drizzle

# Both versions serve the landing page, so the content checks count only once the page comes from `expected`.
# Each return has its status: in the ERR trap, a bare `return` would give the status from before the trap.
smoke() {
  local expected=$1 page served attempt deadline=$((SECONDS + smoke_budget))
  for ((attempt = 1; attempt <= smoke_attempts && (attempt == 1 || SECONDS < deadline); attempt++)); do
    page=$(curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 10 --retry-max-time 60 \
      --max-time 30 --header 'Cache-Control: no-cache' --include https://streambullets.com/) || return 1
    served=$(revision_of "$page")
    if [[ "$served" == "$expected" ]]; then
      grep -Fq 'id="landing-title"' <<< "$page" || return 1
      curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 10 --retry-max-time 60 \
        --max-time 30 https://streambullets.com/fonts.css --output /dev/null || return 1
      # The signed-out landing page needs little or no D1. The streamer directory reads D1 through the API router.
      curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 10 --retry-max-time 60 \
        --max-time 30 --header 'Cache-Control: no-cache' https://streambullets.com/api/streamers --output /dev/null ||
        return 1
      return 0
    fi
    echo "Attempt $attempt: production serves revision ${served:-none}, not ${expected:-none} yet."
    sleep "$smoke_delay"
  done
  echo "::error::Production did not serve revision ${expected:-none} in time." >&2
  return 1
}

rollback() {
  local status=$?
  trap - ERR
  echo '::error::Deployment or smoke check failed. Restoring the previous Worker version.' >&2
  if ! pnpm exec wrangler rollback "$previous_version" --name "$worker" --yes --message "Failed smoke $GITHUB_SHA"; then
    echo '::error::Automatic rollback failed. Restore the Worker manually.' >&2
    exit "$status"
  fi
  if ! smoke "$previous_revision"; then
    echo '::error::Rollback smoke check failed. Check production immediately.' >&2
    exit "$status"
  fi
  echo '::notice::Previous Worker restored. D1 migrations were not reversed.'
  exit "$status"
}

trap rollback ERR
pnpm exec cf deploy --prebuilt --no-provision --message "commit $GITHUB_SHA"
smoke "$GITHUB_SHA"
trap - ERR
