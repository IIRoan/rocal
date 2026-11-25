import hashlib
import json
import re
import ssl
import sys
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener


REPOSITORY = "cloudnative-pg/postgresql"
SERVICE_ACCOUNT = Path("/var/run/secrets/kubernetes.io/serviceaccount")
MANIFEST_TYPES = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
))


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def get_json(url, *, token=None, accept="application/json", context=None):
    headers = {"Accept": accept}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    opener = build_opener(NoRedirect(), HTTPSHandler(context=context))
    with opener.open(Request(url, headers=headers), timeout=15) as response:
        body = response.read(2_000_001)
        if len(body) > 2_000_000:
            raise ValueError("response too large")
        return json.loads(body), response.headers.get("Docker-Content-Digest"), body


def check(namespace, name, major):
    cluster_url = (
        "https://kubernetes.default.svc/apis/postgresql.cnpg.io/v1"
        f"/namespaces/{namespace}/clusters/{name}"
    )
    ca = ssl.create_default_context(cafile=str(SERVICE_ACCOUNT / "ca.crt"))
    cluster, _, _ = get_json(
        cluster_url, token=(SERVICE_ACCOUNT / "token").read_text().strip(), context=ca,
    )
    spec, status = cluster["spec"], cluster["status"]
    current = spec["imageName"]
    repository = f"ghcr.io/{REPOSITORY}"
    if not re.fullmatch(rf"{re.escape(repository)}:{major}(?:\.\d+)?-standard-trixie@sha256:[0-9a-f]{{64}}", current):
        raise ValueError("unexpected PostgreSQL image family")
    if status["pgDataImageInfo"]["majorVersion"] != int(major):
        raise ValueError("unexpected running PostgreSQL major")

    releases, _, _ = get_json("https://www.postgresql.org/versions.json")
    release = next(item for item in releases if item["major"] == major)
    minor = release["latestMinor"]
    if not release["supported"] or not re.fullmatch(r"\d+", minor):
        raise ValueError("no supported PostgreSQL release")
    version = f"{major}.{minor}"
    tag = f"{version}-standard-trixie"
    query = urlencode({"service": "ghcr.io", "scope": f"repository:{REPOSITORY}:pull"})
    auth, _, _ = get_json(f"https://ghcr.io/token?{query}")
    manifest, digest, body = get_json(
        f"https://ghcr.io/v2/{REPOSITORY}/manifests/{tag}",
        token=auth["token"], accept=MANIFEST_TYPES,
    )
    if digest != f"sha256:{hashlib.sha256(body).hexdigest()}":
        raise ValueError("registry digest mismatch")
    amd64 = {
        entry["digest"] for entry in manifest["manifests"]
        if (entry.get("platform", {}).get("os"), entry.get("platform", {}).get("architecture"))
        == ("linux", "amd64")
    }
    if not amd64:
        raise ValueError("candidate image has no linux/amd64 manifest")

    print(json.dumps({
        "mode": "report-only",
        "target": f"{namespace}/{name}",
        "current": current,
        "ready_instances": status.get("readyInstances", 0),
        "published": release["relDate"],
        "candidate": f"{repository}:{tag}@{digest}",
        "result": "current" if current.split("@")[-1] in {digest, *amd64} else "different-digest",
    }))


if __name__ == "__main__":
    try:
        check(*sys.argv[1:])
    except (OSError, ValueError, KeyError, StopIteration, TypeError) as error:
        print(f"PostgreSQL image check failed: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
