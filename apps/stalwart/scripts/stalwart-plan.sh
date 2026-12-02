#!/bin/sh
# Apply, snapshot, or diff Stalwart desired-state NDJSON using stalwart-cli only.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
PLAN_DIR="${STALWART_PLAN_DIR:-$ROOT/stalwart/plan}"
TYPES_FILE="${STALWART_TYPES_FILE:-$ROOT/stalwart/types.txt}"
STALWART_URL="${STALWART_URL:-https://mail.solace.onl}"
STALWART_TOKEN="${STALWART_TOKEN:-${STALWART_ADMIN_TOKEN:-}}"
DOMAIN_ID="${STALWART_DOMAIN_ID:-b}"

usage() {
	printf 'usage: %s apply|dry-run|snapshot|drift|dns-publish [--write DIR]\n' "$(basename "$0")" >&2
	exit 2
}

[ -n "${STALWART_TOKEN}" ] || {
	printf 'STALWART_TOKEN or STALWART_ADMIN_TOKEN is required\n' >&2
	exit 1
}

cli() {
	stalwart-cli --url "$STALWART_URL" --api-key "$STALWART_TOKEN" "$@"
}

concat_plan() {
	[ -d "$PLAN_DIR" ] || {
		printf 'missing plan dir: %s\n' "$PLAN_DIR" >&2
		exit 1
	}
	cat "$PLAN_DIR"/*.ndjson
}

snapshot_types() {
	# shellcheck disable=SC2046
	cli snapshot $(grep -v '^[[:space:]]*$' "$TYPES_FILE") \
		--allow-unresolved Tenant,Certificate,Account,DkimSignature,MtaRoute,PublicKey,Directory,Role \
		--quiet "$@"
}

cmd="${1:-}"
[ -n "$cmd" ] || usage
shift || true

write_dir=""
while [ "$#" -gt 0 ]; do
	case "$1" in
		--write)
			write_dir="${2:-}"
			[ -n "$write_dir" ] || usage
			shift 2
			;;
		*)
			usage
			;;
	esac
done

case "$cmd" in
	apply)
		tmp="$(mktemp)"
		concat_plan >"$tmp"
		cli apply --file "$tmp"
		rm -f "$tmp"
		cli create Action/ReloadSettings --json '{}' >/dev/null
		;;
	dry-run)
		tmp="$(mktemp)"
		concat_plan >"$tmp"
		cli apply --file "$tmp" --dry-run
		rm -f "$tmp"
		;;
	snapshot)
		if [ -n "$write_dir" ]; then
			mkdir -p "$write_dir"
			snapshot_types --output "$write_dir/snapshot.ndjson"
			printf 'wrote %s/snapshot.ndjson\n' "$write_dir"
		else
			snapshot_types
		fi
		;;
	drift)
		live="$(mktemp)"
		want="$(mktemp)"
		snapshot_types --output "$live"
		concat_plan >"$want"
		node - "$live" "$want" <<'NODE'
const fs = require("node:fs");
const load = (p) => fs.readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const index = (ops) => {
  const out = new Map();
  for (const op of ops) {
    const obj = op.object;
    const val = op.value;
    if (op["@type"] === "update") {
      out.set(`${obj}\0_singleton`, val);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      for (const [cid, body] of Object.entries(val)) {
        const key = body && typeof body === "object" ? (body.name || body.url || body.description || cid) : null;
        out.set(`${obj}\0${key}`, body);
      }
    }
  }
  return out;
};
const live = index(load(process.argv[2]));
const want = index(load(process.argv[3]));
const missing = [...want.keys()].filter((k) => !live.has(k)).sort();
const extra = [...live.keys()].filter((k) => !want.has(k)).sort();
console.log(`plan objects: ${want.size}  live snapshot objects: ${live.size}`);
if (missing.length) {
  console.log("in plan, not in snapshot:");
  for (const item of missing) console.log(`  ${item.replace("\0", " ")}`);
}
if (extra.length) {
  console.log("in snapshot, not in plan (ok for unmanaged types):");
  for (const item of extra) console.log(`  ${item.replace("\0", " ")}`);
}
if (missing.length) process.exit(1);
console.log("no missing plan objects in live snapshot");
NODE
		status=$?
		rm -f "$live" "$want"
		exit "$status"
		;;
	dns-publish)
		due="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
		cli create Task/DnsManagement \
			--field "domainId=${DOMAIN_ID}" \
			--field 'updateRecords={"dkim":true,"dmarc":true,"tlsRpt":true,"srv":true}' \
			--field "status={\"@type\":\"Pending\",\"due\":\"${due}\"}"
		;;
	*)
		usage
		;;
esac
