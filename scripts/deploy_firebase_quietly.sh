#!/usr/bin/env bash
set +x
set -uo pipefail

mode=$1
(
  set -e
  umask 077
  [[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
  scratch=$(mktemp -d "$RUNNER_TEMP/edge-deploy.XXXXXXXX")
  trap 'rm -rf -- "$scratch"' EXIT
  trap 'exit 1' HUP INT TERM

  export CLOUDSDK_CONFIG="$scratch/gcloud"
  export NPM_CONFIG_CACHE="$scratch/npm"
  export GOOGLE_APPLICATION_CREDENTIALS="$scratch/oidc.json"
  export CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE="$GOOGLE_APPLICATION_CREDENTIALS"
  mkdir "$scratch/checkout"
  expected_source_commit=$GITHUB_SHA
  verify_existing=0
  if [[ "$mode" == functions && "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/heads/main ]]; then
    before=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).before || "")')
    released_tree=$(git rev-parse HEAD:functions)
    merged_candidate=$(git rev-parse --verify HEAD^2 2>/dev/null || true)
    if [[ "$before" == b8112f894b366fb8ce65b410fd5917da6f2c26ea && "$released_tree" == 93f966822d4959351724a144737c2d2378f4d754 ]] ||
       [[ -n "${EDGE_VERIFIED_DEPENDENCY_HEAD:-}" && "$merged_candidate" == "$EDGE_VERIFIED_DEPENDENCY_HEAD" ]]; then
      [[ "$before" == b8112f894b366fb8ce65b410fd5917da6f2c26ea && "$released_tree" == 93f966822d4959351724a144737c2d2378f4d754 ]]
      case "$EDGE_FUNCTIONS" in
        closingOddsScheduler,syncOddsBr|syncOddsBr,closingOddsScheduler) ;;
        *) exit 1 ;;
      esac
      read -r current_parent first_parent merged_head extra <<< "$(git rev-list --parents -n1 "$GITHUB_SHA")"
      [[ "$current_parent" == "$GITHUB_SHA" && "$first_parent" == b8112f894b366fb8ce65b410fd5917da6f2c26ea && -z "$extra" ]]
      [[ "${EDGE_VERIFIED_DEPENDENCY_HEAD:-}" =~ ^[0-9a-f]{40}$ && "$merged_head" == "$EDGE_VERIFIED_DEPENDENCY_HEAD" ]]
      expected_source_commit=1fa6e3f091138f74b7546217a4431c4a78b81783
      verify_existing=1
      git ls-tree -r --name-only HEAD functions > "$scratch/function-paths"
    fi
  fi
  git archive HEAD | tar -x -C "$scratch/checkout"
  cd "$scratch/checkout"

  case "$mode" in
    rules) target=firestore:rules ;;
    functions)
      target="$EDGE_FIREBASE_ONLY"
      printf '%s\n' "$expected_source_commit" > functions/.deploy_commit
      npm --prefix functions ci
      ;;
    *) exit 1 ;;
  esac

  oidc_url=$(node -e '
    const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
    url.searchParams.set("audience", "https://iam.googleapis.com/" + process.env.EDGE_WIF_PROVIDER);
    process.stdout.write(url.href);
  ')
  gcloud --quiet iam workload-identity-pools create-cred-config "$EDGE_WIF_PROVIDER" \
    --service-account="$EDGE_DEPLOY_SERVICE_ACCOUNT" \
    --credential-source-url="$oidc_url" \
    --credential-source-headers="Authorization=Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    --credential-source-type=json --credential-source-field-name=value \
    --output-file="$GOOGLE_APPLICATION_CREDENTIALS"

  if [[ "$verify_existing" -eq 0 ]]; then
    npx -y firebase-tools@latest deploy --non-interactive --project "$EDGE_FIREBASE_PROJECT" --only "$target"
  fi

  if [[ "$mode" == functions ]]; then
    IFS=',' read -ra functions <<< "$EDGE_FUNCTIONS"
    [[ ${#functions[@]} -gt 0 ]]
    for fn in "${functions[@]}"; do
      source_uri=$(gcloud --quiet functions describe "$fn" --gen2 \
        --region="$EDGE_FUNCTIONS_REGION" --project="$EDGE_FIREBASE_PROJECT" --format=json |
        node -e '
          const doc = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          const source = doc.buildConfig.sourceProvenance?.resolvedStorageSource;
          if (doc.state !== "ACTIVE" || !source?.bucket || !source.object || !source.generation) process.exit(1);
          process.stdout.write("gs://" + source.bucket + "/" + source.object + "#" + source.generation);
        ')
      gcloud --quiet storage cp "$source_uri" "$scratch/source.zip"
      deployed_sha=$(unzip -p "$scratch/source.zip" .deploy_commit | tr -d '\r\n')
      [[ "$deployed_sha" == "$expected_source_commit" ]]
      if [[ "$verify_existing" -eq 1 ]]; then
        python3 - "$scratch/source.zip" "$scratch/function-paths" <<'PY'
from pathlib import Path, PurePosixPath
from sys import argv
from zipfile import ZipFile
manifest = Path(argv[2]).read_text(encoding="utf-8").splitlines()
assert len(manifest) == len(set(manifest)) and all(x.startswith("functions/") for x in manifest)
expected = {x.removeprefix("functions/"): Path(x).read_bytes() for x in manifest}
expected[".deploy_commit"] = Path("functions/.deploy_commit").read_bytes()
with ZipFile(argv[1]) as src:
    observed = {}
    for entry in src.infolist():
        if entry.is_dir():
            continue
        path = entry.filename.removeprefix("source/")
        parts = PurePosixPath(path).parts
        assert path and not path.startswith("/") and ".." not in parts and path not in observed
        observed[path] = src.read(entry)
    assert observed == expected
PY
      fi
    done
  fi
) >/dev/null 2>&1
status=$?

printf 'SHA %s\n' "$GITHUB_SHA"
if [[ "$status" -eq 0 ]]; then
  printf 'Validacao: passou\n'
else
  printf '::error::Validacao falhou.\n'
  exit 1
fi
