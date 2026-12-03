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
		trap 'rm -f "$live" "$want"' EXIT
		snapshot_types --output "$live"
		concat_plan >"$want"
		jq -nr --slurpfile live "$live" --slurpfile want "$want" '
			def names: map(.object as $object
				| if ."@type" == "update" then "_singleton"
				  else .value | objects | to_entries[] | (.value | objects | .name // .url // .description) // .key end
				| "  \($object) \(.)") | unique;
			($live | names) as $live | ($want | names) as $want | ($want - $live) as $missing | ($live - $want) as $extra
			| "plan objects: \($want | length)  live snapshot objects: \($live | length)",
			  (select($missing[0]) | "in plan, not in snapshot:", $missing[]),
			  (select($extra[0]) | "in snapshot, not in plan (ok for unmanaged types):", $extra[]),
			  if $missing[0] then "" | halt_error(1) else "no missing plan objects in live snapshot" end'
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
