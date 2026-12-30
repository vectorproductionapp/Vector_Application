import unittest

from tests import fakes

fakes.install()

import defective  # noqa: E402


class CleanPartsTests(unittest.TestCase):
    def test_json_list_is_trimmed_and_deduplicated(self):
        self.assertEqual(
            defective.clean_parts({"parts": '["Fan (ITM-1)", "relay", "Relay", " "]'}),
            ["Fan (ITM-1)", "relay"],
        )

    def test_older_client_single_part_becomes_a_list(self):
        self.assertEqual(defective.clean_parts({"part": "Old part"}), ["Old part"])

    def test_empty_list_falls_back_to_part(self):
        self.assertEqual(defective.clean_parts({"parts": "[]", "part": "x"}), ["x"])

    def test_nothing_gives_empty_list(self):
        self.assertEqual(defective.clean_parts({}), [])

    def test_stored_record_without_parts_reads_its_part(self):
        self.assertEqual(defective._parts_of({"part": "Fan"}), ["Fan"])
        self.assertEqual(defective._parts_of({"part": "Fan, Relay", "parts": ["Fan", "Relay"]}), ["Fan", "Relay"])


if __name__ == "__main__":
    unittest.main()
