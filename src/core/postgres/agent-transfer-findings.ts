// What someone should look at before an agents file leaves here: the text an
// agent is told and a skill's recipe are written by people, and may say what is
// nobody else's business. It warns and changes nothing: only a person can tell.
import {
  AGENT_FILE_FINDINGS,
  AGENT_FILE_FINDINGS_MOST,
} from "../../shared/agent-transfer";
import type { AgentFileFinding } from "../../shared/agent-transfer";
import { MASK, maskSecrets } from "../step-text";

const MOST = AGENT_FILE_FINDINGS_MOST;
// Of what may be no password at all, in all of the texts, how many come before the
// rest.
const DOUBTED = 10;
const SHOWN = 80;
const DIGITS = 9;

// Each starts where a word does and repeats a bounded number of times, so a
// long text can't hold the server.
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/gu;
const LINK =
  /\bhttps?:\/\/[^\s<>"')\]]{1,500}|(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/giu;
const NUMBER = /(?<![\w.])\+?\(?\d[\d ()./-]{7,24}\d(?!\w)/gu;
// The addresses that post to a chat or start an automation for whoever holds them:
// after what `head` shows, all of it is the key.
const PORT = String.raw`(?::\d{1,5})?\/`;
const HOOKS = [
  String.raw`hooks\.slack(?:-gov)?\.com${PORT}`,
  String.raw`hooks\.zapier\.com${PORT}`,
  String.raw`hook\.(?:[\w-]{1,20}\.)?(?:make(?:\.celonis)?|integromat)\.com${PORT}`,
  String.raw`(?:\w{1,20}\.)?discord(?:app)?\.com${PORT}api\/(?:v\d{1,3}\/)?webhooks\/`,
  String.raw`[\w-]{1,63}\.webhook\.office\.com${PORT}`,
  String.raw`outlook\.office(?:365)?\.com${PORT}webhook\w{0,3}\/`,
  String.raw`chat\.googleapis\.com${PORT}v1\/spaces\/`,
  String.raw`api\.telegram\.org${PORT}(?:file\/)?bot`,
].join("|");
const HOOK = new RegExp(
  String.raw`(?<head>(?<![\w.-])(?:https?:\/\/)?(?:${HOOKS}))[^\s<>"')\]]+`,
  "giu"
);
// What signs an address, so that it opens for anyone: Power Automate's, a file's.
const SIGNED =
  /(?<head>[?&;](?:(?:x-(?:amz|goog)-)?sig(?:nature)?|pass|pin)=)[^\s&<>"')\]]+/giu;
// A password in an address may have an "@" too, and maskSecrets stops at the first.
// Not the one of an email further along: "?cc=ana@example.com".
const REST = new RegExp(
  String.raw`(?<head>:\/\/[^\s/:@]{0,64}:${MASK}@)(?:(?:(?!\?[\w.-]{1,64}=)[^\s/@,;]){1,200}@)+`,
  "gu"
);

// The words that a password goes by. maskSecrets masks one word of what follows, and
// knows only the English names.
const ENDS = String.raw`(?:s[iı]?|l[ae]r[iı]?|[mn][iı]z)?\d{0,3}(?![\p{L}\p{N}])`;
// Not "palavras-chave" nor "puntos clave", which open a list of anything.
const LISTS = String.raw`(?:palabra|palavra|punto|ponto|idea|ideia|frase|dato|dado|tema|aspecto|concepto|conceito|elemento|pregunta|pergunta)s?`;
const KEY = String.raw`(?<!\p{L}-|${LISTS} )(?:chave|clave)`;
// In an address, ?token= ends with the address.
const OUTSIDE = String.raw`(?<![?&][\w.-]{0,40})`;
const PLAIN = String.raw`senha|segredo|contrase[ñn]a|ş[iİ]fre|parola|palavra[ -]passe|mots? de passe`;
const ENGLISH = String.raw`${OUTSIDE}\p{L}{0,20}(?:password|passwd|passphrase|passcode|passwort|pwd)`;
const NAME = String.raw`(?<![\p{L}\p{N}])(?:${PLAIN}|${KEY}|${ENGLISH})${ENDS}`;
// These name other things too, as in "token budget".
const TOKEN = String.raw`(?<![\p{L}\p{N}])${OUTSIDE}(?:token|\p{L}{0,20}secret|credential|credencia(?:l|is|les)|authorization(?!_)|api[ _-]?key)${ENDS}`;
// A label with no sign after it, or one that means other things ("pass", "PIN"),
// counts only when what follows looks like a password. "Chave" and "token" head
// lists of anything, so there it has to look like a code.
const SURE = String.raw`(?<![\p{L}\p{N}])(?:(?:${PLAIN}|${ENGLISH})${ENDS}|(?<!\p{L}-)${OUTSIDE}(?:pass|pins?)(?![\p{L}\p{N}_]))`;
const NAMES = String.raw`(?:${SURE}|${KEY}${ENDS}|${TOKEN})`;
// What it opens, which the warning shows: "do banco (loja 2)", "_DO_BANCO". Only
// plain names, since a sentence may say the password before the sign, or before the
// next label.
const VERB = String.raw`(?:é|eh|era|foi|são|está|fica|será|es|son|is|are|was)(?!\p{L})`;
const JOIN = String.raw`(?:e|y|and|ve|com|con|with|no|na|nos|nas|em|en|on|in|at)(?![\p{L}-])`;
// The plain start of a label, which is quick to rule out.
const OTHER = String.raw`(?:senhas?|segredo|contrase|ş[iİ]fre|parola|chave|clave|pass(?:word|wd|phrase|code|wort|e)?(?!\p{L})|mots? de passe|pwd|pin(?!\p{L})|token|secret|creden|authoriz|api[ _-]?key)`;
const WORD = String.raw`(?:(?!${VERB}|${JOIN}|${OTHER})[\p{L}\p{M}'’]{1,20}|\d{1,2}(?![\p{L}\p{N}]))`;
// The next name, or the next part of an address: "app.example.com".
const NEXT = String.raw`(?:[ _/-]{1,3}${WORD}|\.(?:\p{L}{1,20}|\d{1,2})(?![\p{L}\p{N}]))`;
const BRACKETS = String.raw`(?: ?\(${WORD}${NEXT}{0,4}\))?`;
const OPENS = String.raw`(?:(?=_| (?:d[aeo]s?|del|of|for|para|pra) )${NEXT}{1,10}${BRACKETS})?`;
// An address's sign and an hour's say nothing.
const SIGN = String.raw`["'”’*_\x60\]]{0,3}\s*(?:=|:(?!\/\/|(?<=(?<!\p{L})\d:)\d))\s*(?:[*_\x60]{1,3}(?=\s|$)\s*)?`;
// `head` is shown as it is. After `word` there may be anything, the password too
// ("the password is blue, network: shop"), so only the word is shown.
const HEAD = String.raw`(?<head>(?:${NAME}|${TOKEN})${OPENS}(?: ${VERB})?${SIGN})`;
const NEAR = String.raw`(?<near>${NAME}) ?\((?!${JOIN})[^()\n]{1,40}\)${SIGN}`;
const AFAR = String.raw`(?<word>${NAME})(?:[^\n:=.;!?]|\.(?=\S)){1,60}${SIGN}`;
// Up to three signs on their own, as in "Senha: 👉 https://…". Code has the ones
// that aren't here.
const SIGNS = String.raw`(?:[^\s\p{L}\p{N}•"'*_\x60.(){}=;]{1,8}\s{1,3}){0,3}`;
// Neither those nor the end of "**Senha:**" is a password. maskSecrets passes over a
// blank, so each waits as one.
const BLANK = "\u2001";
// Nor is the label after an empty one, as in "Token: | Password: tucano". The sign of
// the empty one waits as something that is no sign.
const NO_SIGN = "\uFFFE";
const START = String.raw`(?![*_\x60]{1,3}\s*$)\S`;
const PASSWORD = new RegExp(`(?:${HEAD}|${AFAR})${START}`, "iu");
// Between quotes, all of it is the password, however many words or sentences.
const QUOTED = String.raw`(?:"(?:[^"\\]|\\.){1,200}"|'[^']{1,200}'|“[^“”]{1,200}”|‘[^‘’]{1,200}’|«[^«»]{1,200}»|\x60{1,3}[^\x60]{1,200}\x60{1,3}|\*{1,3}[^*]{1,200}\*{1,3})(?![\p{L}\p{N}])`;
// Up to where its sentence ends, and its first word: only to look for the rest in
// what comes after.
const SENTENCE = String.raw`(?:${QUOTED}|${START}).*?(?=[.;]\s|$)`;
const PASSWORD_SENTENCE = new RegExp(`(?:${HEAD}|${AFAR})${SENTENCE}`, "giu");
// A line that only announces a password, in a list or a title too: it is on the
// next one that says something.
const ALONE = new RegExp(
  String.raw`^(?<lead>[\s>#*+_\x60\d.)-]{0,12}(?:[\p{L}\p{N}:,]{1,30}[ /_-]{1,3}){0,3})(?:${HEAD}|${NEAR}|${AFAR})$`,
  "iu"
);
const WHOLE_SENTENCE = new RegExp(SENTENCE, "uy");
// What opens a block of YAML at the end of a line: its value is on the lines below.
const BLOCK =
  /^(?<key>[^|:]{1,200}:)\s{1,3}(?:[!&][^\s|>]{1,60}\s{1,3}){0,2}[|>](?:[+-]?\d?|\d[+-])\s*(?:#.*)?$/u;
// The value of what the line above names: "- name: DB_PASS", "value: tucano".
const NAMING =
  /^\s*(?:-\s+)?["']?name["']?\s*:\s*["']?(?<name>[\w.-]{1,60})(?![\w.-])["']?\s*(?:,\s*)?$/iu;
const VALUING = /^(?<start>\s*["']?)value(?=["']?\s*:)/iu;
const KEYED =
  /^[\s>]{0,12}(?:-\s+)?(?<quote>["'])(?<name>[^"']{1,60})\k<quote>\s*:$/u;
// The name of more than one password, with nothing else beside it: each item of the
// list under it holds one.
const SEVERAL =
  /^[\s>#*+_`\d.)-]{0,12}(?:(?:[ao]s|the|las|your|our)\s)?(?:senhas|contrase[ñn]as|palavras[ -]passe|mots de passe|parolalar|ş[iİ]freler|\p{L}{0,20}(?:passwords|passwds|passphrases|passcodes|pwds)|pin[sj])(?![\p{L}\p{N}_-])(?!\s(?:e|y|and|ve|ou|or|o|&)\s)/iu;
// The name of one password, or "Credenciais:": of the list under it, only the items at
// its start that are a value and nothing else are passwords.
const SINGLE = new RegExp(
  String.raw`^[\s>#*+_\x60\d.)-]{0,12}(?:(?:[ao]s?|the|la|las|your|our)\s)?(?:${SURE}|(?:credential|credencia(?:l|is|les))${ENDS})${OPENS}${BRACKETS}${SIGN}$`,
  "iu"
);
const VALUE =
  /^(?!https?:\/\/)(?:\S{2,64}|["'`“‘«][^|]{1,130}["'`”’»]|\+?\(?\d[\d ()./-]{6,24}\d)(?<![:=])$/iu;
// The sign after the name of what each opens: "Wi-Fi: tucano", "Wi-Fi - tucano".
const PARTED = /(?:[:=](?!\/\/)[*_`]{0,3}|\s[\u2013\u2014\u2192|-](?=\s))\s*/gu;
const ADDRESSED = /^https?:\/\//iu;

const LABEL = String.raw`[*_\x60]{0,3}(?<lead>(?:[\p{L}\p{N}-]{1,20}[ _]){0,3})(?:(?<sure>${SURE})|${KEY}${ENDS}|${TOKEN})${OPENS}[*_\x60]{0,3}`;
const DASH = String.raw`[*_\x60]{0,3}\s{1,3}[\u2013\u2014-]\s{1,3}`;
// A link right after the label is the password. After a sentence, or further along
// the line, it is an address like any other. A label with nothing before the next one
// has no word: what follows is the other's.
const FIRST_WORD = String.raw`(?:(?=${SIGNS}[*_\x60]{0,3}(?<!\p{L})${NAMES}${OPENS}${SIGN})|${SIGNS}(?:${QUOTED}|${START}(?:(?<=\[)[^\]\n]{1,80}\]\()?)\S*)`;
const WAITING = new RegExp(
  String.raw`(?<=[:=])[*_\x60]{1,3}(?=\s|$)|(?<=[:=][*_\x60]{0,3}\s{1,3})(?=[^\s\p{L}\p{N}])${SIGNS}(?=\S)|[:=](?=[*_\x60]{0,3}\s{0,3}${SIGNS}[*_\x60]{0,3}(?<!\p{L})${NAMES}${OPENS}${SIGN})|${BLANK}|${NO_SIGN}`,
  "giu"
);
// maskSecrets knows the plain quotes only: between others, each sign that it stops at
// waits as something else, so that it masks all of what they hold.
const STOPS = " ,}]";
const WAITS = "\uFDD0\uFDD1\uFDD2\uFDD3";
const QUOTES = /[`“‘«]/u;
const SPACED =
  /(?<=(?:token|secret|passw(?:or)?d|passphrase|pwd|key|credentials?)[\w.-]{0,24}["']?\s{0,3}[:=]\s{0,3})(?:`[^`]{1,200}`|“[^“”]{1,200}”|‘[^‘’]{1,200}’|«[^«»]{1,200}»)/giu;
const NOT_LINK = String.raw`(?!${SIGNS}https?:\/\/)`;
const PASSWORD_WORD = new RegExp(
  `(?:${HEAD}|${NEAR}|${AFAR}${NOT_LINK})(?<first>${FIRST_WORD})`,
  "giu"
);
const WHOLE_WORD = new RegExp(FIRST_WORD, "iuy");
// Every label of a line, found to be a password's or not, and the sign after it. What
// it opens is shown only when a sign comes right after.
const NAMED = new RegExp(
  String.raw`(?<![\p{L}\p{N}])${NAMES}(?:${OPENS}${BRACKETS}(?: ${VERB})?(?<sign>${SIGN})|(?<says>\s{1,3}${VERB}\s{1,3}|${DASH})|\s{0,3})`,
  "giu"
);
// A code may be a product's or a password: only in a line that holds a password does what
// follows it count.
const CODED = new RegExp(
  String.raw`(?<![\p{L}\p{N}_#$-])${OUTSIDE}(?:c[óo]digo|code)s?${OPENS}${BRACKETS}(?: ${VERB})?${SIGN}`,
  "giu"
);
// Nothing between a label and what is masked already, or the end.
const MASKED = new RegExp(
  String.raw`[\s"'\x60*_|<(]*(?:(?:bearer|basic|token)\s+)?["'\x60*_]{0,3}(?:${MASK}|$)`,
  "iuy"
);
const BESIDE = /^[\s"'`*_|<(]*$/u;
const LOOSE = new RegExp(
  String.raw`(?:(?<sure>${SURE})|${KEY}${ENDS}|${TOKEN})${OPENS}${BRACKETS}(?:(?<verb>\s{1,3}${VERB}\s{1,3})|${DASH}|${SIGN})(?=(?<value>${START}[^,;|(]{0,199}))`,
  "giu"
);
const TITLE = [
  String.raw`\s{0,3}#{1,6}\s{1,3}${LABEL}`,
  String.raw`\s{0,3}(?=[*_]{2})${LABEL}(?<=[*_]{2})`,
  String.raw`[\s>#*+\d.)-]{0,12}${LABEL}${SIGN}`,
].map((title) => new RegExp(String.raw`^${title}\s*$`, "iu"));
// A label alone on its line may be the item of a list: it announces a password only to
// a line that holds one.
const BARE = new RegExp(String.raw`^[\s>#*+\d.)-]{0,12}${LABEL}\s*$`, "iu");
// A line with a label of its own, right at its start, isn't what the one above
// announced.
const OWN = new RegExp(
  String.raw`^\s*(?:(?:[*+>-]|\d{1,3}[.)])\s+)?[*_\x60]{0,3}(?:(?:[ao]s?|the|la|el)\s)?${NAMES}${OPENS}(?:\s${VERB}|${DASH}|${SIGN})`,
  "iu"
);
const TAIL = new RegExp(
  String.raw`(?<![\p{L}\p{N}])${NAMES}${OPENS}(?: ${VERB})?(?: ?\([^()\n]{1,40}\))?(?: ${VERB})?(?:${SIGN}|[*_\x60\s]*)$`,
  "iu"
);
// What a title names along with the password, in the same cell: "Usuário/Senha", "User
// and password".
const JOINED = String.raw`(?<joined>(?:[*_\x60]{0,3}[\p{L}\p{N}-]{1,20}(?:[ _][\p{L}\p{N}-]{1,20}){0,2}(?:\s?[/&+,]\s?|\s(?:e|y|and|ve|ou|or)\s)){1,2})?`;
const CELL = new RegExp(String.raw`^\s*${JOINED}${LABEL}\s*$`, "iu");
const JOINS = /[/&+,]|\s(?:e|y|and|ve|ou|or)\s/giu;
// A cell with the values of all that such a title names: "bia / tucano9".
const BOTH = /\S\s*[/,;:&]\s*\S|\s(?=\S*\d)\S{3}/u;
// An address or a phone and nothing else, under a title that may say whose it is.
const CONTACT =
  /^(?:[^\s@]{1,64}@\S{3,}|https?:\/\/\S+|\+?\(?\d[\d ()./-]{6,24}\d)$/iu;
// The same with more words after it: "Senha Wi-Fi", "Password (current):".
const WIDE = new RegExp(
  String.raw`^\s*${JOINED}${LABEL}(?:[ _/(-]{1,3}[\p{L}\p{M}\p{N}'’]{1,20}\)?){1,6}[*_\x60]{0,3}(?:${SIGN})?\s*$`,
  "iu"
);
// "PIN_atual", "DB_PASS_atual": such a name may also be a rate or a count.
const PART =
  /^\s*[*_`]{0,3}(?:[\p{L}\p{N}]{1,20}_){0,3}(?:pass|pins?)_[\p{L}\p{N}_]{1,40}[*_`]{0,3}\s*[:=]?[*_`]{0,3}\s*$/iu;
const FAR = new RegExp(AFAR, "iu");
const BAR = /(?<!\\)\|/u;
const RULE = /^[\s|:-]+$/u;
const QUOTE = /^[\s>#*_\d.)-]{0,12}/u;
// The signs of a quotation, which are no part of the line.
const CITED = /^\s{0,3}(?:>\s?){1,10}/u;
// A digit, a capital or a sign inside a word, or a word between quotes.
const CODE =
  /^(?!\d{1,2}\s\p{L})(?:["'`“‘«]\S|https?:\/\/|\S{0,99}(?:\d|\p{Ll}\p{Lu}|[@#$%&*+~^!?][\p{L}\p{N}]))/u;
const FEW = /^(?!#{1,6}\s)\S{2,64}(?:\s\S{1,64}){0,3}(?<![.:?])$/u;
// What a password is, and not which.
const SAYS =
  /^(?:a|an|the|your|its|same|see|ask|use|not?|yes|none|null|true|false|string|text|number|boolean|required|optional|hidden|secret|o|os|as|um|uma|seu|sua|mesma?|veja|peça|não|nao|sim|texto|obrigat[óo]ri[ao]|opcional|nenhuma?|el|la|su|una?|misma?|vea|pida|sí|ninguna?|zorunlu|yok|evet|hayır)(?![\p{L}\p{N}])/iu;

const ARTICLE = /^[*_`]{0,3}(?:(?:[ao]s?|the|la|el)(?:\s|$))?/iu;
// What a password has to be, or what kind of thing a token is, "OAuth2 do Google", when
// that is all that the line says.
const KIND =
  /(?:(?:n[oa]\s)?(?:m[íi]nimo|m[áa]ximo|minimum|maximum|at least|at most|pelo menos|al menos|até)\s(?:de\s|of\s)?\d{1,3}\s(?:caracteres|characters|d[íi]gitos|digits|letras|letters)|\d{1,3}\s?%\s(?:ou mais|ou menos|o más|o menos|or more|or less))[.!…]?\s{0,9}$/iuy;
const STANDARD =
  /(?:[Oo][Aa]uth ?\d(?:\.\d)?|JWT|jwt)(?:\s(?:d[aeo]s?|del|of|from|by)\s\p{Lu}[\p{L}\p{N}]{1,20})?[.!…]?\s{0,9}$/uy;
// A line of so many plain words is no password.
const PROSE = /^(?!.{0,400}\d)(?:\S{1,40}\s{1,3}){6}\S/u;
// Unless it may be telling one: "the one we have here is tucano", "… use tucano".
const TELLS = new RegExp(
  String.raw`[=:@#$%&*+~^]|(?<!\p{L})(?:["'\x60“‘«]|us[aeo]|${VERB})|\s[\u2013\u2014-]\s`,
  "iu"
);
const INNER = /\p{Ll}\p{Lu}/u;
const isProse = (text: string): boolean =>
  PROSE.test(text) &&
  !LABELED.test(text) &&
  !TELLS.test(text) &&
  !INNER.test(text);
// What is no name of a column, wherever it is in the cell.
const GIVEN = /@|https?:\/\/|\d(?:[ ()./-]?\d){3}|\p{Ll}\p{Lu}/u;
// The value of a cell further from its label: one word with a digit, a phone, an email.
const VALUED = /^(?=\S+$)\D*\d|@|\d(?:[ ()./-]?\d){3}/u;
// A fence or a rule, of a line without the spaces around it.
const NOTHING = /^(?:[`~]{3,}\s*\w*|[*_=-]+)$/u;
const MARK = /^\s*(?:[*+>-]|\d{1,3}[.)])\s+/u;
// The same as people write it, for the items of a list of passwords: "• Wi-Fi", "a) Wi-Fi".
const ITEM =
  /^(?<indent>\s*)(?<mark>(?:[*+\u2022\u25E6\u25AA\u00B7\u2013\u2014-]|\d{1,3}[.)]|\p{L}\))\s+)?/u;
const LINE = /\r\n?|[\n\u2028\u2029]/u;
// A line with no mark under "Senhas:", "Wi-Fi: tucano", and the names that say that it
// tells how to reach someone.
const ENTRY =
  /^\s*(?<name>[\p{L}\p{N}][^:=|]{0,40}?)(?:\s*[:=]\s*|\s[\u2013\u2014-]\s)(?<value>\S.{1,131})$/u;
const REACHES =
  /(?<!\p{L})(?:conta[ct]|d[úu]vida|duda|suporte|soporte|support|ajuda|ayuda|help|atend|e-?mail|correo|e-?posta|(?:tele)?(?:fone|phone|fon)|tel(?!\p{L})|celular|m[óo]vil|whats|site|link|url|p[áa]gina|endere|login|usu[áa]rio|user|kullan|destek|iletişim|respons|gerente|pix|venda|venta|sales|comercial|financ|recep|central|conosco|secretar)/iu;
// A quote that opens a value and that nobody closes, except in the cell of a table.
const NO_END = String.raw`(?:"[^"”]*|'[^'’]*|\x60[^\x60]*|“[^“”"]*|‘[^‘’']*|«[^«»]*)$`;
const UNCLOSED = new RegExp(
  String.raw`(?<=[:=][^\p{L}\p{N}|"'\x60“‘«]{0,12}|\s(?:${VERB}|[\u2013\u2014-])\s{1,3})${NO_END}`,
  "iu"
);
const UNCLOSED_START = new RegExp(
  String.raw`(?<=^[\s>*+\d.)-]{0,12})${NO_END}`,
  "u"
);
const OPENING = /["'`“‘«]/u;
const CLOSES: Record<string, string> = { "«": "»", "‘": "’", "“": "”" };
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
// Most lines have none of these, and nothing above reads them: a long text of short
// lines would hold the server.
const LABELED =
  /senha|segredo|contrase|ş[iİ]fre|parola|chave|clave|pass|pwd|token|secret|credenc|credent|auth|api[ _-]?key|(?<!\p{L})pins?(?!\p{L})/iu;
const REACHED =
  /hook|office|discord|telegram|googleapis|(?:sig|signature|pass|pin)=|•@/iu;

const clip = (text: string): string =>
  text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;

const matches = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), ([found]) => found.trim());

const shortest = (texts: string[]): string | undefined =>
  texts.toSorted((a, b) => a.length - b.length)[0];

const unmarked = (text: string): string =>
  text.slice(MARK.exec(text)?.[0].length ?? 0).trim();

// A quote with no end holds all that is left of its line. `announced`: the line above
// says that a password comes here.
const closed = (line: string, isAnnounced: boolean): string => {
  // One with a label at its end announces the next.
  if (
    !OPENING.test(line) ||
    line.includes("|") ||
    !(isAnnounced || LABELED.test(line)) ||
    TAIL.test(line)
  ) {
    return line;
  }
  const found =
    UNCLOSED.exec(line) ?? (isAnnounced ? UNCLOSED_START.exec(line) : null);
  const [held = ""] = found ?? [];
  const [sign = ""] = held;
  // Where they are even, this one ends what another opened: "'?token=' + key".
  const isPair = !(sign in CLOSES) && line.split(sign).length % 2 === 1;
  // With nothing after it, there is nothing to hide.
  return isPair || held.length < 2
    ? line
    : line.trimEnd() + (CLOSES[sign] ?? sign);
};

// "value: tucano" as "DB_PASS: tucano", when that is what the line above names it.
const valued = (line: string, above: string): string => {
  const { name = "" } =
    (VALUING.test(line) ? NAMING.exec(above) : null)?.groups ?? {};
  return LABELED.test(name) ? line.replace(VALUING, `$<start>${name}`) : line;
};

// What is shown of the line that announces a password.
const announced = (found: RegExpExecArray): string =>
  found.groups?.head ?? `${found.groups?.word ?? found.groups?.near ?? ""} `;

// As matchAll, which copies the pattern each time: a long text has very many lines.
// No pattern here finds an empty text.
function* foundIn(pattern: RegExp, text: string): Generator<RegExpExecArray> {
  let at = 0;
  for (;;) {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (!found) {
      return;
    }
    at = pattern.lastIndex;
    yield found;
  }
}

const swap = (
  text: string,
  pattern: RegExp,
  by: (found: RegExpExecArray) => string
): string => {
  let at = 0;
  let out = "";
  for (const found of foundIn(pattern, text)) {
    out += `${text.slice(at, found.index)}${by(found)}${MASK}`;
    at = found.index + found[0].length;
  }
  return out + text.slice(at);
};

// Masks what starts at each of `spots`, as far as `pattern` goes.
const cover = (text: string, spots: number[], pattern: RegExp): string => {
  let at = 0;
  let out = "";
  for (const spot of spots) {
    if (spot >= at) {
      pattern.lastIndex = spot;
      const [value = ""] = pattern.exec(text) ?? [];
      out += `${text.slice(at, spot)}${MASK}`;
      at = spot + value.length;
    }
  }
  return out + text.slice(at);
};

// "Pins" are a board's or a package's too: they are codes only where a number as long as
// one comes after. Elsewhere they wait as "pinj", which is a word like any other.
const PINS = /(?<=(?<![\p{L}\p{N}])pin)s(?![\p{L}\p{N}])/giu;
const WORDS = /(?<=(?<![\p{L}\p{N}])pin)j(?![\p{L}\p{N}])/giu;

const asWord = (end: string): string => (end === "S" ? "J" : "j");

const pinsOf = (shown: string): string =>
  shown.replaceAll(WORDS, (end) => (end === "J" ? "S" : "s"));

// Beside a label, "PINs" with no sign may be part of what it says.
const isLabeled = (text: string): boolean =>
  LABELED.test(text.replaceAll(PINS, asWord));

// A few words more than FEW, which only a column of nothing but passwords has.
const PHRASE = /^\S{2,64}(?:\s\S{1,64}){4,5}(?<![.:?])$/u;

const isPhrase = (text: string): boolean =>
  PHRASE.test(text) && !SAYS.test(text) && !isLabeled(text);

const looksGiven = (text: string, sure: boolean): boolean =>
  CODE.test(text) ||
  (sure && FEW.test(text) && !SAYS.test(text) && !isLabeled(text));

// Whether a label names a password and nothing else, with no word before it.
const isSure = ({ groups }: RegExpExecArray): boolean =>
  groups?.sure !== undefined && (groups.lead ?? "") === "";

const hidden = (line: string): string => {
  const signs: string[] = [];
  const whole = QUOTES.test(line)
    ? line.replaceAll(SPACED, (found) =>
        found.replaceAll(/[ ,}\]]/gu, (sign) =>
          WAITS.charAt(STOPS.indexOf(sign))
        )
      )
    : line;
  const waiting = whole.replaceAll(WAITING, (found) => {
    const as = /^[:=\uFFFE]$/u.test(found) ? NO_SIGN : BLANK;
    return found.replaceAll(/[\S\u2001]/gu, (sign) => {
      signs.push(sign);
      return as;
    });
  });
  const back = signs.values();
  const safe = maskSecrets(waiting)
    .replaceAll(/[\u2001\uFFFE]/gu, () => back.next().value ?? "")
    .replaceAll(/[\uFDD0-\uFDD3]/gu, (sign) =>
      STOPS.charAt(WAITS.indexOf(sign))
    );
  return REACHED.test(safe)
    ? safe
        .replaceAll(HOOK, `$<head>${MASK}`)
        .replaceAll(SIGNED, `$<head>${MASK}`)
        .replaceAll(REST, "$<head>")
    : safe;
};

const HELD = new RegExp(
  String.raw`(?<sign>[:=][*_\x60]{0,3}\s*)(?<signs>${SIGNS})(?:(?:bearer|basic|token)\s+)?["'\x60*_]{0,3}$`,
  "iu"
);

// Where maskSecrets hid a value after ":" or "=": it hides one word, and the value
// may go on. In an address, the value ends with the address.
const heldIn = (text: string): number[] => {
  const spots: number[] = [];
  let from = 0;
  let inside = false;
  for (
    let at = text.indexOf(MASK);
    at !== -1;
    at = text.indexOf(MASK, at + MASK.length)
  ) {
    const before = text.slice(from, at);
    const run = before.split(/[\s"'<>;]/u);
    inside =
      (inside && run.length === 1) || /:\/\/|\?[\w.-]/u.test(run.at(-1) ?? "");
    const held = inside ? null : HELD.exec(before);
    if (held) {
      const { sign = "", signs = "" } = held.groups ?? {};
      // The signs may be the password.
      spots.push(signs === "" ? at : from + held.index + sign.length);
    }
    from = at + MASK.length;
  }
  return spots;
};

// Where it starts, where its label does, and whether that label is sure.
interface Loose {
  from: number;
  spot: number;
  sure: boolean;
}

// Whether that is all the line says after a label, and the line `below`, the next one
// that says something, is no password either.
const isKind = (text: string, kind: RegExp, below: () => string): boolean => {
  if (!kind.test(text)) {
    return false;
  }
  const said = unmarked(below().slice(0, 500));
  return said === "" || isProse(said);
};

const looseIn = (text: string, below: () => string): Loose[] => {
  const spots: Loose[] = [];
  for (const found of foundIn(LOOSE, text)) {
    const { sure, value = "", verb } = found.groups ?? {};
    const start = QUOTE.exec(text)?.[0].length ?? 0;
    const first = start === found.index;
    const before = text.slice(start, Math.min(found.index, start + 9));
    const starts = before.replace(ARTICLE, "") === "";
    const signed = /[:=]/u.test(found[0]);
    const known = sure !== undefined && verb === undefined && (first || signed);
    const spot = found.index + found[0].length;
    const kind = sure === undefined ? STANDARD : KIND;
    kind.lastIndex = spot;
    if (
      (known || !signed) &&
      looksGiven(value.trim(), known) &&
      !(starts && isKind(text, kind, below))
    ) {
      spots.push({
        from: found.index,
        spot,
        sure: sure !== undefined,
      });
    }
  }
  return spots;
};

// Where the cells that hold passwords are in a row, and whether the label of each is
// sure. Null: it may name something else, "Chave primária", so its cells are only
// hidden in a row that holds a password anyway.
type Labels = ReadonlyMap<number, boolean | null>;

interface Named {
  labels: Labels;
  // How many other things a label names, "Usuário/Senha": each may have a cell of its own.
  more: ReadonlyMap<number, number>;
}

interface Columns extends Named {
  // The titles that end with a sign. In a row with more cells than the title, the one
  // before still counts.
  signed: ReadonlySet<number>;
  // The ones with a title that says something.
  titled: ReadonlySet<number>;
  // How many cells a row has.
  width: number;
}

interface Table {
  // The row with every cell of a password hidden, even one that doesn't look like it.
  all: string;
  columns: Columns;
  row: string;
  sure: boolean;
}

const NO_COLUMNS: Columns = {
  labels: new Map(),
  more: new Map(),
  signed: new Set(),
  titled: new Set(),
  width: 0,
};

// Under the title of a password a cell may still be a label, "Senha:", and the next
// one what it says: only what comes before that label is hidden here.
const hiddenCell = (cell: string): string => {
  const label = LABELED.test(cell)
    ? ([...foundIn(NAMED, cell)].find(
        ({ groups }) => groups?.sign !== undefined
      ) ?? FAR.exec(cell))
    : undefined;
  if (!label) {
    return ` ${MASK} `;
  }
  const before = cell.slice(0, label.index);
  return /[\p{L}\p{N}•]/u.test(unmarked(before).replace(ARTICLE, ""))
    ? ` ${MASK} ${cell.slice(label.index)}`
    : cell;
};

interface CellLabel {
  more: number;
  // The cell says nothing else.
  plain: boolean;
  sure: boolean | null;
}

const labelOf = (cell: string): CellLabel | undefined => {
  if (!LABELED.test(cell)) {
    return undefined;
  }
  const signed = CELL.exec(unsigned(cell));
  const label =
    CELL.exec(cell) ?? (signed?.groups?.joined === undefined ? null : signed);
  const wide = label ? null : WIDE.exec(cell);
  const more = (label ?? wide)?.groups?.joined?.match(JOINS)?.length ?? 0;
  if (label) {
    return { more, plain: more === 0, sure: isSure(label) };
  }
  if (wide?.groups?.sure !== undefined) {
    // With more words after it, only what looks like a code counts.
    return { more, plain: false, sure: more > 0 };
  }
  return wide || PART.test(cell)
    ? { more, plain: false, sure: null }
    : undefined;
};

const isRule = (row: string): boolean =>
  row.includes("|") && row.includes("-") && RULE.test(row);

const uncited = (line: string): string =>
  line.slice(CITED.exec(line)?.[0].length ?? 0);

interface Said {
  labels: (boolean | null)[];
  // It is the rest of the cell before.
  rest: boolean;
}

const hasLabel = (text: string): boolean =>
  LABELED.test(text) && foundIn(NAMED, text).next().done !== true;

// The cells that go with the one before: "Usuário/Senha" names two, "| bia | tucano9 |".
// Under a title of its own a phone or an address is what that title says, and other plain
// words are only hidden in a row that holds a password anyway.
const pairedIn = (cells: string[], over: Columns, row: Named): Labels => {
  const paired = new Map<number, boolean | null>();
  let left = 0;
  let sure: boolean | null = null;
  for (const [at, cell] of cells.entries()) {
    const text = cell.trim();
    const own = row.labels.get(at - 1) ?? over.labels.get(at);
    if (own !== undefined) {
      left = row.more.get(at - 1) ?? over.more.get(at) ?? 0;
      sure = own;
    } else if (
      row.labels.has(at) ||
      hasLabel(text) ||
      cells[at - 1]?.trim() === "" ||
      /[:=](?!\/\/)/u.test(text) ||
      BOTH.test((cells[at - 1] ?? "").trim()) ||
      (over.titled.has(at) && CONTACT.test(text))
    ) {
      left = 0;
    } else if (left > 0) {
      left -= 1;
      paired.set(at, over.titled.has(at) && !CODE.test(text) ? null : sure);
    }
  }
  return paired;
};

const isGlued = (cells: string[], at: number): boolean =>
  /\S$/u.test(cells[at - 1] ?? "") && /^\S/u.test(cells[at] ?? "");

// What the labels say of each cell of a row, by its place: the title over it and the
// label before it. A "|" inside a password, with no space around it or in a row with
// more cells than the title, ends no cell: what follows is still the same.
const saysOf = (cells: string[], over: Columns, row: Named): Said[] => {
  const paired = pairedIn(cells, over, row);
  const spaced = cells.some((cell) => /^\s+\S|\S\s+$/u.test(cell));
  const extra = over.width > 0 ? cells.length - over.width : 0;
  const says: Said[] = [];
  let last = -Infinity;
  let before = -Infinity;
  for (const [at, cell] of cells.entries()) {
    if (over.labels.has(at)) {
      last = at;
      before = over.signed.has(at) ? before : at;
    }
    const goes = at - last <= extra && !LABELED.test(cell);
    const column = goes ? last : at;
    const title = over.labels.get(column);
    const others = [
      goes && before !== last && at - before <= extra
        ? over.labels.get(before)
        : undefined,
      row.labels.get(at - 1),
    ].filter((label) => label !== undefined);
    const tight = spaced && isGlued(cells, at);
    const isTitled = title !== undefined && !over.signed.has(column);
    const rest = others.length === 0 && !isTitled && tight;
    const own = title === undefined ? others : [title, ...others];
    const pair = paired.get(at);
    const pairs = own.length === 0 && pair !== undefined ? [pair] : own;
    // Each kind once: a row of glued cells would hold all the ones before.
    const glued = new Set([...(says[at - 1]?.labels ?? []), ...own]);
    const labels = rest ? [...glued] : pairs;
    says.push({ labels, rest });
  }
  return says;
};

// The cells of a row, some of them hidden. `rest`: with the one before, which is hidden
// too, it makes one.
const hiddenIn = (cells: string[]) => {
  const out: (string | null)[] = [...cells];
  let last = -Infinity;
  return {
    hide: (at: number, rest: boolean): void => {
      out[at] = rest && last === at - 1 ? null : hiddenCell(cells[at] ?? "");
      last = at;
    },
    text: (): string => out.filter((cell) => cell !== null).join("|"),
  };
};

const cited = (written: string, row: string): string =>
  written.slice(0, written.length - row.length);

// The labels in the cells of a row, and which of those cells say nothing else.
const labelsIn = (cells: string[]): Named & { alone: ReadonlySet<number> } => {
  const labels = new Map<number, boolean | null>();
  const more = new Map<number, number>();
  const alone = new Set<number>();
  for (const [at, cell] of cells.entries()) {
    const label = labelOf(cell);
    if (label) {
      labels.set(at, label.sure);
      if (label.more > 0) {
        more.set(at, label.more);
      }
      if (label.plain) {
        alone.add(at);
      }
    }
  }
  return { alone, labels, more };
};

const TITLE_SIGN = /\s{0,3}[:=]{1,3}\s{0,3}(?<marks>[*_`]{0,3})$/u;

const unsigned = (cell: string): string =>
  cell.trim().replace(TITLE_SIGN, "$<marks>");

const isGivenIn = (cell: string): boolean =>
  CODE.test(cell.trim()) || GIVEN.test(cell);

const unstressed = (cell = ""): string => cell.replaceAll(/[*_`]/gu, "");

// "Senha:" is a title too, unless what is beside it is the password. One that names a
// password in other words is only for the rows that hold one anyway.
const titlesIn = (cells: string[]): Columns => {
  const signed = new Set<number>();
  const plain = cells.map((cell, at) => {
    if (!LABELED.test(cell) || isGivenIn(unstressed(cells[at + 1]))) {
      return cell;
    }
    const title = unsigned(cell);
    if (title !== cell.trim()) {
      signed.add(at);
    }
    return title;
  });
  const { labels, more } = labelsIn(plain);
  return {
    labels: new Map([
      ...[...signed].map((at) => [at, null] as const),
      ...labels,
    ]),
    more,
    signed,
    titled: new Set(cells.flatMap((cell, at) => (cell.trim() ? [at] : []))),
    width: cells.length,
  };
};

// The row that names the columns. What looks like a code, or has one in it, beside a
// label is no name, nor is the rest of it, in a row with more cells than the rule under
// it. With one there, the row may hold more. In a quotation, any few words
// count, for a warning too many is better than a password that nobody sees.
// `own`: the row as it was written, for "password: |" has its "|" masked.
const titleRow = (
  written: string,
  row: string,
  rule: string,
  own: string
): Table => {
  const cells = row.split(BAR);
  const { labels, more } = labelsIn(cells);
  const beside = new Map(
    [...pairedIn(cells, NO_COLUMNS, { labels, more })].filter(([at]) =>
      VALUED.test((cells[at] ?? "").trim())
    )
  );
  for (const [at, sure] of labels) {
    if (!labels.has(at + 1)) {
      beside.set(at + 1, sure);
    }
  }
  const all = hiddenIn(cells);
  const hiding = hiddenIn(cells);
  const over = {
    ...NO_COLUMNS,
    labels: beside,
    width: rule.split(BAR).length,
  };
  let known = false;
  for (const [at, says] of saysOf(cells, over, NO_COLUMNS).entries()) {
    const [sure] = says.labels;
    const cell = (cells[at] ?? "").trim();
    if (sure === undefined || labels.has(at) || cell === "") {
      continue;
    }
    all.hide(at, says.rest);
    const given = row !== written || isGivenIn(cell);
    if (sure !== null && looksGiven(cell, sure) && given) {
      hiding.hide(at, says.rest);
      known ||= sure;
    }
  }
  return {
    all: cited(written, row) + all.text(),
    columns: titlesIn(own.split(BAR)),
    row: cited(written, row) + hiding.text(),
    sure: known,
  };
};

const bodyRow = (written: string, row: string, over: Columns): Table => {
  const cells = row.split(BAR);
  const { alone, ...named } = labelsIn(cells);
  // By cell: a row may have few, under a title with a great many.
  const all = hiddenIn(cells);
  const hiding = hiddenIn(cells);
  let known = false;
  for (const [at, says] of saysOf(cells, over, named).entries()) {
    const { labels: sure, rest } = says;
    const cell = (cells[at] ?? "").trim();
    if (sure.length > 0 && cell !== "") {
      const hide =
        (sure.some((label) => label !== null) &&
          looksGiven(cell, sure.includes(true))) ||
        (over.labels.get(at) === true && isPhrase(cell));
      if (hide) {
        hiding.hide(at, rest);
        known ||= sure.includes(true);
      }
      if (hide || over.labels.has(at) || !alone.has(at)) {
        all.hide(at, rest);
      }
    }
  }
  return {
    all: cited(written, row) + all.text(),
    columns: over,
    row: cited(written, row) + hiding.text(),
    sure: known,
  };
};

// In a table, a password is beside its label, or in the column under it.
const tableRow = (
  written: string,
  next: string,
  over: Columns,
  own: string
): Table => {
  const plain = { all: written, columns: over, row: written, sure: false };
  if (!written.includes("|")) {
    return { ...plain, columns: NO_COLUMNS };
  }
  const row = uncited(written);
  if (RULE.test(row)) {
    return plain;
  }
  // A line out of the quotation isn't the title of the table in it.
  const below = row === written ? next : uncited(next);
  if (isRule(below)) {
    return titleRow(written, row, below, uncited(own));
  }
  // Out of a table, a line in a quotation may just have the sign.
  return bodyRow(written, over.labels.size > 0 ? row : written, over);
};

// Whether a line says what a password is in so many words, with a sign or by the shape
// of a key; whether its label is a password's alone, as in a column or a sentence; or
// neither, since a "token" may be anything.
type Rank = 0 | 1 | 2;

const rankOf = (named: boolean, sure: boolean): Rank => {
  if (named) {
    return 0;
  }
  return sure ? 1 : 2;
};

// The line that announced a password and ended there: what follows it is one if it
// `looks` like one, where the label alone doesn't say so.
interface Announced {
  // What comes before its label, which may be the password of the line above, and all
  // from there on.
  after: string;
  before: string;
  // No sign after the label: the line may be the password itself, as in "senha123".
  bare: boolean;
  linked: boolean;
  looks: ((text: string, given: boolean) => boolean) | null;
  // What it announces is all of the line, whatever that says.
  whole: boolean;
  rank: Rank;
  text: string;
}

const titleOf = (line: string): RegExpExecArray | null => {
  for (const pattern of TITLE) {
    const title = pattern.exec(line);
    if (title) {
      return title;
    }
  }
  return null;
};

const SIGNED_END = /[:=]["'”’*_`\]\s]*$/u;

const announcedBy = (line: string): Announced | null => {
  const alone = ALONE.exec(line);
  const title = alone ? null : titleOf(line);
  const bare = (alone ?? title) ? null : BARE.exec(line);
  const label = alone ?? title ?? bare;
  if (!label) {
    return null;
  }
  const whole = alone ? `${alone.groups?.lead ?? ""}${announced(alone)}` : line;
  // Another label may come first: "senha tucano, PIN:".
  const named = [...foundIn(NAMED, line)];
  const [first] = named;
  const start = named.at(-1)?.index ?? 0;
  const upTo =
    first && (named.length > 1 || bare)
      ? line.slice(0, first.index + first[0].length)
      : whole;
  const sure = isSure(label);
  return {
    after: line.slice(start),
    before: unmarked(line.slice(0, start)).replace(ARTICLE, ""),
    bare: !SIGNED_END.test(line),
    linked: alone?.groups?.word === undefined,
    looks: alone
      ? null
      : (below, given) => given || (bare === null && looksGiven(below, sure)),
    rank: rankOf(alone !== null, sure),
    text: (shortest([whole, upTo]) ?? whole).trim(),
    whole: false,
  };
};

// The label at the end of a longer line, which may hold a password before it.
const endOf = (line: string): Announced | null => {
  const last = SIGNED_END.test(line)
    ? [...foundIn(NAMED, line)].at(-1)
    : undefined;
  const ends =
    last?.groups?.sign !== undefined &&
    last.index + last[0].length === line.length;
  return ends ? announcedBy(line.slice(last.index)) : null;
};

// A line with its keys masked, and where in it a password starts: in `spots`, or
// after the sign of `label`. `open`: where what follows another label starts, before
// all of those.
interface Line {
  columns: Columns;
  label: RegExpExecArray | null;
  labeled: boolean;
  open: { at: number; signed: boolean } | null;
  rank: Rank;
  safe: string;
  spots: number[];
}

interface Spots {
  // Where the first label that was found to be a password's starts.
  from: number;
  label: RegExpExecArray | null;
  spots: number[];
  sure: boolean;
}

const spotsIn = (
  safe: string,
  labeled: boolean,
  below: () => string
): Spots => {
  const held = safe.includes(MASK) ? heldIn(safe) : [];
  const loose = labeled ? looseIn(safe, below) : [];
  const label = labeled ? PASSWORD.exec(safe) : null;
  return {
    from: Math.min(label?.index ?? Infinity, loose[0]?.from ?? Infinity),
    label,
    spots: [...held, ...loose.map(({ spot }) => spot)].toSorted(
      (a, b) => a - b
    ),
    sure: loose.some(({ sure }) => sure),
  };
};

// In a line that holds a password, what follows any other label may be one too, even
// if it doesn't look like it.
const openIn = (
  safe: string,
  { from, spots: [spot = Infinity] }: Spots
): Line["open"] => {
  const first = Math.min(from, spot);
  CODED.lastIndex = 0;
  const code = CODED.exec(safe);
  const coded = code && CODED.lastIndex < first ? CODED.lastIndex : Infinity;
  const named = namedIn(safe, from, spot);
  return coded < (named?.at ?? Infinity) ? { at: coded, signed: true } : named;
};

const namedIn = (safe: string, from: number, spot: number): Line["open"] => {
  for (const found of foundIn(NAMED, safe)) {
    const at = found.index + found[0].length;
    if (found.index >= from || at >= spot) {
      return null;
    }
    MASKED.lastIndex = at;
    if (!MASKED.test(safe)) {
      const { says, sign } = found.groups ?? {};
      return BESIDE.test(safe.slice(at, spot))
        ? null
        : { at, signed: (sign ?? says) !== undefined };
    }
  }
  return null;
};

// The next line that says something.
const saidAfter = (lines: string[], at: number): string => {
  let next = at + 1;
  while (lines[next]?.trim() === "") {
    next += 1;
  }
  return lines[next]?.trim() ?? "";
};

const readLine = (lines: string[], at: number, over: Columns): Line => {
  const written = lines[at] ?? "";
  const next = lines[at + 1] ?? "";
  const below = (): string => saidAfter(lines, at);
  const labeled = LABELED.test(written);
  const kept = hidden(written);
  const { all, columns, row, sure } =
    labeled || over.labels.size > 0
      ? tableRow(kept, next, over, written)
      : { all: kept, columns: over, row: kept, sure: false };
  const found = spotsIn(row, labeled, below);
  const named = kept !== written || found.label !== null;
  const holds = named || row !== kept || found.spots.length > 0;
  const safe = holds ? all : row;
  const there = safe === row ? found : spotsIn(safe, labeled, below);
  return {
    columns,
    label: there.label,
    labeled,
    open: holds && labeled ? openIn(safe, there) : null,
    rank: rankOf(named, sure || found.sure),
    safe,
    spots: there.spots,
  };
};

// Up to where the first password starts, whichever way it was found.
const foundAt = ({ label, safe, spots: [spot] }: Line): string | undefined =>
  shortest([
    ...(spot === undefined ? [] : [safe.slice(0, spot)]),
    ...(label ? [`${safe.slice(0, label.index)}${announced(label)}`] : []),
  ]);

const shownOf = (line: Line): string => {
  const { open, safe } = line;
  if (open) {
    const shown = safe.slice(0, open.at);
    return `${open.signed ? shown : `${shown.trimEnd()} `}${MASK}`;
  }
  const shown = foundAt(line);
  return shown === undefined ? safe : `${shown}${MASK}`;
};

// Where to hide words that nobody else should read. After a label with no sign there
// may be just a sentence.
const hiddenAt = ({ open, spots }: Line): number[] =>
  open?.signed === true ? [open.at, ...spots] : spots;

const saidOf = (line: Line): string => {
  const { label, safe } = line;
  const rest = cover(safe, hiddenAt(line), WHOLE_WORD);
  return label
    ? swap(rest, PASSWORD_WORD, ({ 0: all, groups }) =>
        all.slice(0, all.length - (groups?.first?.length ?? 0))
      )
    : rest;
};

const sureOf = (line: Line): string => {
  const { label, safe } = line;
  const rest = cover(safe, hiddenAt(line), WHOLE_SENTENCE);
  return label ? swap(rest, PASSWORD_SENTENCE, announced) : rest;
};

// Whether the line under the one that announced it is a password. One with another
// further along may start with it.
const isBelow = (line: Line, head: Announced, given: boolean): boolean => {
  const [own = ""] = (given ? OWN.exec(line.safe) : null) ?? [];
  const itsOwn = given && (foundAt(line) ?? line.safe).length <= own.length;
  return (
    !itsOwn && (head.looks === null || head.looks(unmarked(line.safe), given))
  );
};

// The same of what comes before the label of a line that announces another, or of all
// of it when its label has no sign.
const isBefore = (next: Announced, { looks }: Announced): boolean => {
  const said = next.bare ? next.before + next.after.trim() : next.before;
  return /[\p{L}\p{N}]/u.test(said) && (looks === null || looks(said, false));
};

// The same line without the words before its label, which the one above may have
// announced.
const without = (next: Announced): Announced =>
  next.before === ""
    ? next
    : (announcedBy(next.after) ?? { ...next, text: next.after.trim() });

// A label at the end of a longer line, or one with something between brackets. What
// comes under it is a password only if that line holds one: the steps to change it
// come there too.
const farOf = (line: string): Announced | null => {
  const last = TAIL.exec(line);
  if (!last) {
    return null;
  }
  const after = line.slice(last.index);
  const near = announcedBy(after);
  return {
    after,
    bare: true,
    linked: true,
    rank: 2,
    text: after.trim(),
    whole: false,
    ...near,
    before: unmarked(line.slice(0, last.index)),
    looks: (_, held) => held,
  };
};

const isGiven = ({ label, spots }: Line): boolean =>
  label !== null || spots.length > 0;

const nextOf = (line: string, given: boolean): Announced | null =>
  given ? endOf(line) : (announcedBy(line) ?? farOf(line));

// The lines that a label goes on announcing: those of a block of YAML, or the items of
// a list of passwords.
interface Under {
  block: boolean;
  // What the line under the label is announced by, and what the others are.
  first: Announced;
  head: Announced;
  indent: number;
  mark: string;
  // What it is in, which goes on when it ends.
  outer: Under | null;
  // It may go on with no marks, up to an empty line.
  loose: boolean;
  // Each item has to be a value and nothing else.
  single: boolean;
}

const placeOf = (line: string): { indent: number; mark: string } => {
  const { indent = "", mark = "" } = ITEM.exec(uncited(line))?.groups ?? {};
  // Every number is the same mark, and every letter.
  return {
    indent: indent.length,
    mark: mark.trim().replace(/^[\p{L}\d]+/u, "1"),
  };
};

// An item is a password unless it is a sentence that names nothing. Under a title, which
// may head advice too, it has to look like a code.
const isItem = (item: string, signed: boolean): boolean => {
  const text = item.replace(/^\[[ x]\]\s+/iu, "");
  const last = [...foundIn(PARTED, text)].at(-1);
  const value = last ? text.slice(last.index + last[0].length) : text;
  return (
    CODE.test(value) ||
    (signed &&
      (last !== undefined ||
        (FEW.test(text) && !SAYS.test(text)) ||
        /\d/u.test(text)))
  );
};

const blockOf = (line: string): Under | null => {
  const { key = "" } = BLOCK.exec(line)?.groups ?? {};
  const plain = key.replace(KEYED, "$<name>:");
  const head = announcedBy(plain);
  if (!head) {
    return null;
  }
  const { indent, mark } = placeOf(line);
  const all = {
    ...head,
    looks: null,
    text: plain === key ? head.text : key.trim(),
    whole: true,
  };
  return {
    block: true,
    first: all,
    head: all,
    // The key of "- senha: |" is where its item starts.
    indent: indent + (mark === "" ? 0 : mark.length + 1),
    loose: false,
    mark,
    outer: null,
    single: false,
  };
};

const listOf = (line: string, head: Announced): Under | null => {
  if (!SEVERAL.test(line)) {
    return SINGLE.test(line)
      ? {
          block: false,
          first: head,
          head: { ...head, looks: null, whole: true },
          loose: false,
          outer: null,
          single: true,
          ...placeOf(line),
        }
      : null;
  }
  const signed = !head.bare;
  return {
    block: false,
    first: signed
      ? head
      : {
          ...head,
          looks: (text, given) =>
            head.looks?.(text, given) === true || isItem(text, false),
        },
    head: {
      ...head,
      looks: (text, given) => given || isItem(text, signed),
      whole: true,
    },
    loose: signed,
    outer: null,
    single: false,
    ...placeOf(line),
  };
};

const underOf = (line: string, head: Announced | null): Under | null =>
  blockOf(line) ?? (head ? listOf(line, head) : null);

const goesOn = (under: Under, line: string): boolean => {
  const { indent, mark } = placeOf(line);
  return (
    indent > under.indent ||
    (!under.block &&
      indent === under.indent &&
      mark !== "" &&
      mark !== under.mark)
  );
};

interface Masked {
  // There may be more than what is here.
  more: boolean;
  secrets: Map<string, Rank>;
  said: string;
  sure: string;
}

// Whether an item is a value and nothing else. Only the first may look like any word.
const isValue = (line: string, first: boolean): boolean => {
  const { mark = "" } = ITEM.exec(uncited(line))?.groups ?? {};
  const item = uncited(line).trim().slice(mark.length);
  return (
    mark !== "" &&
    VALUE.test(item) &&
    (first ? !SAYS.test(item) : CODE.test(item))
  );
};

const isEntry = (line: string): boolean => {
  const { name = "", value = "" } = ENTRY.exec(uncited(line))?.groups ?? {};
  const isPlain = FEW.test(value) && !SAYS.test(value) && !GIVEN.test(value);
  return (VALUE.test(value) || isPlain) && !REACHES.test(name);
};

const holds = (under: Under, line: string, first: boolean): boolean =>
  goesOn(under, line)
    ? !under.single || isValue(line, first)
    : under.loose && isEntry(line);

const stillUnder = (
  under: Under | null,
  line: string,
  first: boolean
): Under | null => {
  let on = under;
  while (on && !holds(on, line, first && on === under)) {
    on = on.outer;
  }
  return on?.loose === true && goesOn(on, line) ? { ...on, loose: false } : on;
};

// What announces a line: the one above it, or what the list or the block is under.
const aboveOf = (
  head: Announced | null,
  under: Under | null
): Announced | null => head ?? under?.head ?? null;

// The lines with no mark end at an empty one, unless it comes before the first.
const afterEmpty = (under: Under | null, first: boolean): Under | null =>
  under?.loose === true && !first ? null : under;

const LONG = /^.*(?<![\p{L}\p{N}])\d{4}/u;
const UNSAID = /^[^:=|]{0,60}(?:[:=][*_`]{0,3}\s*)?(?:\||$)/u;

// Whether the line, or the cell, says nothing of them yet: what they are is below. In
// "Senha dos PINs", and not in "Senhas e PINs", it is what the name before says.
const isUnsaid = (line: string, at: number): boolean => {
  const before = line.slice(Math.max(0, at - 80), at - "pin".length);
  return (
    UNSAID.test(line.slice(at + 1, at + 80)) &&
    !hasLabel(before.split("|").at(-1)?.split(JOINS).at(-1) ?? "")
  );
};

// The lines with the "pins" that are no codes as words, read from the last one up.
const withoutPins = (lines: string[]): string[] => {
  let below = false;
  let ended = false;
  return lines
    .toReversed()
    .map((line) => {
      if (line.trim() === "") {
        ended = true;
        return line;
      }
      const upTo = LONG.exec(line)?.[0].length ?? 0;
      const read = line.replaceAll(PINS, (found, at: number) =>
        at < upTo || (below && isUnsaid(line, at)) ? found : asWord(found)
      );
      below = upTo > 0 || (below && !ended);
      ended = false;
      return read;
    })
    .toReversed();
};

// What a line gives: how it is listed, if it holds a password, and what is left of it
// to look for other things in.
interface Told {
  rank: Rank;
  said: string;
  shown: string | null;
  sure: string;
}

const toldBy = (line: Line, written: string): Told => {
  const shown = shownOf(line);
  return {
    rank: line.rank,
    said: saidOf(line),
    shown: shown === written ? null : shown.trim(),
    sure: sureOf(line),
  };
};

// Whether a line holds the password that was announced `above`. `next`: what it
// announces itself.
const isTold = (
  line: Line,
  above: Announced,
  next: Announced | null,
  given: boolean
): boolean =>
  next && !given ? isBefore(next, above) : isBelow(line, above, given);

// What such a line gives.
const toldBelow = (line: Line, above: Announced, under: Under | null): Told => {
  const told = {
    rank: above.rank < line.rank ? above.rank : line.rank,
    shown: `${above.text} ${MASK}`,
  };
  const whole =
    above.whole ||
    (above === under?.first &&
      under.head.looks?.(unmarked(line.safe), false) === true);
  if (whole) {
    return { ...told, said: "", sure: "" };
  }
  const rest = unmarked(saidOf(line));
  return {
    ...told,
    said:
      above.linked || !ADDRESSED.test(rest)
        ? cover(rest, [0], WHOLE_WORD)
        : rest,
    sure: cover(unmarked(sureOf(line)), [0], WHOLE_SENTENCE),
  };
};

// `secrets`: the lines that hold a password or a key, all of it masked. In a
// sentence, what follows "password:" may be anything, so the rest is looked for in
// two texts: an address where only its first word is masked (`said`), and a number
// or a name, which a password may look like, where all of it is (`sure`).
const masked = (text: string): Masked => {
  const secrets = new Map<string, Rank>();
  const count: Record<Rank, number> = { 0: 0, 1: 0, 2: 0 };
  const said: string[] = [];
  const sure: string[] = [];
  const plain = text.split(LINE);
  const waits = /pins/iu.test(text) && !/pinj/iu.test(text);
  const lines = waits ? withoutPins(plain) : plain;
  const asWritten = (read: string): string => (waits ? pinsOf(read) : read);
  let more = false;
  let head: Announced | null = null;
  let under: Under | null = null;
  let columns = NO_COLUMNS;
  const keep = (shown: string, rank: Rank): void => {
    const was = secrets.get(shown);
    if (was !== undefined && was <= rank) {
      return;
    }
    if (count[rank] === MOST) {
      more = true;
      return;
    }
    secrets.set(shown, rank);
    count[rank] += 1;
  };
  for (const [at, raw] of lines.entries()) {
    const own = valued(raw, lines[at - 1] ?? "");
    if (own.trim() === "") {
      columns = NO_COLUMNS;
      under = afterEmpty(under, head !== null);
      continue;
    }
    // The list holds no more, and these come first.
    if (count[0] === MOST) {
      more = true;
      break;
    }
    under = stillUnder(under, own, head !== null);
    const above = aboveOf(own === raw ? head : null, under);
    const written = closed(own, above !== null);
    lines[at] = written;
    const line = readLine(lines, at, columns);
    ({ columns } = line);
    const { safe } = line;
    const given = isGiven(line);
    const next = line.labeled ? nextOf(safe, given) : null;
    if (above !== null && NOTHING.test(safe.trim())) {
      said.push(safe);
      sure.push(safe);
      continue;
    }
    const told =
      above !== null && isTold(line, above, next, given)
        ? toldBelow(line, above, under)
        : toldBy(line, written);
    if (told.shown !== null) {
      keep(clip(asWritten(told.shown)), told.rank);
    }
    said.push(told.said);
    sure.push(told.sure);
    head = next && above ? without(next) : next;
    const opened: Under | null = line.labeled ? underOf(written, head) : null;
    if (opened) {
      under = { ...opened, outer: under && { ...under, loose: false } };
      head = opened.first;
    }
  }
  return {
    more,
    said: asWritten(said.join("\n")),
    secrets,
    sure: asWritten(sure.join("\n")),
  };
};

const numbers = (text: string): string[] =>
  matches(text, NUMBER).filter(
    (found) =>
      found.replaceAll(/\D/gu, "").length >= DIGITS && !ADDRESS.test(found)
  );

const escaped = (text: string): string =>
  text.replaceAll(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`);

const either = (names: string[], flags: string): RegExp[] =>
  names.length === 0
    ? []
    : [
        new RegExp(
          String.raw`(?<![\p{L}\p{N}])(?:${names.map(escaped).join("|")})(?![\p{L}\p{N}])`,
          flags
        ),
      ];

// Someone's whole name in any case, or their first name written as a name.
const namesOf = (people: readonly string[]): RegExp[] => {
  const firsts = people.flatMap((name) => {
    const [first = ""] = name.split(" ");
    return first.length > 2 ? [first] : [];
  });
  return [
    ...either(
      people.filter((name) => name.length > 2),
      "giu"
    ),
    ...either(firsts, "gu"),
  ];
};

// The place in the list when not all fit: the secrets by their rank, what isn't one,
// and the many that a column of tokens may bring.
const OTHERS = 3;
const LAST = 4;

// Among the secrets, the ones that may be none come after the others.
const order = (kind: AgentFileFinding["kind"], place: number): number =>
  AGENT_FILE_FINDINGS.indexOf(kind) + (place === 2 || place === LAST ? 0.5 : 0);

// `texts`: what is written, by the name of whose it is. `people`: the names of
// those here. The most serious come first. `more`: not all of it fits.
export function findingsIn(
  texts: readonly { text: string; where: string }[],
  people: readonly string[]
): { findings: AgentFileFinding[]; more: boolean } {
  const names = namesOf(people);
  let more = false;
  let first = DOUBTED;
  const found = texts.flatMap(({ text, where }) => {
    const read = masked(text);
    more ||= read.more;
    const { said, secrets, sure } = read;
    const places = new Map<string, number>(secrets);
    const doubted = [...secrets].filter(([, rank]) => rank === 2);
    for (const [shown] of doubted.slice(first)) {
      places.set(shown, LAST);
    }
    first = Math.max(0, first - doubted.length);
    const kinds = {
      email: matches(said, EMAIL),
      link: matches(said, LINK),
      number: numbers(sure),
      person: names.flatMap((pattern) => matches(sure, pattern)),
      secret: [...secrets.keys()],
    };
    return AGENT_FILE_FINDINGS.flatMap((kind) =>
      [...new Set(kinds[kind].map(clip))].map((shown) => ({
        finding: { kind, text: shown, where },
        place: (kind === "secret" ? places.get(shown) : undefined) ?? OTHERS,
      }))
    );
  });
  const kinds = found.toSorted(
    (a, b) => order(a.finding.kind, a.place) - order(b.finding.kind, b.place)
  );
  const kept = new Set(
    kinds.toSorted((a, b) => a.place - b.place).slice(0, MOST)
  );
  return {
    findings: kinds
      .filter((one) => kept.has(one))
      .map(({ finding }) => finding),
    more: more || found.length > MOST,
  };
}
