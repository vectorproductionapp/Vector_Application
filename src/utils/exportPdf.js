import * as XLSX from "xlsx";
import { formatDate } from "./date";

let qcPdfModulesPromise;
const imageDataUrlPromises = new Map();

function loadQcPdfModules() {
  if (!qcPdfModulesPromise) {
    qcPdfModulesPromise = Promise.all([
      import("jspdf"),
      import("jspdf-autotable"),
    ]).catch((error) => {
      qcPdfModulesPromise = undefined;
      throw error;
    });
  }
  return qcPdfModulesPromise;
}

function loadImageAsDataUrl(url) {
  if (!url) return Promise.resolve(null);
  if (!imageDataUrlPromises.has(url)) {
    const imagePromise = fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error("Logo could not be loaded");
        return response.blob();
      })
      .then((blob) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      }))
      .catch((error) => {
        imageDataUrlPromises.delete(url);
        throw error;
      });
    imageDataUrlPromises.set(url, imagePromise);
  }
  return imageDataUrlPromises.get(url);
}

/** Warm the lazily loaded PDF code and logo cache before the user clicks Download. */
export function prepareQcReportPdf(logoUrl) {
  return Promise.allSettled([
    loadQcPdfModules(),
    loadImageAsDataUrl(logoUrl),
  ]);
}
 
// ---- helpers (mirrors exportPdf.js conventions) -----------------------
function sanitizeFileName(name) {
  return (name || "export")
    .toString()
    .trim()
    .replace(/[^a-z0-9-_]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}
 
function formatExportTimestamp(date = new Date()) {
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
 
// Rough pt -> Excel character-width conversion for columns that
// specified a `width` (matches jspdf-autotable's `cellWidth` usage).
function ptToExcelWidth(pt) {
  return Math.max(8, Math.round(pt / 6));
}
 
// ---- table export (BOQ, StockRegister, DailyProduction, etc.) --------
/**
 * columns: [{ key, label, format?, width? }]
 * rows:    [{ [key]: value, ... }]
 * Same signature as exportTableToPdf — drop-in replacement.
 */
export function exportTableToExcel({ title, columns, rows, fileName }) {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error("exportTableToExcel: `columns` must be a non-empty array.");
  }
 
  const headers = columns.map((column) => column.label ?? column.key);
 
  const body = (rows || []).map((row) =>
    columns.map((column) => {
      const raw = row[column.key];

      // Date columns are stored as YYYY-MM-DD but rendered DD-MM-YYYY in the
      // table (DataTable applies formatDate for `isDate`).  Export them the
      // same way so the file matches exactly what the user sees on screen.
      if (column.isDate && !column.format) {
        return formatDate(raw);
      }

      const value = column.format ? column.format(raw, row) : raw;
      return value === null || value === undefined ? "" : value;
    })
  );
 
  // Title + timestamp banner rows, then a blank spacer, then the table —
  // mirrors the header banner drawn on every PDF page.
  const bannerRows = [
    [title || "Report"],
    [`Exported ${formatExportTimestamp()}`],
    [],
  ];
 
  const worksheetData = [...bannerRows, headers, ...body];
  const worksheet = XLSX.utils.aoa_to_sheet(worksheetData);
 
  const headerRowIndex = bannerRows.length; // 0-based row where headers sit
 
  // Column widths: honor explicit `width` (pt, like the PDF), else auto-size
  worksheet["!cols"] = columns.map((column, i) => {
    if (column.width) return { wch: ptToExcelWidth(column.width) };
    const maxLen = Math.max(
      String(headers[i]).length,
      ...body.map((row) => String(row[i] ?? "").length)
    );
    return { wch: Math.min(Math.max(maxLen + 2, 10), 40) };
  });
 
  // Merge the title/timestamp rows across all columns
  worksheet["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: columns.length - 1 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: columns.length - 1 } },
  ];
 
  // Bold the title, italic the timestamp, bold the header row
  const titleCell = worksheet[XLSX.utils.encode_cell({ r: 0, c: 0 })];
  if (titleCell) titleCell.s = { font: { bold: true, sz: 14 } };
 
  const tsCell = worksheet[XLSX.utils.encode_cell({ r: 1, c: 0 })];
  if (tsCell) tsCell.s = { font: { italic: true, sz: 9, color: { rgb: "666564" } } };
 
  for (let c = 0; c < columns.length; c += 1) {
    const cellRef = XLSX.utils.encode_cell({ r: headerRowIndex, c });
    if (worksheet[cellRef]) {
      worksheet[cellRef].s = {
        font: { bold: true, color: { rgb: "FFF2F0" } },
        fill: { fgColor: { rgb: "251714" } },
      };
    }
  }
 
  // Freeze panes below the header row so it stays visible on scroll
  worksheet["!freeze"] = { xSplit: 0, ySplit: headerRowIndex + 1 };
  worksheet["!autofilter"] = {
    ref: XLSX.utils.encode_range(
      { r: headerRowIndex, c: 0 },
      { r: headerRowIndex, c: columns.length - 1 }
    ),
  };
 
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, (title || "Sheet1").slice(0, 31));
 
  const safeName = sanitizeFileName(fileName || title);
  XLSX.writeFile(workbook, `${safeName}.xlsx`);
}

/** Generate the completed Daily Production QC inspection as a printable PDF. */
/** With `asBlob`, returns the PDF as a Blob instead of saving it (for zips). */
export async function exportQcReportToPdf({ model, serial, inspection, logoUrl, asBlob = false }) {
  if (!inspection || !Array.isArray(inspection.items) || inspection.items.length === 0) {
    throw new Error("A completed QC inspection is required to generate the report.");
  }

  const [pdfModules, logoResult] = await Promise.all([
    loadQcPdfModules(),
    loadImageAsDataUrl(logoUrl).then(
      (dataUrl) => ({ dataUrl }),
      () => ({ dataUrl: null })
    ),
  ]);
  const [{ jsPDF }, { default: autoTable }] = pdfModules;

  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const bronze = [185, 130, 44];
  const dark = [17, 24, 39];
  const muted = [75, 85, 99];

  let logoAdded = false;
  if (logoResult.dataUrl) {
    try {
      doc.addImage(logoResult.dataUrl, "PNG", 14, 4.5, 13, 17.3);
      logoAdded = true;
    } catch (_) {
      logoAdded = false;
    }
  }
  if (!logoAdded) {
    doc.setTextColor(...dark);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(16);
    doc.text("VECTOR", 14, 17);
  }
  doc.setFontSize(9);
  doc.setTextColor(...muted);
  doc.text("Format no: VIPL/F/23", pageWidth - 14, 17, { align: "right" });

  doc.setDrawColor(...bronze);
  doc.setLineWidth(0.6);
  doc.line(14, 22, pageWidth - 14, 22);

  doc.setTextColor(...dark);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("QC REPORT FOR POWER CONDITIONER", pageWidth / 2, 32, { align: "center" });

  doc.setFontSize(9.5);
  doc.setFont("helvetica", "normal");
  const details = [
    ["Make", "Vector"],
    ["Model", model || "-"],
    ["Serial No.", serial || "-"],
    ["QC Inspection Date", inspection.inspectionDate || "-"],
  ];
  details.forEach(([label, value], index) => {
    const y = 43 + (index * 6);
    doc.setFont("helvetica", "bold");
    doc.text(`${label}:`, 14, y);
    doc.setFont("helvetica", "normal");
    doc.text(String(value), 50, y);
  });

  autoTable(doc, {
    startY: 70,
    head: [["S.No", "Description", "Method of Check", "Status"]],
    body: inspection.items.map((item) => [
      item.number,
      String(item.description || "").replace(/\u2014/g, "-"),
      item.method,
      item.status,
    ]),
    theme: "grid",
    styles: { font: "helvetica", fontSize: 8.3, cellPadding: 2.2, textColor: dark, lineColor: [209, 213, 219] },
    headStyles: { fillColor: bronze, textColor: [11, 11, 13], fontStyle: "bold", lineColor: bronze },
    columnStyles: {
      0: { cellWidth: 14, halign: "center" },
      1: { cellWidth: 76 },
      2: { cellWidth: 58 },
      3: { cellWidth: 28, halign: "center", fontStyle: "bold" },
    },
    margin: { left: 14, right: 14 },
    didDrawPage: () => {
      const pageHeight = doc.internal.pageSize.getHeight();
      doc.setFontSize(7.5);
      doc.setTextColor(...muted);
      doc.text(`QC Report - ${serial || "Assembly Unit"}`, 14, pageHeight - 8);
      doc.text(`Page ${doc.getNumberOfPages()}`, pageWidth - 14, pageHeight - 8, { align: "right" });
    },
  });

  const signoffY = Math.min((doc.lastAutoTable?.finalY || 210) + 14, 270);
  const signoffs = [
    ["Checked By", inspection.checkedBy || "-"],
    ["Verified By", inspection.verifiedBy || "-"],
    ["Authorized By", inspection.authorizedBy || "-"],
  ];
  const signoffWidth = (pageWidth - 28) / 3;
  signoffs.forEach(([label, value], index) => {
    const x = 14 + (index * signoffWidth);
    doc.setDrawColor(156, 163, 175);
    doc.line(x, signoffY, x + signoffWidth - 8, signoffY);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(...dark);
    doc.text(label, x, signoffY + 5);
    doc.setFont("helvetica", "normal");
    doc.text(String(value), x, signoffY + 10);
  });

  if (asBlob) return doc.output("blob");
  const safeSerial = sanitizeFileName(serial || "assembly-unit");
  doc.save(`qc-report-${safeSerial}.pdf`);
  return null;
}

/** Image dimensions of a data URL, so a photo keeps its aspect ratio in the PDF. */
function imageSize(dataUrl) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
}

/**
 * One defective unit as a printable PDF: its details, then its photos.
 * fields:  [{ label, value }]  (already formatted for display)
 * photos:  [{ url, name }]     images that cannot be fetched are listed by name
 * files:   [string]            names of the non-image attachments
 */
export async function exportDefectReportToPdf({ title, subtitle, fields, photos = [], files = [], logoUrl, fileName }) {
  const [pdfModules, logoResult] = await Promise.all([
    loadQcPdfModules(),
    loadImageAsDataUrl(logoUrl).then((dataUrl) => ({ dataUrl }), () => ({ dataUrl: null })),
  ]);
  const [{ jsPDF }, { default: autoTable }] = pdfModules;

  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const bronze = [185, 130, 44];
  const dark = [17, 24, 39];
  const muted = [75, 85, 99];

  let logoAdded = false;
  if (logoResult.dataUrl) {
    try {
      doc.addImage(logoResult.dataUrl, "PNG", 14, 4.5, 13, 17.3);
      logoAdded = true;
    } catch (_) {
      logoAdded = false;
    }
  }
  if (!logoAdded) {
    doc.setTextColor(...dark);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(16);
    doc.text("VECTOR", 14, 17);
  }
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(...muted);
  doc.text(`Generated ${formatExportTimestamp()}`, pageWidth - 14, 17, { align: "right" });
  doc.setDrawColor(...bronze);
  doc.setLineWidth(0.6);
  doc.line(14, 22, pageWidth - 14, 22);

  doc.setTextColor(...dark);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text(title || "DEFECTIVE UNIT REPORT", pageWidth / 2, 32, { align: "center" });
  if (subtitle) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(...muted);
    doc.text(subtitle, pageWidth / 2, 38, { align: "center" });
  }

  const footer = () => {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...muted);
    doc.text(subtitle || title || "Defective Unit", 14, pageHeight - 8);
    doc.text(`Page ${doc.getNumberOfPages()}`, pageWidth - 14, pageHeight - 8, { align: "right" });
  };

  autoTable(doc, {
    startY: 44,
    body: fields.map(({ label, value }) => [label, value === null || value === undefined || value === "" ? "-" : String(value)]),
    theme: "grid",
    styles: { font: "helvetica", fontSize: 9, cellPadding: 2.6, textColor: dark, lineColor: [209, 213, 219], valign: "top" },
    columnStyles: {
      0: { cellWidth: 52, fontStyle: "bold", fillColor: [249, 246, 238] },
      1: { cellWidth: "auto" },
    },
    margin: { left: 14, right: 14, bottom: 16 },
    didDrawPage: footer,
  });

  let y = (doc.lastAutoTable?.finalY || 60) + 10;
  const heading = (text) => {
    if (y > pageHeight - 30) { doc.addPage(); footer(); y = 20; }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(...dark);
    doc.text(text, 14, y);
    y += 6;
  };

  // Photos: two per row, each kept to its aspect ratio.
  const loaded = [];
  const skipped = [];
  for (const photo of photos) {
    try {
      const dataUrl = await loadImageAsDataUrl(photo.url);
      const size = dataUrl && (await imageSize(dataUrl));
      if (size) loaded.push({ ...photo, dataUrl, size });
      else skipped.push(photo.name);
    } catch (_) {
      skipped.push(photo.name);
    }
  }
  if (loaded.length) {
    heading("Photos");
    const gap = 6;
    const boxW = (pageWidth - 28 - gap) / 2;
    const boxH = 70;
    loaded.forEach((photo, index) => {
      const col = index % 2;
      if (col === 0 && y + boxH > pageHeight - 16) { doc.addPage(); footer(); y = 20; }
      const scale = Math.min(boxW / photo.size.width, boxH / photo.size.height);
      const w = photo.size.width * scale;
      const h = photo.size.height * scale;
      const x = 14 + col * (boxW + gap);
      try {
        const format = /^data:image\/png/i.test(photo.dataUrl) ? "PNG" : "JPEG";
        doc.addImage(photo.dataUrl, format, x + (boxW - w) / 2, y, w, h);
      } catch (_) {
        skipped.push(photo.name);
      }
      if (col === 1 || index === loaded.length - 1) y += boxH + gap;
    });
  }

  const listed = [...files, ...skipped];
  if (listed.length) {
    heading("Other attachments");
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(...muted);
    listed.forEach((name) => {
      if (y > pageHeight - 16) { doc.addPage(); footer(); y = 20; }
      doc.text(`- ${name}`, 16, y);
      y += 5;
    });
  }

  doc.save(`${sanitizeFileName(fileName || title || "defective-unit")}.pdf`);
}
