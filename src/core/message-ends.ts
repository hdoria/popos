// A long message as its opening and its end: a question or a request is usually at the end of a long reply ("…posso
// disparar agora?"), and whoever picks who answers needs it to know who is waiting for an answer.
const CUT = " […] ";

export function opensAndEnds(text: string, max: number): string {
  const flat = text.replaceAll(/\s+/gu, " ").trim();
  if (flat.length <= max) {
    return flat;
  }
  const half = Math.floor((max - CUT.length) / 2);
  return `${flat.slice(0, half).trimEnd()}${CUT}${flat.slice(-half).trimStart()}`;
}
