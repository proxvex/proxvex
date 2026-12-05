#!/bin/bash
# Create the Zitadel machine user "deployer-stack-refresh" with the scoped
# project role "stack-refresh" on the proxvex project. A JWT of this user
# may only call the deployer's stack-refresh endpoints:
#
#   POST /api/stack/:id/refresh-preview
#   POST /api/stack/:id/refresh          (also stores the new value)
#
# It cannot read stacks, install, or call anything else
# (backend/src/webapp/webapp-auth-middleware.mts decideJwtAccess). That makes
# it safe to hand to automation (an AI session, a provisioning script) that
# rotates one value and pushes it into the running containers, without
# root SSH and without the admin machine user deployer-cli.
#
# Run by the operator once (needs the deployer-cli credentials, which
# _lib.sh reads via SSH from the Zitadel LXC). Re-running rotates the client
# secret, so update the consumer afterwards.
#
# Usage:
#   ./production/setup-stack-refresh-client.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SCRIPT_DIR/_lib.sh"

PVE_HOST="${PVE_HOST:-pve1.cluster}"
DEPLOYER_URL="${DEPLOYER_URL:-https://proxvex:3443}"
ROLE_KEY="stack-refresh"
SVC_USERNAME="deployer-stack-refresh"

init_admin_pat "$PVE_HOST"
init_oidc_creds "$PVE_HOST"

if [ -z "${OIDC_ISSUER_URL:-}" ]; then
  echo "ERROR: OIDC issuer unknown (deployer-oidc.json not readable on ${PVE_HOST})." >&2
  exit 1
fi
ZITADEL_API_BASE="${OIDC_ISSUER_URL%/}"

# Management-API bearer: deployer-cli is ORG_OWNER, but its token must carry
# the Zitadel audience (a token for the proxvex project is rejected with
# AUTH-7fs1e). Falls back to the admin PAT on clusters that still have it.
MGMT_TOKEN=""
if [ -n "${OIDC_CLI_CLIENT_ID:-}" ] && [ -n "${OIDC_CLI_CLIENT_SECRET:-}" ]; then
  MGMT_TOKEN=$(curl -sk -X POST "${ZITADEL_API_BASE}/oauth/v2/token" \
    -u "${OIDC_CLI_CLIENT_ID}:${OIDC_CLI_CLIENT_SECRET}" \
    --data-urlencode "grant_type=client_credentials" \
    --data-urlencode "scope=openid urn:zitadel:iam:org:project:id:zitadel:aud" 2>/dev/null \
    | python3 -c 'import sys,json
try:
  print(json.load(sys.stdin).get("access_token",""))
except Exception:
  pass' 2>/dev/null)
fi
if [ -z "$MGMT_TOKEN" ]; then
  MGMT_TOKEN="${ZITADEL_ADMIN_PAT:-}"
fi
if [ -z "$MGMT_TOKEN" ]; then
  echo "ERROR: No Zitadel Management-API token (neither deployer-cli JWT nor admin PAT)." >&2
  exit 1
fi

zitadel_api() {
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -skL -X "$method" -H "Authorization: Bearer ${MGMT_TOKEN}" \
      -H "Content-Type: application/json" -d "$body" "${ZITADEL_API_BASE}${path}" 2>/dev/null
  else
    curl -skL -X "$method" -H "Authorization: Bearer ${MGMT_TOKEN}" \
      -H "Content-Type: application/json" "${ZITADEL_API_BASE}${path}" 2>/dev/null
  fi
}

echo "=== Setup ${SVC_USERNAME} in Zitadel (${ZITADEL_API_BASE}) ==="

# --- 1. proxvex project ---
PROJECT_RESPONSE=$(zitadel_api POST "/management/v1/projects/_search" \
  '{"queries":[{"nameQuery":{"name":"proxvex","method":"TEXT_QUERY_METHOD_EQUALS"}}]}')
PROJECT_ID=$(echo "$PROJECT_RESPONSE" | sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' | head -1)
if [ -z "$PROJECT_ID" ]; then
  echo "ERROR: 'proxvex' project not found. Response: $(echo "$PROJECT_RESPONSE" | head -c 300)" >&2
  exit 1
fi
echo "  proxvex project: ${PROJECT_ID}"

# --- 2. Role (idempotent) ---
ROLES_RESPONSE=$(zitadel_api POST "/management/v1/projects/${PROJECT_ID}/roles/_search" "{}")
if printf '%s' "$ROLES_RESPONSE" | grep -q "\"key\": *\"${ROLE_KEY}\""; then
  echo "  Role '${ROLE_KEY}' exists"
else
  RESP=$(zitadel_api POST "/management/v1/projects/${PROJECT_ID}/roles" \
    "{\"roleKey\":\"${ROLE_KEY}\",\"displayName\":\"Stack refresh only\",\"group\":\"deployer\"}")
  case "$RESP" in
    *'"details"'*|*'lreadyExists'*|*'already exists'*) echo "  Role '${ROLE_KEY}' created" ;;
    *) echo "ERROR: creating role failed: ${RESP}" >&2; exit 1 ;;
  esac
fi

# --- 3. Machine user (idempotent) ---
SVC_RESPONSE=$(zitadel_api POST "/management/v1/users/_search" \
  "{\"queries\":[{\"userNameQuery\":{\"userName\":\"${SVC_USERNAME}\",\"method\":\"TEXT_QUERY_METHOD_EQUALS\"}}]}")
SVC_USER_ID=$(echo "$SVC_RESPONSE" | sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' | head -1)
if [ -z "$SVC_USER_ID" ]; then
  CREATE_RESPONSE=$(zitadel_api POST "/management/v1/users/machine" \
    "{\"userName\":\"${SVC_USERNAME}\",\"name\":\"Deployer stack refresh\",\"accessTokenType\":\"ACCESS_TOKEN_TYPE_JWT\"}")
  SVC_USER_ID=$(echo "$CREATE_RESPONSE" | sed -n 's/.*"userId": *"\([^"]*\)".*/\1/p' | head -1)
  if [ -z "$SVC_USER_ID" ]; then
    echo "ERROR: creating machine user failed: ${CREATE_RESPONSE}" >&2
    exit 1
  fi
  echo "  Created machine user ${SVC_USER_ID}"
else
  echo "  Machine user exists: ${SVC_USER_ID}"
fi

# --- 4. Grant only the scoped role (never admin, never ORG_OWNER) ---
GRANT_RESPONSE=$(zitadel_api POST "/management/v1/users/${SVC_USER_ID}/grants" \
  "{\"projectId\":\"${PROJECT_ID}\",\"roleKeys\":[\"${ROLE_KEY}\"]}")
case "$GRANT_RESPONSE" in
  *'"userGrantId"'*) echo "  Granted '${ROLE_KEY}'" ;;
  *'lreadyExists'*|*'already exists'*|*'ALREADY_EXISTS'*) echo "  Grant already present" ;;
  *) echo "ERROR: grant failed: ${GRANT_RESPONSE}" >&2; exit 1 ;;
esac

# --- 5. Client secret (rotates on every run) ---
CRED_RESPONSE=$(zitadel_api PUT "/management/v1/users/${SVC_USER_ID}/secret")
CLIENT_ID=$(echo "$CRED_RESPONSE" | sed -n 's/.*"clientId": *"\([^"]*\)".*/\1/p' | head -1)
CLIENT_SECRET=$(echo "$CRED_RESPONSE" | sed -n 's/.*"clientSecret": *"\([^"]*\)".*/\1/p' | head -1)
if [ -z "$CLIENT_ID" ] || [ -z "$CLIENT_SECRET" ]; then
  echo "ERROR: generating client secret failed: ${CRED_RESPONSE}" >&2
  exit 1
fi

echo ""
echo "=== Done. Put these into the consumer's .env (not into git): ==="
echo ""
echo "  OCI_DEPLOYER_URL=${DEPLOYER_URL}"
echo "  OCI_DEPLOYER_ISSUER_URL=${ZITADEL_API_BASE}"
echo "  OCI_DEPLOYER_PROJECT_ID=${PROJECT_ID}"
echo "  OCI_DEPLOYER_CLIENT_ID=${CLIENT_ID}"
echo "  OCI_DEPLOYER_CLIENT_SECRET=${CLIENT_SECRET}"
echo ""
echo "Mint OCI_DEPLOYER_TOKEN (JWT, valid for hours) and refresh a stack value:"
echo ""
cat <<'USAGE'
  OCI_DEPLOYER_TOKEN=$(curl -fsS -X POST "$OCI_DEPLOYER_ISSUER_URL/oauth/v2/token" \
    -u "$OCI_DEPLOYER_CLIENT_ID:$OCI_DEPLOYER_CLIENT_SECRET" \
    -d grant_type=client_credentials \
    -d "scope=openid urn:zitadel:iam:org:project:id:${OCI_DEPLOYER_PROJECT_ID}:aud urn:zitadel:iam:org:projects:roles" \
    | jq -r .access_token)

  # veHost picks the PVE host; the deployer's selected context stays as is.
  curl -fsS -X POST "$OCI_DEPLOYER_URL/api/stack/<stackId>/refresh" \
    -H "Authorization: Bearer $OCI_DEPLOYER_TOKEN" -H "Content-Type: application/json" \
    -d '{"varName":"<NAME>","newValue":"<value>","veHost":"ubuntupve"}'
USAGE
