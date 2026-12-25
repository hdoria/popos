// Office files with only the parts that say what they are.
import JSZip from "jszip";

const OPEN = "application/vnd.openxmlformats-officedocument.";
export const MAIN = {
  docx: `${OPEN}wordprocessingml.document.main+xml`,
  pptx: `${OPEN}presentationml.presentation.main+xml`,
  xlsx: `${OPEN}spreadsheetml.sheet.main+xml`,
} as const;

export const zipOf = async (parts: Record<string, string>): Promise<Buffer> => {
  const zip = new JSZip();
  for (const [name, text] of Object.entries(parts)) {
    zip.file(name, text);
  }
  return await zip.generateAsync({
    compression: "DEFLATE",
    type: "nodebuffer",
  });
};

export const officeFile = async (
  types: readonly string[],
  parts: Record<string, string> = {}
): Promise<Buffer> =>
  await zipOf({
    "[Content_Types].xml": `<Types>${types.map((type, n) => `<Override PartName="/${n}" ContentType="${type}"/>`).join("")}</Types>`,
    ...parts,
  });
