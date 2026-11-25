import runpy
import unittest
from pathlib import Path


POLICY = runpy.run_path(str(Path(__file__).with_name("check-postgres.py")))["migration_is_routine"]
REVIEW_TARGETS = runpy.run_path(str(Path(__file__).with_name("review-releases.py")))["TARGETS"]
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
