import React, { useState } from "react";
import Swal from "sweetalert2";
import { Download, Loader2 } from "lucide-react";
import { exportDefectReportToPdf } from "../utils/exportPdf";
import { VECTOR_PDF_LOGO_URL } from "../utils/qcInspection";
import { entryName } from "./AttachmentsEditor";

/**
 * A "PDF" button for each table row (Materials Rejected, Supplier Rating):
 * the record as a one-page report with the Vector header, every field, its
 * photos and a list of its other files (same layout as Defective Units).
 *
 *   build(row) => { title, subtitle, fields: [{label, value}], files, fileName }
 *
 * Returns `pdfButton(row)` for DataTable's renderExtraActions.
 */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)(\?|$)/i;
const SWAL_THEME = { customClass: { popup: "swal-vector-popup" } };

export default function useRowPdf(build) {
  const [busyId, setBusyId] = useState(null);

  const download = async (row) => {
    setBusyId(row.id);
    try {
      const { files = [], ...report } = build(row);
      const isImage = (f) => IMAGE_FILE.test(f.url || "") || IMAGE_FILE.test(f.name || "");
      await exportDefectReportToPdf({
        ...report,
        photos: files.filter(isImage).map((f) => ({ url: f.url, name: entryName(f) })),
        files: files.filter((f) => !isImage(f)).map((f) => entryName(f)),
        logoUrl: VECTOR_PDF_LOGO_URL,
      });
    } catch (err) {
      Swal.fire({ title: "Could not create the PDF", text: err?.message || "Please try again.", icon: "error", confirmButtonColor: "var(--accent)", ...SWAL_THEME });
    } finally {
      setBusyId(null);
    }
  };

  const pdfButton = (row) => (
    <button
      type="button"
      className="data-table-view-btn"
      onClick={() => download(row)}
      disabled={busyId === row.id}
      title="Download this record as PDF"
      aria-label="Download this record as PDF"
    >
      {busyId === row.id ? <Loader2 size={15} className="spin" /> : <Download size={15} />} PDF
    </button>
  );

  return pdfButton;
}
