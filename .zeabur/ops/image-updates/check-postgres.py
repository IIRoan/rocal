import html
import json
import re
import sys
import time
from datetime import datetime, timedelta

from api import DIGEST, amd64_image, kubernetes, pages, registry_manifest, registry_token, request
from inventory import image_owner
from update_status import now, report


REGISTRY = "ghcr.io"
REPOSITORY = "cloudnative-pg/postgresql"
IMAGE = f"{REGISTRY}/{REPOSITORY}"
VERSION = "org.opencontainers.image.version"
PRODUCTION = {
    ("demo", "postgres"): ("06:10 Europe/Amsterdam", "https://demo.roan.dev/"),
}


def migration_is_routine(document, major, current_minor, version):
    prefix = "RELEASE-" + version.replace(".", "-")
    _, start, text = document.partition(f'id="{prefix}-MIGRATION"')
    migration, end, _ = text.partition(f'id="{prefix}-CHANGES"')
    if not start or not end:
        return False
    migration = migration.split(">", 1)[-1].rsplit("<", 1)[0]
    paragraph_pattern = r"<p(?:\s[^>]*)?>(.*?)</p>"
    remainder = re.sub(r"<h[1-6][^>]*>.*?</h[1-6]>", "", migration, flags=re.DOTALL)
    remainder = re.sub(paragraph_pattern, "", remainder, flags=re.DOTALL)
    if html.unescape(re.sub(r"<[^>]+>", "", remainder)).strip():
        return False
    paragraphs = [
        " ".join(html.unescape(re.sub(r"<[^>]+>", "", paragraph)).split())
        for paragraph in re.findall(paragraph_pattern, migration, re.DOTALL)
    ]
    if not paragraphs or paragraphs[0] != f"A dump/restore is not required for those running {major}.X.":
        return False
    for paragraph in paragraphs[1:]:
        reference = re.fullmatch(
            rf"(?:Also, if|If) you are upgrading from a version earlier than {major}\.(\d+), see Section [\w.]+\.",
            paragraph,
        )
        if not reference or int(reference[1]) > current_minor:
            return False
    return True


def healthy(cluster, image):
    spec, status = cluster["spec"], cluster.get("status", {})
    conditions = {item["type"]: item["status"] for item in status.get("conditions", [])}
    return (
        spec["imageName"] == image
        and status.get("image") == image
        and status.get("pgDataImageInfo", {}).get("image") == image
        and status.get("readyInstances") == spec["instances"]
        and conditions.get("Ready") == "True"
        and conditions.get("ContinuousArchiving") == "True"
        and conditions.get("LastBackupSucceeded") == "True"
    )


def recent_backup(namespace, name):
    return any(
        backup["spec"]["cluster"]["name"] == name
        and backup.get("status", {}).get("phase") == "completed"
        and backup["status"].get("backupId")
        and now() - timedelta(hours=30) <= datetime.fromisoformat(backup["status"]["stoppedAt"]) <= now()
        for backup in pages(f"/apis/postgresql.cnpg.io/v1/namespaces/{namespace}/backups")
    )


def promote(path, cluster, image, health_url):
    request(health_url)
    old_image = cluster["spec"]["imageName"]
    kubernetes(path, patch=[
        {"op": "test", "path": "/metadata/resourceVersion", "value": cluster["metadata"]["resourceVersion"]},
        {"op": "test", "path": "/spec/imageName", "value": old_image},
        {"op": "replace", "path": "/spec/imageName", "value": image},
    ])
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        live = kubernetes(path)
        if live["spec"]["imageName"] != image:
            raise RuntimeError("database image changed during rollout")
        if healthy(live, image):
            request(health_url)
            return
        time.sleep(5)
    raise TimeoutError("database rollout did not become healthy")


def check(namespace, name, major, mode="report"):
    path = f"/apis/postgresql.cnpg.io/v1/namespaces/{namespace}/clusters/{name}"
    target = f"{namespace}/{name}"
    policy = PRODUCTION.get((namespace, name)) if mode == "automatic" else None
    cluster = kubernetes(path)
    current, status = cluster["spec"]["imageName"], cluster["status"]
    match = re.fullmatch(rf"{re.escape(IMAGE)}:{major}(?:\.\d+)?-standard-trixie@({DIGEST})", current)
    if not match or status["pgDataImageInfo"]["majorVersion"] != int(major):
        raise ValueError("unexpected PostgreSQL image family or running major")
    body, _ = request("https://www.postgresql.org/versions.json")
    release = next(item for item in json.loads(body) if item["major"] == major)
    minor = release["latestMinor"]
    if not release["supported"] or not re.fullmatch(r"\d+", minor):
        raise ValueError("no supported PostgreSQL release")
    version = f"{major}.{minor}"
    tag = f"{version}-standard-trixie"
    token = registry_token(REGISTRY, REPOSITORY)
    manifest, digest = registry_manifest(REGISTRY, REPOSITORY, tag, token)
    if manifest["annotations"][VERSION] != version:
        raise ValueError("unexpected candidate PostgreSQL version")
    platform = amd64_image(manifest)
    current_manifest, _ = registry_manifest(REGISTRY, REPOSITORY, match[1], token)
    current_version = current_manifest["annotations"][VERSION]
    current_minor = re.fullmatch(rf"{major}\.(\d+)", current_version)
    if not current_minor:
        raise ValueError("unexpected current PostgreSQL version")
    installed, available = int(current_minor[1]), int(minor)
    candidate = f"{IMAGE}:{tag}@{digest}"
    notes = f"https://www.postgresql.org/docs/release/{version}/"
    details = {"installed": current_version, "available": version, "image": current,
               "candidate": candidate, "release_notes": notes, "policy": "automatic" if policy else "review"}
    if installed >= available:
        state = "current" if installed == available else "ahead-of-release-feed"
        if installed == available and match[1] not in {digest, platform}:
            state = "same-version-rebuild"
        report(target, state, **details)
        return
    if not policy or image_owner(cluster, [{"name": "postgres", "image": current}]) != "direct":
        report(target, "needs-review", reason="Deployment owner must approve the change", **details)
        return
    document, _ = request(notes, accept="text/html")
    if available != installed + 1 or not migration_is_routine(document.decode(), major, installed, version):
        report(target, "needs-review", reason="Release notes or skipped versions require review", **details)
        return
    window, health_url = policy
    ready_at = datetime.fromisoformat(manifest["annotations"]["org.opencontainers.image.created"]) + timedelta(days=3)
    if now() < ready_at:
        report(target, "scheduled", not_before=ready_at.isoformat(), window=window, **details)
        return
    if not healthy(cluster, current) or not recent_backup(namespace, name):
        report(target, "blocked", reason="Healthy database and a recent successful backup required", **details)
        return
    report(target, "updating", window=window, **details)
    try:
        promote(path, cluster, candidate, health_url)
    except (OSError, RuntimeError, KeyError, ValueError):
        report(target, "failed", reason="Check the rollout Job and database before retrying", **details)
        raise
    report(target, "updated", **dict(details, installed=version, image=candidate))


if __name__ == "__main__":
    try:
        check(*sys.argv[1:])
    except (OSError, ValueError, RuntimeError, KeyError, StopIteration, TypeError) as error:
        print(f"PostgreSQL image check failed: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
