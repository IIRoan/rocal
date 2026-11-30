import runpy
import unittest
from unittest.mock import Mock, patch
from pathlib import Path


POLICY = runpy.run_path(str(Path(__file__).with_name("check-postgres.py")))["migration_is_routine"]
REVIEW_TARGETS = runpy.run_path(str(Path(__file__).with_name("review-releases.py")))["TARGETS"]
REVIEW = runpy.run_path(str(Path(__file__).with_name("review-releases.py")))
STATUS = runpy.run_path(str(Path(__file__).with_name("update_status.py")))
OPEN = '<div id="RELEASE-18-8-MIGRATION"><h3>Migration to Version 18.8</h3>'
INTRO = "<p>A dump/restore is not required for those running 18.X.</p>"
CLOSE = '</div><div id="RELEASE-18-8-CHANGES">'


class PostgresMigrationPolicy(unittest.TestCase):
    def test_routine_notes_allow_the_patch(self):
        old_version_reference = (
            "<p>Also, if you are upgrading from a version earlier than 18.7, "
            'see <a href="release-18-7.html">Section E.2</a>.</p>'
        )
        self.assertTrue(POLICY(OPEN + INTRO + old_version_reference + CLOSE, "18", 7, "18.8"))

    def test_release_specific_instructions_require_review(self):
        for instructions in (
            "<p>Run <code>REINDEX</code> after upgrading.</p>",
            "<ul><li>Change a configuration value.</li></ul>",
            "<p>Also, if you are upgrading from a version earlier than 18.8, see Section E.2.</p>",
        ):
            with self.subTest(instructions=instructions):
                self.assertFalse(POLICY(OPEN + INTRO + instructions + CLOSE, "18", 7, "18.8"))

    def test_unfamiliar_release_notes_require_review(self):
        self.assertFalse(POLICY(INTRO, "18", 7, "18.8"))
        self.assertFalse(POLICY(OPEN + INTRO + CLOSE, "16", 17, "16.18"))

    def test_reviewed_image_pins_are_complete_digests(self):
        for target, _, _, _, digest, _ in REVIEW_TARGETS:
            with self.subTest(target=target):
                if digest is not None:
                    self.assertRegex(digest, r"^[a-f0-9]{64}$")


class ReleaseReview(unittest.TestCase):
    def test_image_variant_does_not_admit_prerelease_tags(self):
        self.assertEqual(REVIEW["image_version"]("3.2.27-alpine"), "3.2.27")
        self.assertEqual(REVIEW["image_version"]("3.2.27-alpine3.24"), "3.2.27")
        self.assertEqual(REVIEW["image_version"]("3.2.28-nocaps"), "3.2.28")
        for tag in ["3.2.27-rc1", "3.2.27-alpine-rc1", "3.2.28-nocaps-dev", "latest"]:
            with self.subTest(tag=tag):
                self.assertIsNone(REVIEW["image_version"](tag))
        self.assertIsNone(REVIEW["parse_version"]("3.2.27-alpine"))

    def test_verified_version_requires_the_exact_running_image(self):
        import json
        image = "zot.zot.svc:5000/solace-mail/stalwart@sha256:" + "a" * 64
        history = {"image": image, "version": "1.1.1"}
        status = {"data": {"solace-mail__stalwart": json.dumps({"last_update": history})}}
        with patch.dict(REVIEW["verified_version"].__globals__, {"kubernetes": lambda _: status}):
            self.assertEqual(REVIEW["verified_version"]("solace-mail/stalwart", image), "1.1.1")
            self.assertIsNone(REVIEW["verified_version"]("solace-mail/stalwart", image + "changed"))
            history["image"] = "stalwart:latest"
            status["data"]["solace-mail__stalwart"] = json.dumps({"last_update": history})
            self.assertIsNone(REVIEW["verified_version"]("solace-mail/stalwart", "stalwart:latest"))
            history["image"] = image
            history["version"] = "1.2.0-rc1"
            status["data"]["solace-mail__stalwart"] = json.dumps({"last_update": history})
            self.assertIsNone(REVIEW["verified_version"]("solace-mail/stalwart", image))

    def test_digest_only_build_uses_the_verified_history(self):
        workload = {"spec": {"template": {"spec": {"containers": [
            {"name": "stalwart", "image": "zot.zot.svc:5000/solace-mail/stalwart@sha256:" + "a" * 64},
        ]}}}}
        report = Mock()
        with patch.dict(REVIEW["review"].__globals__, {
            "kubernetes": lambda _: workload,
            "verified_version": lambda *_: "1.1.1",
            "upstream": lambda _: [((1, 1, 1), "v1.1.1", "notes")],
            "report": report,
        }):
            REVIEW["review"]("solace-mail/stalwart", "deployments/stalwart-a", "stalwart", "stalwartlabs/stalwart", None, None)
        self.assertEqual(report.call_args.args[1], "current")
        self.assertEqual(report.call_args.kwargs["installed"], "1.1.1")

    def test_installed_haproxy_patch_is_current(self):
        workload = {"spec": {"template": {"spec": {"containers": [
            {"name": "gateway", "image": "haproxy:3.2.27-alpine"},
        ]}}}}
        report = Mock()
        with patch.dict(REVIEW["review"].__globals__, {
            "kubernetes": lambda _: workload,
            "upstream": lambda _: [((3, 2, 27), "3.2.27", "notes")],
            "report": report,
        }):
            REVIEW["review"]("solace-mail/haproxy", "deployments/stalwart-a", "gateway", "haproxy/haproxy", None, None)
        self.assertEqual(report.call_args.args[1], "current")
        self.assertEqual(report.call_args.kwargs["installed"], "3.2.27")

    def test_traefik_init_container_distinguishes_new_release_series(self):
        workload = {"spec": {"template": {"spec": {
            "containers": [{"name": "cloudflared", "image": "cloudflared:2026.11.2"}],
            "initContainers": [{"name": "traefik", "image": "traefik:v3.7.20@sha256:verified"}],
        }}}}
        report = Mock()
        with patch.dict(REVIEW["review"].__globals__, {
            "kubernetes": lambda _: workload,
            "upstream": lambda _: [((3, 7, 20), "v3.7.20", "patch"), ((3, 8, 0), "v3.8.0", "series")],
            "report": report,
        }):
            REVIEW["review"]("solace-mail/traefik", "deployments/solace-public-ingress", "traefik", "traefik/traefik", None, None)
        self.assertEqual(report.call_args.args[1], "needs-review")
        self.assertEqual(report.call_args.kwargs["installed"], "3.7.20")
        self.assertEqual(report.call_args.kwargs["available"], "3.8.0")

    def test_refresh_preserves_last_update(self):
        import json
        history = {"at": "2026-11-30T08:00:00+00:00", "version": "3.2.27"}
        changes = []

        def kubernetes(_, *, patch=None):
            if patch is not None:
                changes.extend(patch)
                return {}
            return {"metadata": {"resourceVersion": "123"}, "data": {
                "solace-mail__haproxy": json.dumps({"last_update": history}),
            }}

        with patch.dict(STATUS["report"].__globals__, {"kubernetes": kubernetes}), patch("builtins.print"):
            STATUS["report"]("solace-mail/haproxy", "current", installed="3.2.27")
        entry = json.loads(changes[-1]["value"])
        self.assertEqual(entry["last_update"], history)

    def test_completed_update_records_the_image_with_its_version(self):
        import json
        changes = []
        image = "zot.zot.svc:5000/solace-mail/stalwart@sha256:" + "a" * 64

        def kubernetes(_, *, patch=None):
            if patch is not None:
                changes.extend(patch)
                return {}
            return {"metadata": {"resourceVersion": "123"}, "data": {}}

        with patch.dict(STATUS["report"].__globals__, {"kubernetes": kubernetes}), patch("builtins.print"):
            STATUS["report"]("solace-mail/stalwart", "updated", installed="1.1.1", image=image)
        entry = json.loads(changes[-1]["value"])
        self.assertEqual(entry["last_update"]["image"], image)
        self.assertEqual(entry["last_update"]["version"], "1.1.1")
