"""Saved-by emails shown as the person's name."""

import os
import sys
import unittest
from unittest.mock import MagicMock, patch

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

from tests import fakes  # noqa: E402

fakes.install()

import user_names  # noqa: E402


def _doc(data):
    return MagicMock(to_dict=MagicMock(return_value=data))


class AddNamesTests(unittest.TestCase):
    def test_names_with_email_fallback(self):
        users = [_doc({"email": "Ravi@Vector.in", "name": "Ravi Kumar"}), _doc({"email": "x@y.in", "name": ""})]
        rows = [{"createdBy": "ravi@vector.in", "updatedBy": "x@y.in"}, {"createdBy": "gone@vector.in", "updatedBy": ""}]
        with patch.object(user_names, "users_collection", MagicMock(stream=MagicMock(return_value=users))):
            user_names.add_names(rows)
        self.assertEqual((rows[0]["createdByName"], rows[0]["updatedByName"]), ("Ravi Kumar", "x@y.in"))
        self.assertEqual((rows[1]["createdByName"], rows[1]["updatedByName"]), ("gone@vector.in", ""))

    def test_no_emails_no_read(self):
        stream = MagicMock()
        with patch.object(user_names, "users_collection", MagicMock(stream=stream)):
            user_names.add_names([{"createdBy": ""}])
        stream.assert_not_called()


if __name__ == "__main__":
    unittest.main()
