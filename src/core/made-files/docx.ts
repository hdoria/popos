// A document as a Word file: its styles are Word's own headings, lists and tables, so whoever gets it can edit it.
// What it says is text inside the parts below and nothing else: no link, no field, no picture, no macro and nothing
// from outside the file.
import JSZip from "jszip";

import type { Block, Line } from "./blocks";

const xml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const PART = "application/vnd.openxmlformats-officedocument.wordprocessingml";

// Sizes are in twentieths of a point: A4 with 2 cm around, and the width between them.
const PAGE = { high: 16_838, margin: 1134, wide: 11_906 } as const;
const BODY = PAGE.wide - 2 * PAGE.margin;
const INDENT = 360;
const DEPTHS = [0, 1, 2, 3];
const BULLETS = 1;

const text = (said: string): string =>
  `<w:t xml:space="preserve">${xml(said)}</w:t>`;

const runs = (line: Line): string =>
  line
    .map(
      (run) =>
        `<w:r>${run.bold ? "<w:rPr><w:b/></w:rPr>" : ""}${text(run.text)}</w:r>`
    )
    .join("");

const paragraph = (style: string, inside: string): string =>
  `<w:p>${style === "" ? "" : `<w:pPr>${style}</w:pPr>`}${inside}</w:p>`;

const EDGES = ["top", "left", "bottom", "right", "insideH", "insideV"]
  .map((e) => `<w:${e} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`)
  .join("");

function table(rows: readonly Line[][]): string {
  const count = Math.max(...rows.map((row) => row.length));
  const wide = Math.floor(BODY / count);
  const cell = (line: Line, head: boolean): string =>
    `<w:tc><w:tcPr><w:tcW w:w="${wide}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : ""}</w:tcPr>${paragraph('<w:spacing w:after="0"/>', runs(head ? line.map((run) => ({ ...run, bold: true })) : line))}</w:tc>`;
  const row = (cells: Line[], r: number): string =>
    `<w:tr><w:trPr>${r === 0 ? "<w:tblHeader/>" : ""}</w:trPr>${Array.from({ length: count }, (_none, c) => cell(cells[c] ?? [], r === 0)).join("")}</w:tr>`;
  const columns = `<w:gridCol w:w="${wide}"/>`.repeat(count);
  // Word wants a paragraph after a table, and joins two tables that have none between them.
  return `<w:tbl><w:tblPr><w:tblW w:w="${wide * count}" w:type="dxa"/><w:tblBorders>${EDGES}</w:tblBorders><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${columns}</w:tblGrid>${rows.map(row).join("")}</w:tbl>${paragraph("", "")}`;
}

// The body, and how many numbered lists it has: each is its own, so the next one starts again.
function body(blocks: readonly Block[]): { lists: number[]; xml: string } {
  const parts: string[] = [];
  // Where each numbered list starts.
  const lists: number[] = [];
  let numbered = false;
  for (const block of blocks) {
    if (block.kind === "item") {
      if (block.number === undefined) {
        numbered &&= block.depth > 0;
      } else if (!numbered) {
        lists.push(block.number);
        numbered = true;
      }
      const list =
        block.number === undefined ? BULLETS : BULLETS + lists.length;
      parts.push(
        paragraph(
          `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${block.depth}"/><w:numId w:val="${list}"/></w:numPr>`,
          runs(block.line)
        )
      );
      continue;
    }
    numbered = false;
    switch (block.kind) {
      case "heading": {
        parts.push(
          paragraph(
            `<w:pStyle w:val="Heading${block.level}"/>`,
            runs(block.line)
          )
        );
        break;
      }
      case "code": {
        const lines = block.text.split("\n").map(text).join("<w:br/>");
        parts.push(
          paragraph('<w:pStyle w:val="Code"/>', `<w:r>${lines}</w:r>`)
        );
        break;
      }
      case "table": {
        parts.push(table(block.rows));
        break;
      }
      case "rule": {
        parts.push(
          paragraph(
            '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr>',
            ""
          )
        );
        break;
      }
      case "paragraph": {
        parts.push(paragraph("", runs(block.line)));
        break;
      }
      default: {
        break;
      }
    }
  }
  return { lists, xml: parts.join("") };
}

const heading = (level: number, size: number): string =>
  `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${size * 8}" w:after="80"/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;

const styles = (lang: string): string =>
  `${HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="${xml(lang)}"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${heading(1, 36)}${heading(2, 28)}${heading(3, 24)}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/><w:sz w:val="18"/></w:rPr></w:style></w:styles>`;

const levels = (format: string, sign: (depth: number) => string): string =>
  DEPTHS.map(
    (d) =>
      `<w:lvl w:ilvl="${d}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${sign(d)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${INDENT * (d + 1) + INDENT}" w:hanging="${INDENT}"/></w:pPr></w:lvl>`
  ).join("");

function numbering(lists: readonly number[]): string {
  const nums = lists.map(
    (start, i) =>
      `<w:num w:numId="${BULLETS + 1 + i}"><w:abstractNumId w:val="1"/>${DEPTHS.map((d) => `<w:lvlOverride w:ilvl="${d}"><w:startOverride w:val="${d === 0 ? start : 1}"/></w:lvlOverride>`).join("")}</w:num>`
  );
  return `${HEAD}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels("bullet", () => "•")}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels("decimal", (d) => `%${d + 1}.`)}</w:abstractNum><w:num w:numId="${BULLETS}"><w:abstractNumId w:val="0"/></w:num>${nums.join("")}</w:numbering>`;
}

export async function docxOf(
  blocks: readonly Block[],
  about: { lang: string; title: string }
): Promise<Buffer> {
  const inside = body(blocks);
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${PART}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${PART}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${PART}.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`
  );
  zip.file(
    "_rels/.rels",
    `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="${PACKAGE}/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`
  );
  zip.file(
    "docProps/core.xml",
    `${HEAD}<cp:coreProperties xmlns:cp="${PACKAGE}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(about.title)}</dc:title></cp:coreProperties>`
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${OFFICE}/relationships/numbering" Target="numbering.xml"/></Relationships>`
  );
  zip.file("word/styles.xml", styles(about.lang));
  zip.file("word/numbering.xml", numbering(inside.lists));
  zip.file(
    "word/document.xml",
    `${HEAD}<w:document ${W}><w:body>${inside.xml}<w:sectPr><w:pgSz w:w="${PAGE.wide}" w:h="${PAGE.high}"/><w:pgMar w:top="${PAGE.margin}" w:right="${PAGE.margin}" w:bottom="${PAGE.margin}" w:left="${PAGE.margin}" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`
  );
  return await zip.generateAsync({
    compression: "DEFLATE",
    type: "nodebuffer",
  });
}
