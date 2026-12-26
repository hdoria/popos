// Written words as a voice says them (docs/adr/0019-voz-dos-agentes.md). What
// only makes sense on a screen (tables, code, addresses, marks) goes, and a long
// text stops at the end of a sentence.

const SENTENCE = /[^.!?…]+(?:[.!?…]+|$)/gu;

// A line as it is heard: a list's items and a title end like sentences.
function heard(line: string): string {
  const words = line
    .replace(/^\s*(?:#{1,6}|[-*+>]|\d{1,3}[.)])\s+/u, "")
    .replaceAll(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replaceAll(/\[(?<label>[^\]]*)\]\([^)]*\)/gu, "$<label>")
    .replaceAll(/https?:\/\/\S+/gu, "")
    .replaceAll(/[*_~`]+/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(words)) {
    return "";
  }
  return /[.!?…:;,]$/u.test(words) ? words : `${words}.`;
}

export function aloud(text: string): string {
  const lines: string[] = [];
  let code = false;
  for (const line of text.split("\n")) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      code = !code;
    } else if (!code && !line.trimStart().startsWith("|")) {
      lines.push(heard(line));
    }
  }
  return lines.filter(Boolean).join(" ");
}

// The whole sentences that fit, at least part of the first one, and whether
// something was left out.
export function firstSentences(
  text: string,
  limit: number
): { cut: boolean; text: string } {
  if (text.length <= limit) {
    return { cut: false, text };
  }
  let kept = "";
  for (const [sentence] of text.matchAll(SENTENCE)) {
    if (kept.length + sentence.length > limit) {
      break;
    }
    kept += sentence;
  }
  return { cut: true, text: kept.trim() || text.slice(0, limit).trim() };
}

// The kind of voice a name suggests, in the languages here. A guess, until
// someone can choose an agent's voice.
export function voiceHint(name: string): "feminine" | "masculine" {
  const [first = ""] = name.trim().toLowerCase().split(/\s+/u);
  return /[aá]$/u.test(first) ? "feminine" : "masculine";
}
