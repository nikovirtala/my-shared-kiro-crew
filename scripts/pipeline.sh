#!/usr/bin/env bash
#
# The deploy pipeline's commands, for a person (docs/pipeline.md). Agents do not run these: an
# agent's AWS access is read-only, and `deploy` refuses run, unfreeze, forget and settings when
# ARK_AGENT is set.
#
#   ./scripts/pipeline.sh bootstrap --connection-arn ARN [--alarm-email EMAIL]
#                                                       deploy the pipeline stack, once (needs the settings in SSM)
#   ./scripts/pipeline.sh settings                      copy deploy.env's settings into SSM
#   ./scripts/pipeline.sh status                        frozen or not, the last good commit, the last runs, the tasks
#   ./scripts/pipeline.sh freeze "<why>"                stop merges from deploying
#   ./scripts/pipeline.sh unfreeze                      clear the freeze flag (after fixing what froze it)
#   ./scripts/pipeline.sh tasks                         the deployment tasks and which are done
#   ./scripts/pipeline.sh dry-run [<task>]              what a run would do now, or one task's dry run
#   ./scripts/pipeline.sh run <task>                    one task by hand, with YOUR credentials
#   ./scripts/pipeline.sh forget <task>                 put a done task back to pending
#   ./scripts/pipeline.sh simulate [--deployed]         the policy simulation of the pipeline's roles (read-only)
#
# It needs a named AWS profile (--profile, AWS_PROFILE in deploy.env, or exported) and refuses to run
# against another account than AWS_ACCOUNT_ID in deploy.env: the account id is never committed, so there
# is no default. Copied from kiro-remote's scripts/pipeline.sh; it differs in that: the Region, the stack's
# name and the settings' prefix come from pipeline/src/names.ts; there is no default account; credentials
# already in the environment (the agent sandbox's) stand in for a profile; the pipeline's CDK app is run
# from pipeline/.
#
set -euo pipefail

SCRIPT_SOURCE="${BASH_SOURCE[0]}"
while [ -h "$SCRIPT_SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SCRIPT_SOURCE")" >/dev/null 2>&1 && pwd)"
  SCRIPT_SOURCE="$(readlink "$SCRIPT_SOURCE")"
  [[ $SCRIPT_SOURCE != /* ]] && SCRIPT_SOURCE="$DIR/$SCRIPT_SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_SOURCE")" >/dev/null 2>&1 && pwd)"
REPO_ROOT="$(cd -P "$SCRIPT_DIR/.." >/dev/null 2>&1 && pwd)"
CONFIG_FILE="$REPO_ROOT/deploy.env"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }
usage() { sed -n '3,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

command -v node >/dev/null 2>&1 || die "'node' not found on PATH (mise install)."
command -v pnpm >/dev/null 2>&1 || die "'pnpm' not found on PATH (mise install)."
# The Region (src/main.ts's REGION), the pipeline stack and the settings' prefix: pipeline/src/names.ts.
NAMES="$(cd "$REPO_ROOT" && node pipeline/scripts/names.ts)" \
  || die "could not read the names from pipeline/src/names.ts (pnpm install first)."
read -r REGION PIPELINE_STACK SETTINGS_PREFIX <<< "$NAMES"

AWS_PROFILE_FLAG=""
CONNECTION_ARN=""
ALARM_EMAIL=""
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) shift; [ $# -gt 0 ] || die "--profile needs an argument"; AWS_PROFILE_FLAG="$1" ;;
    --profile=*) AWS_PROFILE_FLAG="${1#--profile=}" ;;
    --connection-arn) shift; [ $# -gt 0 ] || die "--connection-arn needs an argument"; CONNECTION_ARN="$1" ;;
    --connection-arn=*) CONNECTION_ARN="${1#--connection-arn=}" ;;
    --alarm-email) shift; [ $# -gt 0 ] || die "--alarm-email needs an argument"; ALARM_EMAIL="$1" ;;
    --alarm-email=*) ALARM_EMAIL="${1#--alarm-email=}" ;;
    -h|--help) usage; exit 0 ;;
    *) ARGS+=( "$1" ) ;;
  esac
  shift
done
[ "${#ARGS[@]}" -gt 0 ] || { usage >&2; exit 2; }
COMMAND="${ARGS[0]}"

[ -z "${ARK_AGENT:-}" ] || case "$COMMAND" in
  bootstrap|settings|unfreeze|run|forget) die "$COMMAND is for people: agents read the pipeline (status, tasks, dry-run, simulate) and never deploy, unfreeze or forget." ;;
esac

# deploy.env is read for AWS_PROFILE and AWS_ACCOUNT_ID, and by `settings`.
EXPORTED_PROFILE="${AWS_PROFILE:-${AWS_DEFAULT_PROFILE:-}}"
EXPORTED_ACCOUNT="${AWS_ACCOUNT_ID:-}"
if [ -f "$CONFIG_FILE" ]; then
  unset AWS_PROFILE
  set -a
  # shellcheck disable=SC1090
  . "$CONFIG_FILE"
  set +a
fi

RESOLVED_PROFILE="${AWS_PROFILE_FLAG:-${AWS_PROFILE:-$EXPORTED_PROFILE}}"
if [ -n "$RESOLVED_PROFILE" ]; then
  export AWS_PROFILE="$RESOLVED_PROFILE"
elif [ -z "${AWS_ACCESS_KEY_ID:-}${AWS_CONTAINER_CREDENTIALS_FULL_URI:-}${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:-}" ]; then
  die "no AWS profile set: use --profile NAME, AWS_PROFILE in deploy.env, or export AWS_PROFILE."
fi
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"
EXPECTED_ACCOUNT="${AWS_ACCOUNT_ID:-$EXPORTED_ACCOUNT}"
[ -n "$EXPECTED_ACCOUNT" ] || die "AWS_ACCOUNT_ID is not set: put the account id in deploy.env (never in a committed file)."

command -v aws >/dev/null 2>&1 || die "'aws' not found on PATH (AWS CLI v2)."
ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "could not verify the AWS identity (aws sso login --profile ${AWS_PROFILE:-NAME})."
[ "$ACTUAL_ACCOUNT" = "$EXPECTED_ACCOUNT" ] \
  || die "wrong AWS account: expected $EXPECTED_ACCOUNT but the credentials resolve to $ACTUAL_ACCOUNT."

deploy() { ( cd "$REPO_ROOT" && pnpm exec deploy "$@" ); }

case "$COMMAND" in
  settings)
    [ -f "$CONFIG_FILE" ] || die "no $CONFIG_FILE: copy deploy.env.example and fill it in first."
    ( cd "$REPO_ROOT" && pnpm install --frozen-lockfile )
    deploy settings --env-file "$CONFIG_FILE"
    ;;
  bootstrap)
    # The connection is made by hand (console handshake; CloudFormation cannot finish it): docs/setup.md.
    [ -n "$CONNECTION_ARN" ] || die "pass the connection: --connection-arn arn:aws:codeconnections:$REGION:$ACTUAL_ACCOUNT:connection/<id>
(create it and finish its handshake first: docs/setup.md)."
    [[ "$CONNECTION_ARN" =~ ^arn:aws:(codeconnections|codestar-connections):$REGION:$ACTUAL_ACCOUNT:connection/[0-9a-f-]{36}$ ]] \
      || die "not a connection ARN of this account in $REGION: $CONNECTION_ARN"
    STATUS="$(aws codeconnections get-connection --connection-arn "$CONNECTION_ARN" --query Connection.ConnectionStatus --output text 2>/dev/null || true)"
    [ "$STATUS" = "AVAILABLE" ] \
      || die "the connection is '${STATUS:-not found}', not AVAILABLE: finish its handshake in the console (Developer Tools > Settings > Connections > Update pending connection)."
    # The pipeline refuses to deploy without the REQUIRED settings, so check they are in SSM before it can run once.
    COUNT="$(aws ssm get-parameters-by-path --path "$SETTINGS_PREFIX" --query 'length(Parameters)' --output text)"
    [ "$COUNT" != "0" ] || die "no settings in SSM yet: run ./scripts/pipeline.sh settings first."
    CONTEXT=( -c "pipelineConnectionArn=$CONNECTION_ARN" )
    [ -z "$ALARM_EMAIL" ] || CONTEXT+=( -c "pipelineAlarmEmail=$ALARM_EMAIL" )
    log "deploy $PIPELINE_STACK ($REGION, account $ACTUAL_ACCOUNT)"
    ( cd "$REPO_ROOT" && pnpm install --frozen-lockfile )
    ( cd "$REPO_ROOT/pipeline" && CDK_DEFAULT_ACCOUNT="$ACTUAL_ACCOUNT" pnpm exec cdk deploy "$PIPELINE_STACK" --require-approval never "${CONTEXT[@]}" )
    log "Done. A merge to main (or Release change in the console) starts the first run."
    ;;
  status|unfreeze|tasks)
    deploy "$COMMAND"
    ;;
  freeze)
    [ "${#ARGS[@]}" -ge 2 ] || die 'say why: ./scripts/pipeline.sh freeze "<reason>"'
    deploy freeze "${ARGS[@]:1}"
    ;;
  dry-run)
    deploy dry-run "${ARGS[@]:1}"
    ;;
  run|forget)
    [ "${#ARGS[@]}" -ge 2 ] || die "$COMMAND needs a task id (see: ./scripts/pipeline.sh tasks)"
    deploy "$COMMAND" "${ARGS[1]}"
    ;;
  simulate)
    ( cd "$REPO_ROOT/pipeline" && pnpm exec cdk synth --quiet >/dev/null ) \
      && ( cd "$REPO_ROOT" && node pipeline/scripts/simulate-pipeline-policy.ts "${ARGS[@]:1}" )
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
