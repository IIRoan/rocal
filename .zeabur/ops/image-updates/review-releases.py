import json
import re
import sys
from functools import lru_cache
from urllib.error import HTTPError

from api import kubernetes, request
from update_status import STATUS_CONFIG, report


TARGETS = (
    ("solace-mail/stalwart", "deployments/stalwart-a", "stalwart", "stalwartlabs/stalwart",
     "d2618fe029a60cbb44093fa57551976a1f14cbb0c88b443f1c214913163ac569", "1.1.0"),
    ("solace-mail/haproxy", "deployments/stalwart-a", "gateway", "haproxy/haproxy",
     "42b5e15b1a148c51b3f2f6dfe674c15e4d05ffc0a71fe096ac4a1e3082e911fe", "3.2.28"),
    ("solace-mail/traefik", "deployments/solace-public-ingress", "traefik", "traefik/traefik", None, None),
    ("solace-mail/cloudflared", "deployments/solace-public-ingress", "cloudflared", "cloudflare/cloudflared", None, None),
    ("solace-mail/redis", "statefulsets/mail-redis", "mail-redis", "redis/redis",
     "896f241f438ab6a210cfb24f573b84bea721a4cbe67f1b4fd07eb638b3b02a7b", "8.10.3"),
    ("solace-mail/mail-s3", "statefulsets/mail-s3", "seaweed", "seaweedfs/seaweedfs",
     "f7a49e3f3972ebed5be2ed4befa4a0c68eb7bdddba6e692d42729ceb545134b8", "4.51"),
    ("demo/files-s3", "deployments/files-s3", "s3", "seaweedfs/seaweedfs", None, None),
)


def parse_version(name):
    match = re.fullmatch(r"v?(\d+)\.(\d+)(?:\.(\d+))?", name)
    if not match:
        return None
    return tuple(int(part or 0) for part in match.groups())


def image_version(name):
    match = re.fullmatch(r"(v?\d+\.\d+(?:\.\d+)?)(?:-alpine(?:\d+\.\d+)?|-nocaps)?", name)
    return match[1] if match else None


def verified_version(target, image):
    if not re.fullmatch(r"\S+@sha256:[a-f0-9]{64}", image):
        return None
    status = kubernetes(STATUS_CONFIG)
    try:
        prior = json.loads(status.get("data", {}).get(target.replace("/", "__"), "{}"))
    except (TypeError, ValueError):
        return None
    history = prior.get("last_update") if isinstance(prior, dict) else None
    if not isinstance(history, dict) or history.get("image") != image:
        return None
    version = history.get("version")
    return version if isinstance(version, str) and parse_version(version) is not None else None


@lru_cache
def upstream(repo):
    if repo == "haproxy/haproxy":
        body, _ = request("https://www.haproxy.org/download/3.2/src/", accept="text/html")
        notes = "https://www.haproxy.org/download/3.2/src/CHANGELOG"
        return [(parse_version(name), name, notes)
                for name in set(re.findall(r"haproxy-(3\.2\.\d+)\.tar\.gz", body.decode()))]
    body, _ = request(f"https://api.github.com/repos/{repo}/releases?per_page=12")
    return [
        (version, entry["tag_name"], entry["html_url"])
        for entry in json.loads(body)
        if not entry["draft"] and not entry["prerelease"]
        and (version := parse_version(entry["tag_name"])) is not None
    ]


def review(target, resource, container, repo, digest, version):
    namespace, _ = target.split("/", 1)
    try:
        workload = kubernetes(f"/apis/apps/v1/namespaces/{namespace}/{resource}")
    except HTTPError as error:
        if error.code != 404:
            raise
        report(target, "needs-review", reason="Tracked workload has moved")
        return
    pod_spec = workload["spec"]["template"]["spec"]
    image = next((item["image"] for item in pod_spec["containers"] + pod_spec.get("initContainers", [])
                  if item["name"] == container), None)
    if image is None:
        report(target, "needs-review", reason="Tracked container has changed")
        return
    reference, _, current_digest = image.partition("@")
    explicit_version = reference.rsplit("/", 1)[-1].split(":")[-1]
    installed = image_version(explicit_version)
    if installed is None and digest and current_digest == f"sha256:{digest}":
        installed = version
    if installed is None:
        installed = verified_version(target, image)
    releases = upstream(repo)
    newest, newest_tag, newest_url = max(releases)
    if installed is None:
        report(target, "needs-review", installed=image, available=newest_tag, release_notes=newest_url,
               reason="Running image version needs verification")
        return
    current = parse_version(installed)
    if newest <= current:
        report(target, "current", installed=installed, available=newest_tag, release_notes=newest_url)
        return
    compatible = [entry for entry in releases if entry[0][:2] == current[:2] and entry[0] > current]
    _, candidate, notes = max(compatible, default=(newest, newest_tag, newest_url))
    report(target, "needs-review", installed=installed.lstrip("v"), available=candidate.lstrip("v"),
           release_notes=notes, newest_upstream=newest_tag.lstrip("v"),
           reason="Owned rollout or a change of release series requires review")


if __name__ == "__main__":
    try:
        for target in TARGETS:
            review(*target)
    except (OSError, ValueError, KeyError, StopIteration, TypeError) as error:
        print(f"Release review failed: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
