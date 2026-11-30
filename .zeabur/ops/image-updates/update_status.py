import json
from datetime import datetime, timezone
from urllib.error import HTTPError

from api import kubernetes


STATUS_CONFIG = (
    "/api/v1/namespaces/zeabur-ops/configmaps/zeabur-image-update-status"
    "?fieldManager=zeabur-image-status"
)
SERVICE_NAMES = {
    "solace-mail/stalwart": ["stalwart-a", "stalwart-b"],
    "solace-mail/haproxy": ["solace-api", "notifications", "stalwart-a", "stalwart-b"],
    "solace-mail/traefik": ["solace-public-ingress"],
    "solace-mail/cloudflared": ["solace-public-ingress"],
    "solace-mail/redis": [
        "mail-redis", "mail-redis-replica", "mail-redis-sentinel-a",
        "mail-redis-sentinel-b", "mail-redis-sentinel-witness",
    ],
}


def now():
    return datetime.now(timezone.utc)


def report(target, state, **details):
    key = target.replace("/", "__")
    services = SERVICE_NAMES.get(target, [target.split("/", 1)[1]])
    entry = {"target": target, "services": services, "state": state,
             "checked_at": now().isoformat(), "policy": "review", **details}
    if target == "solace-mail/haproxy":
        entry["sidecar"] = "HAProxy"
    for attempt in range(4):
        status = kubernetes(STATUS_CONFIG)
        data = status.get("data") or {}
        prior = json.loads(data.get(key, "{}"))
        if state == "updated":
            entry["last_update"] = {"at": entry["checked_at"], "version": details.get("installed")}
            if details.get("image"):
                entry["last_update"]["image"] = details["image"]
        elif "last_update" in prior:
            entry["last_update"] = prior["last_update"]
        path = f"/data/{key}"
        change = [{"op": "test", "path": "/metadata/resourceVersion",
                   "value": status["metadata"]["resourceVersion"]}]
        if not status.get("data"):
            change.append({"op": "add", "path": "/data", "value": {}})
        change.append({"op": "add", "path": path, "value": json.dumps(entry, sort_keys=True)})
        try:
            kubernetes(STATUS_CONFIG, patch=change)
            print(json.dumps(entry, sort_keys=True), flush=True)
            return
        except HTTPError as error:
            if error.code not in (409, 422) or attempt == 3:
                raise
