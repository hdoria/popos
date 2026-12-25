// Whether a file is the Office document its extension says, with no macros. It
// is told by what the file declares of its own parts, which the Office programs
// go by too. Nothing else in it is read.
import { zipFromBuffer } from "./zip";

const TYPES = "[Content_Types].xml";
const TYPES_MOST = 1024 * 1024;
const OPEN = "application/vnd.openxmlformats-officedocument.";
const MAIN = new Map([
  ["docx", `"${OPEN}wordprocessingml.document.main+xml"`],
  ["pptx", `"${OPEN}presentationml.presentation.main+xml"`],
  ["xlsx", `"${OPEN}spreadsheetml.sheet.main+xml"`],
]);
const MACROS = /macroEnabled|vba/iu;
// A letter written as its number, which would hide the words above.
const DISGUISED = /&#/u;

export function isOfficeFile(name: string, data: Buffer): boolean {
  const main = MAIN.get(
    /\.(?<ext>[a-z]+)$/iu.exec(name)?.groups?.ext?.toLowerCase() ?? ""
  );
  if (main === undefined) {
    return false;
  }
  try {
    const zip = zipFromBuffer(data);
    const types = zip.read(TYPES, TYPES_MOST)?.toString("utf-8") ?? "";
    return (
      types.includes(main) &&
      !MACROS.test(types) &&
      !DISGUISED.test(types) &&
      ![...zip.entries.keys()].some((part) => MACROS.test(part))
    );
  } catch {
    // Not a file its program would open.
    return false;
  }
}
