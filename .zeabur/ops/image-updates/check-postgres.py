import json
import re
import sys

from api import DIGEST, amd64_image, kubernetes, registry_manifest, registry_token, request


REGISTRY = "ghcr.io"
REPOSITORY = "cloudnative-pg/postgresql"
IMAGE = f"{REGISTRY}/{REPOSITORY}"
VERSION = "org.opencontainers.image.version"


def check(namespace, name, major):
    cluster = kubernetes(f"/apis/postgresql.cnpg.io/v1/namespaces/{namespace}/clusters/{name}")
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
    current_manifest, _ = registry_manifest(REGISTRY, REPOSITORY, match[1], token)
    current_version = current_manifest["annotations"][VERSION]
    current_minor = re.fullmatch(rf"{major}\.(\d+)", current_version)
    if not current_minor:
        raise ValueError("unexpected current PostgreSQL version")
    result = "current"
    if int(current_minor[1]) < int(minor):
        result = "minor-available"
    elif current_version == version and match[1] not in {digest, amd64_image(manifest)}:
        result = "same-version-rebuild"
    elif int(current_minor[1]) > int(minor):
        result = "ahead-of-release-feed"
    print(json.dumps({
        "mode": "report-only",
        "target": f"{namespace}/{name}",
        "current": current,
        "current_version": current_version,
        "ready_instances": status.get("readyInstances", 0),
        "published": release["relDate"],
        "candidate": f"{IMAGE}:{tag}@{digest}",
        "result": result,
    }))


if __name__ == "__main__":
    try:
        check(*sys.argv[1:])
    except (OSError, ValueError, KeyError, StopIteration, TypeError) as error:
        print(f"PostgreSQL image check failed: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
