import json
from urllib.error import HTTPError

from api import pages


def image_owner(workload, containers):
    metadata = workload["metadata"]
    labels = metadata.get("labels", {})
    annotations = metadata.get("annotations", {})
    if metadata.get("ownerReferences"):
        return ",".join(f"{owner['kind']}/{owner['name']}" for owner in metadata["ownerReferences"])
    if any(key.startswith("kustomize.toolkit.fluxcd.io/") for key in labels):
        return "flux"
    if annotations.get("keel.sh/policy"):
        return "keel"
    if annotations.get("meta.helm.sh/release-name"):
        return "helm"
    if "argocd.argoproj.io/tracking-id" in annotations:
        return "argo-cd"
    if any(container["image"].startswith("zot.zot.svc:") for container in containers):
        return "private-build"
    return "direct"


def emit(workloads, kind, project):
    for workload in workloads:
        spec, status = workload["spec"], workload.get("status", {})
        if kind == "Cluster":
            replicas, ready = spec["instances"], status.get("readyInstances", 0)
            containers = [{"name": "postgres", "image": spec.get("imageName", "image catalog")}]
        else:
            replicas, ready = spec.get("replicas", 1), status.get("readyReplicas", 0)
            if kind == "DaemonSet":
                replicas, ready = status.get("desiredNumberScheduled", 0), status.get("numberReady", 0)
            containers = [
                {"name": container["name"], "image": container["image"]}
                for container in spec["template"]["spec"]["containers"]
            ]
        if replicas:
            print(json.dumps({
                "project": project, "kind": kind, "name": workload["metadata"]["name"],
                "owner": image_owner(workload, containers), "ready": ready, "replicas": replicas,
                "containers": containers,
            }))


def inventory():
    projects = pages("/api/v1/namespaces?labelSelector=zeabur.com%2Fproject%3Dtrue")
    for project in projects:
        name = project["metadata"]["name"]
        for kind, api, resource in (
            ("Deployment", "apps/v1", "deployments"),
            ("StatefulSet", "apps/v1", "statefulsets"),
            ("DaemonSet", "apps/v1", "daemonsets"),
            ("Cluster", "postgresql.cnpg.io/v1", "clusters"),
        ):
            try:
                emit(pages(f"/apis/{api}/namespaces/{name}/{resource}"), kind, name)
            except HTTPError as error:
                if error.code != 403:
                    raise
                print(json.dumps({"project": name, "kind": kind, "result": "inventory-access-missing"}))


if __name__ == "__main__":
    inventory()
