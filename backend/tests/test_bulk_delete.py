"""Delete selected rows: one batch, missing ids reported, own files removed."""

import os
import sys
import unittest
from unittest.mock import MagicMock, patch

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

from flask import Flask  # noqa: E402

import bulk_delete as bd  # noqa: E402


class _Snap:
    def __init__(self, data):
        self.exists = data is not None
        self._data = data

    def to_dict(self):
        return dict(self._data or {})


class _Child(_Snap):
    def __init__(self, data):
        super().__init__(data)
        self.reference = MagicMock(name="child-ref")


class _Ref:
    def __init__(self, record_id, data, children=()):
        self.id = record_id
        self._data = data
        self._children = children

    def get(self):
        return _Snap(self._data)

    def collection(self, name):
        assert name == "history"
        return MagicMock(stream=MagicMock(return_value=[_Child(c) for c in self._children]))


class _Collection:
    def __init__(self, records, children=None):
        self._records = records
        self._children = children or {}

    def document(self, record_id):
        return _Ref(record_id, self._records.get(record_id), self._children.get(record_id, ()))


FILE_A = {"name": "a.pdf", "url": "https://x/a.pdf", "path": "rm-test-reports/a.pdf"}


class BulkDeleteTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.batch = MagicMock()
        patcher = patch.object(bd, "db", MagicMock(batch=MagicMock(return_value=self.batch)))
        patcher.start()
        self.addCleanup(patcher.stop)

    def call(self, collection, body, own_files=None, subcollection=None):
        with self.app.test_request_context(json=body):
            response, status = bd.bulk_delete_response(collection, "testing report", own_files, subcollection)
            return response.get_json(), status

    def test_deletes_found_rows_in_one_batch_and_their_files(self):
        collection = _Collection({"r1": {"attachments": [FILE_A]}, "r2": {}})
        with patch.object(bd, "delete_files") as delete_files:
            body, status = self.call(collection, {"ids": ["r1", "r2", "r1", "gone"]}, own_files=lambda files: files)
        self.assertEqual(status, 200)
        self.assertEqual((body["deletedIds"], body["missingIds"]), (["r1", "r2"], ["gone"]))
        self.assertEqual(body["message"], "Deleted 2 testing reports")
        self.assertEqual(self.batch.delete.call_count, 2)
        self.batch.commit.assert_called_once()
        self.assertEqual(delete_files.call_args[0][0][0]["name"], "a.pdf")

    def test_sub_collection_and_its_files_go_too(self):
        old = {"name": "old.pdf", "url": "https://x/old.pdf", "path": "calibration/old.pdf"}
        collection = _Collection({"d1": {"attachments": [FILE_A]}},
                                 children={"d1": [{"attachments": [old]}, {"attachments": [FILE_A]}]})
        with patch.object(bd, "delete_files") as delete_files:
            body, status = self.call(collection, {"ids": ["d1"]}, own_files=lambda f: f, subcollection="history")
        self.assertEqual(status, 200)
        self.assertEqual(self.batch.delete.call_count, 3)  # two history entries + the device
        self.assertEqual(sorted(e["name"] for e in delete_files.call_args[0][0]), ["a.pdf", "old.pdf"])

    def test_nothing_selected(self):
        self.assertEqual(self.call(_Collection({}), {"ids": []})[1], 400)
        self.assertEqual(self.call(_Collection({}), {})[1], 400)

    def test_none_found(self):
        body, status = self.call(_Collection({}), {"ids": ["x"]})
        self.assertEqual(status, 404)
        self.batch.commit.assert_not_called()

    def test_too_many(self):
        self.assertEqual(self.call(_Collection({}), {"ids": [str(i) for i in range(bd.MAX_IDS + 1)]})[1], 400)

    def test_file_cleanup_failure_does_not_undo_the_delete(self):
        with patch.object(bd, "delete_files", side_effect=RuntimeError("storage down")):
            body, status = self.call(_Collection({"r1": {"attachments": [FILE_A]}}), {"ids": ["r1"]}, own_files=lambda f: f)
        self.assertEqual((status, body["message"]), (200, "Deleted 1 testing report"))


if __name__ == "__main__":
    unittest.main()
