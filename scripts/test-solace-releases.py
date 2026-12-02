"""Regression checks for selective builds and staged mail rollout."""

import hashlib
from copy import deepcopy
import importlib.util
from io import BytesIO
import json
from pathlib import Path
import tarfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


planner = load(ROOT / "scripts/solace-release-request.py")
controller = load(ROOT / ".zeabur/solace-mail/releases/promote.py")
REVISION = "a" * 40
API = "SOLACE_API_IMAGE"
NOTIFICATIONS = "SOLACE_NOTIFICATIONS_IMAGE"
A = "SOLACE_STALWART_A_IMAGE"
B = "SOLACE_STALWART_B_IMAGE"
PINS = {API: "api-old", NOTIFICATIONS: "worker-old", A: "mail-old", B: "mail-old"}


def image(component, char="1"):
    return f"zot.zot.svc:5000/solace-mail/{component}@sha256:" + char * 64


def build(component, revision=REVISION, observed_generation=2):
    return {
        "metadata": {"resourceVersion": "7", "generation": 2},
        "spec": {"source": {"git": {"ref": "refs/tags/solace-build-" + REVISION}}},
        "status": {
            "observedGeneration": observed_generation,
            "latestRevision": revision,
            "latestImage": image(component),
            "conditions": [{"type": "Ready", "status": "True"}],
        },
    }


def replica(pin, healthy=True):
    return {
        "metadata": {"generation": 1},
        "spec": {"replicas": 1, "template": {"spec": {"containers": [{"name": "stalwart", "image": pin}]}}},
        "status": {"observedGeneration": 1, "availableReplicas": int(healthy), "updatedReplicas": 1,
                   "conditions": [{"type": "Available", "status": "True" if healthy else "False"}]},
    }


class SelectiveReleaseTests(unittest.TestCase):
    def test_requests_require_the_flux_artifact_digest(self):
        archive = BytesIO()
        body = json.dumps({"data": {"notifications": REVISION}}).encode()
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            member = tarfile.TarInfo("requests.json")
            member.size = len(body)
            tar.addfile(member, BytesIO(body))
        data = archive.getvalue()
        artifact = {
            "path": controller.ARTIFACT_ROOT + REVISION + ".tar.gz",
            "size": len(data),
            "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
        }

        def kube(path):
            self.assertEqual(path, controller.SOURCE)
            return {"status": {"artifact": artifact}}

        def download(url, timeout):
            self.assertEqual(url, "http://source-controller.solace-gitops.svc.cluster.local./" + artifact["path"])
            return BytesIO(data)

        self.assertEqual(controller.read_requests(kube, download), {"notifications": REVISION})
        artifact["digest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(ValueError, "integrity check"):
            controller.read_requests(kube, download)

    def test_stalwart_build_inputs_exist(self):
        for path in planner.STALWART_FILES:
            self.assertTrue((ROOT / "apps/stalwart" / path).is_file(), path)

    def test_build_inputs(self):
        for paths, expected in (
            (["apps/backend/src/main.rs"], {"api"}),
            (["apps/backend/Dockerfile"], {"api"}),
            (["apps/notifications/src/event_reminder.html"], {"notifications"}),
            (["apps/backend/src/integrations/stalwart/mailer.rs"], {"api", "notifications"}),
            (["Cargo.lock"], {"api", "notifications"}),
            (["apps/stalwart/stalwart/plan/00-stores.ndjson"], {"stalwart"}),
            (["apps/stalwart/scripts/healthcheck.sh"], {"stalwart"}),
            (["apps/stalwart/test-env/Dockerfile.gateway", "apps/stalwart/tests/test_healthcheck.py", "apps/stalwart/backend-gate.cfg", "apps/stalwart/admin-gate.lua"], set()),
            ([".zeabur/solace-mail/data.yaml", "apps/stalwart/README.md", "apps/web/app/page.tsx"], set()),
            (["apps/backend/Dockerfile", "apps/stalwart/scripts/healthcheck.sh"], {"api", "stalwart"}),
        ):
            with self.subTest(paths=paths):
                self.assertEqual(planner.affected(paths), expected)

    def reconcile(self, requests, pins=None, builds=None, a_healthy=True, b_healthy=True):
        pins = pins or PINS
        resources = {
            controller.GITOPS + "solace-release-images": {"metadata": {"resourceVersion": "4"}, "data": pins},
            controller.DEPLOYMENTS + "stalwart-a": replica(pins[A], a_healthy),
            controller.DEPLOYMENTS + "stalwart-b": replica(pins[B], b_healthy),
            **{controller.BUILDS + key: value for key, value in (builds or {}).items()},
        }
        writes = []

        def kubernetes(path, patch=None):
            if patch is None:
                return resources[path]
            writes.append((path, patch))

        controller.promote(kubernetes, requests_from=lambda _: requests)
        return writes

    def promoted(self, *args, **kwargs):
        return [patch["data"] for path, patch in self.reconcile(*args, **kwargs)
                if path == controller.GITOPS + "solace-release-images"]

    def test_native_backend_builds_remain_owned_by_zeabur(self):
        self.assertEqual(self.reconcile({"api": REVISION, "notifications": REVISION}), [])
        self.assertEqual(self.reconcile({}), [])

    def test_old_build_status_cannot_be_promoted(self):
        for result in (build("stalwart", revision="b" * 40), build("stalwart", observed_generation=1)):
            self.assertEqual(self.reconcile({"stalwart": REVISION}, builds={"stalwart": result}), [])

    def test_reconciler_requests_the_exact_tag(self):
        current = build("stalwart")
        current["spec"]["suspend"] = True
        self.assertEqual(self.reconcile({"stalwart": REVISION}, builds={"stalwart": current}), [
            (controller.BUILDS + "stalwart", {
                "metadata": {"resourceVersion": "7"},
                "spec": {"suspend": False, "source": {"git": {"ref": "refs/tags/solace-build-" + REVISION}}},
            }),
        ])

    def test_stalwart_waits_for_a_before_promoting_b(self):
        requests = {"stalwart": REVISION}
        builds = {"stalwart": build("stalwart")}
        self.assertEqual(self.promoted(requests, builds=builds), [{A: image("stalwart")}])
        pins = {**PINS, A: image("stalwart")}
        self.assertEqual(self.promoted(requests, pins=pins, builds=builds, a_healthy=False), [])
        self.assertEqual(self.promoted(requests, pins=pins, builds=builds), [{B: image("stalwart")}])
        self.assertEqual(self.promoted(requests, builds=builds, b_healthy=False), [])
        self.assertEqual(self.promoted(requests, pins={**PINS, A: image("stalwart", "2")}, builds=builds,
                                      a_healthy=False), [{A: image("stalwart")}])


class FrontendReleaseTests(unittest.TestCase):
    def setUp(self):
        self.resources = {}
        self.writes = []
        for component in ("api", "notifications", "frontend"):
            result = build(component)
            result["spec"]["source"]["git"]["ref"] = "refs/heads/master"
            result["status"]["remoteRevision"] = REVISION
            result["status"]["latestImage"] = image(component).replace("@", ":master-123-aaaaaaa@")
            self.resources[controller.BUILDS + component] = result
        for component, (_, deployment, container) in controller.IMAGES.items():
            result = replica(self.resources[controller.BUILDS + component]["status"]["latestImage"].split("@")[0])
            result["spec"]["template"]["spec"]["containers"][0]["name"] = container
            result["status"].update(replicas=1, readyReplicas=1)
            self.resources[controller.DEPLOYMENTS + deployment] = result
        self.resources[controller.FRONTEND] = {
            "metadata": {"resourceVersion": "17", "annotations": {"kustomize.toolkit.fluxcd.io/ssa": "Ignore"}},
            "spec": {"template": {"spec": {"containers": [{"name": "frontend", "image": image("frontend", "0")}]}}},
        }

    def kube(self, path, patch=None):
        if patch is None:
            return self.resources[path]
        self.writes.append((path, patch))

    def test_records_the_approved_revision_with_the_frontend_image(self):
        controller.promote_frontend(self.kube)
        promoted_image = self.resources[controller.BUILDS + "frontend"]["status"]["latestImage"]
        approved = {"revision": REVISION, "frontend": promoted_image}
        for component in controller.IMAGES:
            approved[component] = self.resources[controller.BUILDS + component]["status"]["latestImage"].split("@")[0]
        self.assertEqual(self.writes, [(controller.FRONTEND, [
            {"op": "test", "path": "/metadata/resourceVersion", "value": "17"},
            {"op": "replace", "path": "/spec/template/spec/containers/0/image", "value": promoted_image},
            {"op": "add", "path": "/metadata/annotations", "value": {
                "kustomize.toolkit.fluxcd.io/ssa": "Ignore",
                "solace.onl/release": json.dumps(approved, separators=(",", ":")),
            }},
        ])])

    def test_old_failed_or_superseded_build_cannot_release_frontend(self):
        original = deepcopy(self.resources)
        for component in ("frontend", "api", "notifications"):
            for key, value in (("latestRevision", "b" * 40), ("remoteRevision", "b" * 40),
                               ("observedGeneration", 1), ("conditions", [])):
                with self.subTest(component=component, key=key):
                    self.resources = deepcopy(original)
                    self.resources[controller.BUILDS + component]["status"][key] = value
                    controller.promote_frontend(self.kube)
                    self.assertEqual(self.writes, [])

    def test_waits_for_every_backend_replica_and_generation(self):
        original = deepcopy(self.resources)
        for deployment in ("solace-api", "notifications"):
            for key, value in (("observedGeneration", 0), ("availableReplicas", 0),
                               ("updatedReplicas", 0), ("readyReplicas", 0),
                               ("replicas", 2), ("terminatingReplicas", 1), ("conditions", [])):
                with self.subTest(deployment=deployment, key=key):
                    self.resources = deepcopy(original)
                    self.resources[controller.DEPLOYMENTS + deployment]["status"][key] = value
                    controller.promote_frontend(self.kube)
                    self.assertEqual(self.writes, [])

    def test_healthy_old_backend_image_does_not_pass(self):
        original = deepcopy(self.resources)
        for deployment in ("solace-api", "notifications"):
            self.resources = deepcopy(original)
            self.resources[controller.DEPLOYMENTS + deployment]["spec"]["template"]["spec"]["containers"][0]["image"] = image("api", "0")
            controller.promote_frontend(self.kube)
            self.assertEqual(self.writes, [])

    def test_current_frontend_is_not_restarted(self):
        self.resources[controller.FRONTEND]["spec"]["template"]["spec"]["containers"][0]["image"] = image("frontend")
        controller.promote_frontend(self.kube)
        self.assertEqual(self.writes, [])

    def test_rejects_images_from_other_repositories(self):
        self.resources[controller.BUILDS + "frontend"]["status"]["latestImage"] = image("api")
        with self.assertRaisesRegex(ValueError, "unexpected native image"):
            controller.promote_frontend(self.kube)
        self.assertEqual(self.writes, [])

    def test_refuses_competing_keel_deployment(self):
        self.resources[controller.FRONTEND]["metadata"]["annotations"] = {"keel.sh/policy": "force"}
        with self.assertRaisesRegex(ValueError, "delegated"):
            controller.promote_frontend(self.kube)
        self.assertEqual(self.writes, [])

    def test_suspended_or_retargeted_build_blocks_frontend(self):
        original = deepcopy(self.resources)
        for component in ("frontend", "api", "notifications"):
            self.resources = deepcopy(original)
            self.resources[controller.BUILDS + component]["spec"]["suspend"] = True
            controller.promote_frontend(self.kube)
            self.assertEqual(self.writes, [])
            self.resources[controller.BUILDS + component]["spec"]["suspend"] = False
            self.resources[controller.BUILDS + component]["spec"]["source"]["git"]["ref"] = "refs/heads/other"
            controller.promote_frontend(self.kube)
            self.assertEqual(self.writes, [])


if __name__ == "__main__":
    unittest.main()
