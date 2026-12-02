"""Start requested builds and promote immutable images to the Flux release inputs."""

import hashlib
from io import BytesIO
import json
import os
import re
import ssl
import tarfile
from pathlib import Path
from urllib.request import Request, urlopen

GITOPS = "/api/v1/namespaces/solace-gitops/configmaps/"
BUILDS = "/apis/builder.zeabur.com/v1alpha1/namespaces/solace-mail/builds/"
DEPLOYMENTS = "/apis/apps/v1/namespaces/solace-mail/deployments/"
FRONTEND = "/apis/apps/v1/namespaces/solace-mail/statefulsets/solace-web"
SOURCE = "/apis/source.toolkit.fluxcd.io/v1/namespaces/solace-gitops/gitrepositories/solace-release-requests"
ARTIFACT_ROOT = "gitrepository/solace-gitops/solace-release-requests/"
ARTIFACT_PATH = re.compile(ARTIFACT_ROOT + r"[a-f0-9]{40}\.tar\.gz")
MAX_ARTIFACT_SIZE = 64 * 1024
IMAGES = {
    "api": ("SOLACE_API_IMAGE", "solace-api", "api"),
    "notifications": ("SOLACE_NOTIFICATIONS_IMAGE", "notifications", "worker"),
}
REVISION = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")


def kube(path, patch=None):
    credentials = Path("/var/run/secrets/kubernetes.io/serviceaccount")
    context = ssl.create_default_context(cafile=str(credentials / "ca.crt"))
    token = (credentials / "token").read_text().strip()
    host = os.environ["KUBERNETES_SERVICE_HOST"]
    request = Request(
        f"https://{host}:{os.environ['KUBERNETES_SERVICE_PORT_HTTPS']}{path}",
        data=json.dumps(patch).encode() if patch is not None else None,
        method="PATCH" if patch is not None else "GET",
        headers={"Authorization": f"Bearer {token}", "Content-Type":
                 "application/json-patch+json" if isinstance(patch, list) else "application/merge-patch+json"},
    )
    with urlopen(request, context=context, timeout=15) as response:
        return json.load(response)


def read_requests(api, open_artifact=urlopen):
    artifact = api(SOURCE).get("status", {}).get("artifact")
    if not artifact:
        return {}
    if not ARTIFACT_PATH.fullmatch(artifact["path"]) or artifact["size"] > MAX_ARTIFACT_SIZE:
        raise ValueError("Flux returned an unexpected release artifact")
    url = "http://source-controller.solace-gitops.svc.cluster.local./" + artifact["path"]
    with open_artifact(url, timeout=10) as response:
        archive = response.read(MAX_ARTIFACT_SIZE + 1)
    digest = "sha256:" + hashlib.sha256(archive).hexdigest()
    if len(archive) > MAX_ARTIFACT_SIZE or digest != artifact["digest"]:
        raise ValueError("Flux release artifact failed its integrity check")
    with tarfile.open(fileobj=BytesIO(archive), mode="r:gz") as release:
        record = release.getmember("requests.json")
        if not record.isfile() or record.size > 4096:
            raise ValueError("Flux release request is not a small JSON file")
        with release.extractfile(record) as requested:
            return json.load(requested)["data"]


def deployed_image(deployment, container):
    spec = deployment["spec"]
    return next(c["image"] for c in spec["template"]["spec"]["containers"] if c["name"] == container)


def ready(deployment, container, image):
    status = deployment.get("status", {})
    spec = deployment["spec"]
    return (
        deployed_image(deployment, container) == image
        and status.get("observedGeneration") == deployment["metadata"]["generation"]
        and spec["replicas"] > 0
        and status.get("availableReplicas", 0) == spec["replicas"]
        and status.get("updatedReplicas", 0) == spec["replicas"]
        and any(c["type"] == "Available" and c["status"] == "True" for c in status.get("conditions", []))
    )


def candidate(api, component, revision):
    if not revision:
        return None
    if not REVISION.fullmatch(revision):
        raise ValueError("Release request has an invalid Git revision")
    path = BUILDS + component
    build = api(path)
    spec = build["spec"]
    source_ref = "refs/tags/solace-build-" + revision
    if spec.get("suspend") or spec["source"]["git"]["ref"] != source_ref:
        api(path, {
            "metadata": {"resourceVersion": build["metadata"]["resourceVersion"]},
            "spec": {"suspend": False, "source": {"git": {"ref": source_ref}}},
        })
        print(f"Requested {component} at {revision[:12]}", flush=True)
        return None
    status = build.get("status", {})
    if (status.get("observedGeneration") != build["metadata"]["generation"]
            or status.get("latestRevision") != revision
            or not any(c["type"] == "Ready" and c["status"] == "True" for c in status.get("conditions", []))):
        return None
    reference, separator, digest = status.get("latestImage", "").rpartition("@")
    repo_prefix, repo_name = reference.rsplit("/", 1) if "/" in reference else ("", "")
    repository = repo_prefix + "/" + repo_name.split(":")[0]
    if not separator or not DIGEST.fullmatch(digest) or repository != f"zot.zot.svc:5000/solace-mail/{component}":
        raise ValueError("Builder returned an unexpected image reference")
    return repository + "@" + digest


def native_image(build, component, revision):
    status = build.get("status", {})
    if (build["spec"].get("suspend")
            or build["spec"]["source"]["git"]["ref"] != "refs/heads/master"
            or status.get("observedGeneration") != build["metadata"]["generation"]
            or status.get("remoteRevision") != revision
            or status.get("latestRevision") != revision
            or not any(c["type"] == "Ready" and c["status"] == "True"
                       for c in status.get("conditions", []))):
        return None
    image = status.get("latestImage", "")
    repository = f"zot.zot.svc:5000/solace-mail/{component}"
    if not re.fullmatch(re.escape(repository) + r"(?::[\w.-]+)?@sha256:[a-f0-9]{64}", image):
        raise ValueError("Builder returned an unexpected native image reference")
    return image


def image_references(image):
    reference, _, digest = image.rpartition("@")
    repository = reference.rsplit("/", 1)[0] + "/" + reference.rsplit("/", 1)[1].split(":")[0]
    return {image, reference, repository + "@" + digest}


def promote_frontend(api=kube):
    build = api(BUILDS + "frontend")
    revision = build.get("status", {}).get("remoteRevision", "")
    if not REVISION.fullmatch(revision):
        return
    image = native_image(build, "frontend", revision)
    if not image:
        return
    frontend = api(FRONTEND)
    if deployed_image(frontend, "frontend") in image_references(image):
        return
    annotations = frontend["metadata"].get("annotations", {})
    if build["spec"].get("notify") or annotations.get("keel.sh/policy"):
        raise ValueError("Frontend deployment must be delegated to the release controller")
    release = {"revision": revision, "frontend": image}
    for component, (_, deployment, container) in IMAGES.items():
        backend_image = native_image(api(BUILDS + component), component, revision)
        backend = api(DEPLOYMENTS + deployment)
        status = backend.get("status", {})
        deployed = deployed_image(backend, container)
        if (not backend_image or deployed not in image_references(backend_image)
                or not ready(backend, container, deployed)
                or any(status.get(field, 0) != backend["spec"]["replicas"]
                       for field in ("replicas", "readyReplicas"))
                or status.get("terminatingReplicas", 0)):
            print(f"Frontend {revision[:12]} waits for {component} rollout", flush=True)
            return
        release[component] = deployed
    containers = frontend["spec"]["template"]["spec"]["containers"]
    index = next(i for i, container in enumerate(containers) if container["name"] == "frontend")
    api(FRONTEND, [
        {"op": "test", "path": "/metadata/resourceVersion", "value": frontend["metadata"]["resourceVersion"]},
        {"op": "replace", "path": f"/spec/template/spec/containers/{index}/image", "value": image},
        {"op": "add", "path": "/metadata/annotations", "value": {
            **annotations,
            "solace.onl/release": json.dumps(release, separators=(",", ":")),
        }},
    ])
    print(f"Released frontend {revision[:12]} after both backend rollouts", flush=True)


def promote(api=kube, requests_from=read_requests):
    requests = requests_from(api)
    current = api(GITOPS + "solace-release-images")
    pins = current.get("data", {})
    if not pins:
        sources = [*IMAGES.values(), ("SOLACE_STALWART_A_IMAGE", "stalwart-a", "stalwart"),
                   ("SOLACE_STALWART_B_IMAGE", "stalwart-b", "stalwart")]
        images = {
            key: deployed_image(api(DEPLOYMENTS + deployment), container)
            for key, deployment, container in sources
        }
        if not all(DIGEST.fullmatch(image.rpartition("@")[2]) for image in images.values()):
            raise ValueError("Cannot seed releases from an unpinned workload")
        api(GITOPS + "solace-release-images", {
            "metadata": {"resourceVersion": current["metadata"]["resourceVersion"]},
            "data": images,
        })
        print("Recorded the currently deployed immutable images.", flush=True)
        return
    changes = {}
    a, b = pins["SOLACE_STALWART_A_IMAGE"], pins["SOLACE_STALWART_B_IMAGE"]
    image = candidate(api, "stalwart", requests.get("stalwart"))
    if a != b or (image and image != a):
        a_ready = ready(api(DEPLOYMENTS + "stalwart-a"), "stalwart", a)
        b_ready = ready(api(DEPLOYMENTS + "stalwart-b"), "stalwart", b)
        if b_ready:
            if a != b and a_ready:
                changes["SOLACE_STALWART_B_IMAGE"] = a
            elif image and image != a and (a_ready or a != b):
                changes["SOLACE_STALWART_A_IMAGE"] = image
    if changes:
        api(GITOPS + "solace-release-images", {
            "metadata": {"resourceVersion": current["metadata"]["resourceVersion"]},
            "data": changes,
        })
        print("Updated release inputs: " + ", ".join(sorted(changes)), flush=True)


if __name__ == "__main__":
    promote_frontend()
    promote()
