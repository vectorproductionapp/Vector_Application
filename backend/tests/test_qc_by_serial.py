"""Each serial of a multi-unit block can carry its own QC result."""

import os
import sys
import unittest

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import dailyproduction as dp  # noqa: E402

FULL_REPORT = {
    "inspectionDate": "2026-12-29", "checkedBy": "Devibala", "verifiedBy": "Priya",
    "checks": {key: "Passed" for key in dp.QC_INSPECTION_REQUIRED_CHECKS},
}


class QcBySerialTests(unittest.TestCase):
    def test_pass_and_fail_per_serial(self):
        failure = {"failedAt": "2026-12-29T10:00:00Z", "failedChecks": ["x"]}
        out = dp._clean_qc_by_serial({
            "sn1": {"qc": "Passed", "qcInspection": FULL_REPORT, "qcBy": "Priya"},
            "SN2": {"qc": "Failed", "qcInspection": FULL_REPORT, "qcFailureHistory": [failure]},
            "OTHER": {"qc": "Passed", "qcInspection": FULL_REPORT},
        }, ["SN1", "SN2"])
        self.assertEqual(set(out), {"sn1", "sn2"})
        self.assertEqual((out["sn1"]["qc"], out["sn1"]["qcBy"]), ("Passed", "Priya"))
        self.assertEqual(out["sn2"], {"qc": "Failed", "qcInspection": {}, "qcFailureHistory": [failure]})

    def test_passed_needs_complete_report(self):
        with self.assertRaisesRegex(ValueError, "serial SN1"):
            dp._clean_qc_by_serial({"SN1": {"qc": "Passed", "qcInspection": {"checkedBy": "x"}}}, ["SN1", "SN2"])

    def test_nothing_sent(self):
        self.assertEqual(dp._clean_qc_by_serial(None, ["SN1"]), {})
        self.assertEqual(dp._clean_qc_by_serial({"SN1": {"qc": "Pending"}}, ["SN1"]), {})


if __name__ == "__main__":
    unittest.main()
