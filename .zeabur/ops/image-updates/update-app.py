import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError

from api import DIGEST, amd64_image, kubernetes, registry_manifest, registry_token, request
from inventory import image_owner
from update_status import report


def target(deployment, container):
    containers = deployment["spec"]["template"]["spec"]["containers"]
    if image_owner(deployment, containers) != "direct":
        raise ValueError("deployment image has another owner")
    index = next(index for index, entry in enumerate(containers) if entry["name"] == container)
    return index, containers[index]["image"]


def ready(deployment):
    replicas = deployment["spec"].get("replicas", 1)
    status = deployment.get("status", {})
    return (
        replicas > 0
        and status.get("observedGeneration") == deployment["metadata"]["generation"]
        and all(status.get(key) == replicas for key in
                ("replicas", "updatedReplicas", "readyReplicas", "availableReplicas"))
    )


def rollout_wait(path, container, image, generation, validate):
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        deployment = kubernetes(path)
        if target(deployment, container)[1] != image or deployment["metadata"]["generation"] != generation:
            raise RuntimeError("deployment changed during rollout")
        if ready(deployment):
            validate()
            return
        time.sleep(5)
    raise TimeoutError("deployment did not become ready")


def replace(path, deployment, container, expected_image, new_image):
    index, current = target(deployment, container)
    if current != expected_image:
        raise RuntimeError("deployment image changed")
    field = f"/spec/template/spec/containers/{index}"
    updated = kubernetes(path, patch=[
        {"op": "test", "path": "/metadata/resourceVersion",
         "value": deployment["metadata"]["resourceVersion"]},
        {"op": "test", "path": f"{field}/name", "value": container},
        {"op": "test", "path": f"{field}/image", "value": current},
        {"op": "replace", "path": f"{field}/image", "value": new_image},
    ])
    return updated["metadata"]["generation"]


def promote(path, deployment, container, old_image, candidate, validate):
    if not ready(deployment):
        raise RuntimeError("deployment is unhealthy before rollout")
    validate()
    generation = replace(path, deployment, container, old_image, candidate)
    print(json.dumps({"result": "rollout-started", "previous": old_image, "candidate": candidate}), flush=True)
    try:
        rollout_wait(path, container, candidate, generation, validate)
    except (OSError, RuntimeError, ValueError, KeyError, StopIteration):
        live = kubernetes(path)
        if live["metadata"]["generation"] != generation:
            raise RuntimeError("cannot roll back a concurrent deployment change") from None
        rollback = replace(path, live, container, candidate, old_image)
        rollout_wait(path, container, old_image, rollback, validate)
        print(json.dumps({"result": "rolled-back", "image": old_image}), flush=True)
        raise
    print(json.dumps({"result": "updated-and-validated", "image": candidate}))


def ente_health():
    html, headers = request("https://enteweb.roan.dev/", accept="text/html")
    asset = re.search(rb'(/_next/static/[a-zA-Z0-9_./%~-]+\.js)', html)
    if "text/html" not in headers.get("Content-Type", "") or asset is None:
        raise RuntimeError("Ente web returned unexpected HTML")
    script, _ = request("https://enteweb.roan.dev" + asset[1].decode("ascii"), accept="application/javascript")
    if not script:
        raise RuntimeError("Ente web returned an empty asset")
    body, _ = request("https://ente.roan.dev/ping")
    response = json.loads(body)
    if not isinstance(response, dict) or response.get("message") != "pong":
        raise RuntimeError("Ente API did not respond with pong")


def ente(approved_digest=None):
    service = "ente/ente-web"
    path = "/apis/apps/v1/namespaces/ente/deployments/ente-web"
    deployment = kubernetes(path)
    current = target(deployment, "ente-web")[1]
    if not re.fullmatch(rf"ghcr\.io/ente/web@{DIGEST}", current):
        raise ValueError("unexpected Ente image family")
    token = registry_token("ghcr.io", "ente/web")
    manifest, digest = registry_manifest("ghcr.io", "ente/web", "latest", token)
    platform = amd64_image(manifest)
    details = {"installed": current.split("@")[-1], "available": digest, "policy": "review"}
    if current.split("@")[-1] in {digest, platform}:
        ente_health()
        report(service, "current", **details)
        return
    candidate = f"ghcr.io/ente/web@{digest}"
    if approved_digest is None:
        ente_health()
        report(service, "needs-review", reason="Rolling upstream tag requires a tested canary", **details)
        return
    if digest != approved_digest:
        raise ValueError("Ente upstream moved since the candidate was tested")
    report(service, "updating", **details)
    try:
        promote(path, deployment, "ente-web", current, candidate, ente_health)
    except (OSError, RuntimeError, KeyError, ValueError):
        report(service, "failed", **details)
        raise
    report(service, "updated", **dict(details, installed=digest))


def nginx_readiness():
    body, _ = request("http://error-pages.demo.svc.cluster.local:8080/healthz", accept="text/plain")
    if not body:
        raise RuntimeError("demo error pages health check was empty")


def nginx():
    service = "demo/error-pages"
    path = "/apis/apps/v1/namespaces/demo/deployments/error-pages"
    deployment = kubernetes(path)
    current = target(deployment, "nginx")[1]
    repo = "nginxinc/nginx-unprivileged"
    image = f"docker.io/{repo}"
    match = re.fullmatch(rf"{re.escape(image)}:1\.31\.(\d+)-alpine-slim@({DIGEST})", current)
    if not match:
        raise ValueError("unexpected NGINX image family")
    candidates = []
    for page in range(1, 21):
        body, _ = request(
            f"https://hub.docker.com/v2/repositories/{repo}/tags?page_size=100&name=1.31.&page={page}",
        )
        tags = json.loads(body)
        for item in tags["results"]:
            tag = re.fullmatch(r"1\.31\.(\d+)-alpine-slim", item["name"])
            if tag and int(tag[1]) > int(match[1]):
                candidates.append((int(tag[1]), item))
        if not tags.get("next"):
            break
    else:
        raise ValueError("NGINX release feed exceeded the page limit")
    if not candidates:
        nginx_readiness()
        report(service, "current", installed=f"1.31.{match[1]}", policy="automatic")
        return
    _, release = max(candidates, key=lambda entry: entry[0])
    published = datetime.fromisoformat(release["tag_last_pushed"])
    version = release["name"].removesuffix("-alpine-slim")
    details = {"installed": f"1.31.{match[1]}", "available": version, "policy": "automatic"}
    if datetime.now(timezone.utc) - published < timedelta(days=3):
        report(service, "scheduled", not_before=(published + timedelta(days=3)).isoformat(),
               window="06:30 Europe/Amsterdam", **details)
        return
    registry = "registry-1.docker.io"
    token = registry_token(registry, repo)
    manifest, digest = registry_manifest(registry, repo, release["name"], token)
    amd64_image(manifest)
    if release["digest"] != digest:
        raise ValueError("NGINX tag moved during inspection")
    report(service, "updating", **details)
    try:
        promote(path, deployment, "nginx", current, f"{image}:{release['name']}@{digest}", nginx_readiness)
    except (OSError, RuntimeError, KeyError, ValueError):
        report(service, "failed", **details)
        raise
    report(service, "updated", **dict(details, installed=version))


if __name__ == "__main__":
    try:
        if sys.argv[1] == "ente":
            ente(*sys.argv[2:])
        elif sys.argv[1:] == ["nginx"]:
            nginx()
        else:
            raise ValueError("unknown deployment")
    except HTTPError as error:
        print(f"Image update failed: HTTP status {error.code}", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, RuntimeError, KeyError, StopIteration, TypeError) as error:
        print(f"Image update failed: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
