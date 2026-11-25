import hashlib
import json
import re
import ssl
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener


SERVICE_ACCOUNT = Path("/var/run/secrets/kubernetes.io/serviceaccount")
MEDIA_TYPES = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
))
DIGEST = r"sha256:[a-f0-9]{64}"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(url, *, token=None, accept="application/json", context=None, patch=None):
    headers = {"Accept": accept, "User-Agent": "ZeaburImageCheck/1.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if patch is not None:
        headers["Content-Type"] = "application/json-patch+json"
    opener = build_opener(NoRedirect(), HTTPSHandler(context=context))
    payload = json.dumps(patch).encode() if patch is not None else None
    method = "PATCH" if patch is not None else "GET"
    with opener.open(Request(url, payload, headers, method=method), timeout=15) as response:
        body = response.read(2_000_001)
        if len(body) > 2_000_000:
            raise ValueError("response too large")
        return body, response.headers


def kubernetes(path, *, patch=None):
    token = (SERVICE_ACCOUNT / "token").read_text().strip()
    context = ssl.create_default_context(cafile=str(SERVICE_ACCOUNT / "ca.crt"))
    body, _ = request(f"https://kubernetes.default.svc{path}", token=token, context=context, patch=patch)
    return json.loads(body)


def pages(path):
    base = path + ("&" if "?" in path else "?") + "limit=10"
    page_path = base
    while True:
        page = kubernetes(page_path)
        yield from page["items"]
        continuation = page["metadata"].get("continue")
        if not continuation:
            return
        page_path = base + "&" + urlencode({"continue": continuation})


def registry_token(registry, repository):
    auth_hosts = {
        "ghcr.io": ("https://ghcr.io/token", "ghcr.io"),
        "registry-1.docker.io": ("https://auth.docker.io/token", "registry.docker.io"),
    }
    url, service = auth_hosts[registry]
    body, _ = request(url + "?" + urlencode({"service": service, "scope": f"repository:{repository}:pull"}))
    return json.loads(body)["token"]


def registry_manifest(registry, repository, ref, token):
    body, headers = request(
        f"https://{registry}/v2/{repository}/manifests/{ref}", token=token, accept=MEDIA_TYPES,
    )
    digest = headers.get("Docker-Content-Digest")
    if digest != f"sha256:{hashlib.sha256(body).hexdigest()}":
        raise ValueError("registry digest mismatch")
    return json.loads(body), digest


def amd64_image(manifest):
    image = next(
        (entry["digest"] for entry in manifest["manifests"]
         if entry.get("platform", {}).get("os") == "linux"
         and entry.get("platform", {}).get("architecture") == "amd64"),
        "",
    )
    if not re.fullmatch(DIGEST, image):
        raise ValueError("image has no linux/amd64 manifest")
    return image
