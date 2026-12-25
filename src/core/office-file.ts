// Whether a file is the Office document its extension says, with nothing the
// open format has no name for. A file lists its own parts, and what each is
// tied to, and the Office programs go by those lists. So every one of them has
// to be known here: macros, controls and what is yet to be made up are not.
// What is inside a part isn't read, nor where a link leads.
import { zipFromBuffer } from "./zip";
import type { Zip } from "./zip";

const MB = 1024 * 1024;
// What is read of each list, once unpacked. Each link of a sheet is in the
// second, and a sheet may have 65,530.
const TYPES_MOST = MB;
const TIES_MOST = 16 * MB;

const TYPES = "[Content_Types].xml";
const OPEN = "application/vnd.openxmlformats-officedocument.";
const MAIN = new Map([
  ["docx", `${OPEN}wordprocessingml.document.main+xml`],
  ["pptx", `${OPEN}presentationml.presentation.main+xml`],
  ["xlsx", `${OPEN}spreadsheetml.sheet.main+xml`],
]);

// The open format's own, media, and what Microsoft's programs and LibreOffice
// add of comments, styles and drawings.
const KNOWN_TYPES = [
  /^application\/vnd\.openxmlformats-(?:officedocument|package)\.(?!oleObject$)[\w.+-]+$/iu,
  /^(?:audio|image|video)\/[\w.+-]+$/iu,
  /^application\/(?:xml|x-fontdata)$/iu,
  /^application\/vnd\.ms-office\.(?:chartcolorstyle|chartex|chartstyle|drawingml\.diagramDrawing)\+xml$/iu,
  /^application\/vnd\.ms-excel\.(?:person|threadedcomments)\+xml$/iu,
  /^application\/vnd\.ms-powerpoint\.(?:authors|changesinfo|comments|revisioninfo)\+xml$/iu,
  /^application\/vnd\.ms-word\.stylesWithEffects\+xml$/iu,
];
const KNOWN_TIES = [
  /^http:\/\/schemas\.openxmlformats\.org\/(?:[\w-]+\/)+(?!(?:attachedTemplate|control|oleObject)$)[\w-]+$/iu,
  /^http:\/\/schemas\.microsoft\.com\/office\/[\d/]+\/relationships\/(?:authors|chartColorStyle|chartEx|chartStyle|comments|commentsExtended|commentsExtensible|commentsIds|changesInfo|diagramDrawing|hdphoto|media|people|person|revisionInfo|stylesWithEffects|threadedComment)$/iu,
];

// What would make the words of a list be other than the ones read here: letters
// of two bytes, names of its own, and another alphabet.
const DISGUISED = /\0|<!|encoding\s*=\s*["'](?!utf-8["'])/iu;

// Every value of an attribute, or undefined when the text can't be trusted.
function valuesOf(text: string, attribute: RegExp): string[] | undefined {
  return DISGUISED.test(text)
    ? undefined
    : [...text.matchAll(attribute)].map(({ groups }) => groups?.value ?? "");
}
const TYPE_OF_PART =
  /\bContentType\s*=\s*(?<quote>["'])(?<value>.*?)\k<quote>/gsu;
const TYPE_OF_TIE = /\bType\s*=\s*(?<quote>["'])(?<value>.*?)\k<quote>/gsu;

const allKnown = (
  values: readonly string[] | undefined,
  known: readonly RegExp[]
): boolean =>
  values?.every((value) => known.some((one) => one.test(value))) ?? false;

function onlyKnown(zip: Zip, main: string): boolean {
  const parts = [...zip.entries.values()];
  const ties = parts.filter(({ name }) => /\.rels$/iu.test(name));
  const lists = parts.filter(
    ({ name }) => name.toLowerCase() === TYPES.toLowerCase()
  );
  if (
    zip.locked.length > 0 ||
    lists.length !== 1 ||
    ties.reduce((sum, { size }) => sum + size, 0) > TIES_MOST
  ) {
    return false;
  }
  const read = (name: string, most: number): string =>
    zip.read(name, most)?.toString("utf-8") ?? "";
  const types = valuesOf(read(TYPES, TYPES_MOST), TYPE_OF_PART);
  return (
    types?.includes(main) === true &&
    allKnown(types, KNOWN_TYPES) &&
    ties.every(({ name }) =>
      allKnown(valuesOf(read(name, TIES_MOST), TYPE_OF_TIE), KNOWN_TIES)
    )
  );
}

export function isOfficeFile(name: string, data: Buffer): boolean {
  const main = MAIN.get(
    /\.(?<ext>[a-z]+)$/iu.exec(name)?.groups?.ext?.toLowerCase() ?? ""
  );
  if (main === undefined) {
    return false;
  }
  try {
    return onlyKnown(zipFromBuffer(data), main);
  } catch {
    // Not a file its program would open.
    return false;
  }
}
