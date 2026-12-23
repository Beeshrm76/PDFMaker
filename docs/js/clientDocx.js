/** Pure-JS DOCX builder and reader via JSZip for standalone GitHub Pages operation. */

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function paragraphXml(text, opts = {}) {
  const { bold = false, italic = false, sizePt = 11, heading = 0 } = opts;
  const sz = Math.round(sizePt * 2);
  let pPr = "";
  if (heading === 1) {
    pPr = '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>';
  } else if (heading === 2) {
    pPr = '<w:pPr><w:pStyle w:val="Heading2"/></w:pPr>';
  }
  const rPr = `<w:rPr>${bold ? "<w:b/>" : ""}${italic ? "<w:i/>" : ""}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`;
  const lines = String(text || "").split(/\r?\n/);
  const runs = lines
    .map((ln, idx) => `${idx > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXml(ln)}</w:t>`)
    .join("");
  return `<w:p>${pPr}<w:r>${rPr}${runs}</w:r></w:p>`;
}

function imageParagraphXml(rId, imgIndex, widthPx, heightPx, maxWIn = 6.5, maxHIn = 9.0) {
  const aspect = heightPx / Math.max(1, widthPx);
  let wIn = maxWIn;
  let hIn = wIn * aspect;
  if (hIn > maxHIn) {
    hIn = maxHIn;
    wIn = hIn / Math.max(1e-4, aspect);
  }
  const cx = Math.round(wIn * 914400);
  const cy = Math.round(hIn * 914400);
  return `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${imgIndex}" name="Image ${imgIndex}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${imgIndex}" name="img_${imgIndex}.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

/**
 * Build a valid .docx Blob from an array of page items:
 * [{ textLines: string[], imageBytes: Uint8Array|null, width: number, height: number, useImage: boolean }]
 */
export async function buildDocxBlob(items, { title = null } = {}) {
  const JSZip = window.JSZip;
  if (!JSZip) throw new Error("JSZip not loaded.");
  const zip = new JSZip();

  const bodyParts = [];
  if (title) {
    bodyParts.push(paragraphXml(title, { bold: true, sizePt: 18, heading: 1 }));
  }

  const relsEntries = [];
  let imgCounter = 0;

  items.forEach((item, idx) => {
    if (item.includeText && item.textLines?.length) {
      for (const line of item.textLines) {
        if (line.trim()) {
          bodyParts.push(paragraphXml(line, { sizePt: 11 }));
        }
      }
    }
    if (item.includeImage && item.imageBytes) {
      imgCounter++;
      const rId = `rIdImg${imgCounter}`;
      const mediaName = `media/page_${imgCounter}.png`;
      zip.file(`word/${mediaName}`, item.imageBytes);
      relsEntries.push(
        `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${mediaName}"/>`
      );
      bodyParts.push(imageParagraphXml(rId, imgCounter, item.width, item.height));
    }
    if (idx < items.length - 1) {
      bodyParts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    }
  });

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  ${relsEntries.join("\n  ")}
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${bodyParts.join("\n    ")}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="864" w:right="1008" w:bottom="864" w:left="1008"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  zip.file("[Content_Types].xml", contentTypes);
  zip.file("_rels/.rels", rootRels);
  zip.file("word/_rels/document.xml.rels", docRels);
  zip.file("word/styles.xml", stylesXml);
  zip.file("word/document.xml", documentXml);

  return zip.generateAsync({
    type: "blob",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}

/**
 * Parse a .docx ArrayBuffer into an array of readable blocks [{kind: 'heading'|'paragraph'|'table', ...}]
 */
export async function parseDocxToBlocks(arrayBuffer) {
  const JSZip = window.JSZip;
  if (!JSZip) throw new Error("JSZip not loaded.");
  const zip = await JSZip.loadAsync(arrayBuffer);
  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("Invalid .docx file (missing word/document.xml).");
  const xmlText = await docFile.async("string");
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlText, "application/xml");

  const blocks = [];
  const body = xmlDoc.getElementsByTagNameNS("*", "body")[0];
  if (!body) return blocks;

  for (const child of Array.from(body.children)) {
    const local = child.localName;
    if (local === "p") {
      const pStyle = child.getElementsByTagNameNS("*", "pStyle")[0];
      const styleVal = (pStyle?.getAttribute("w:val") || pStyle?.getAttribute("val") || "").toLowerCase();
      const texts = Array.from(child.getElementsByTagNameNS("*", "t")).map((n) => n.textContent || "");
      const joined = texts.join("").trim();
      if (joined) {
        const isH1 = styleVal.includes("heading1") || styleVal === "title";
        const isH2 = styleVal.includes("heading");
        blocks.push({
          kind: isH1 ? "h1" : isH2 ? "h2" : "p",
          text: joined,
        });
      }
    } else if (local === "tbl") {
      const rows = Array.from(child.getElementsByTagNameNS("*", "tr")).map((tr) =>
        Array.from(tr.getElementsByTagNameNS("*", "tc")).map((tc) =>
          Array.from(tc.getElementsByTagNameNS("*", "t"))
            .map((n) => n.textContent || "")
            .join("")
            .trim()
        )
      );
      if (rows.length) blocks.push({ kind: "table", rows });
    }
  }
  return blocks;
}
