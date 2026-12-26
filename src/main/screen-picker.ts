// The window where the person picks the screen or window to show in a call
// (src/main/server-screen.ts). It has no script: each choice is a link, and the
// app hears which one was followed.
import { L, lang } from "../shared/lang";

export interface Choice {
  // A window's title, which its program writes: anything at all. A screen's comes
  // in the browser's own words and language, and isn't shown.
  name: string;
  // A small picture, as a data: address. None for what has nothing to show.
  picture?: string;
  screen: boolean;
}

// No such place: nothing is ever loaded from it.
const LINK = "https://pick.invalid/";

// The number of the choice, `cancel`, or undefined for any other address.
export function pickOf(url: string): number | "cancel" | undefined {
  if (!url.startsWith(LINK)) {
    return undefined;
  }
  const said = url.slice(LINK.length);
  if (said === "cancel") {
    return said;
  }
  return /^\d{1,4}$/u.test(said) ? Number(said) : undefined;
}

const SAFE: Record<string, string> = {
  '"': "&quot;",
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
};
const safe = (text: string): string =>
  text.replaceAll(/["&<>]/gu, (one) => SAFE[one] ?? "");

const STYLE = `
:root{color-scheme:light dark}
body{box-sizing:border-box;display:flex;flex-direction:column;height:100vh;margin:0;padding:20px 20px 16px;font:14px system-ui;background:#f6f3ee;color:#1d1a16}
h1{margin:0 0 4px;font-size:17px}
p{margin:0;opacity:.75;overflow-wrap:anywhere}
h2{margin:16px 0 8px;font-size:13px}
main{flex:1;min-height:0;margin:0 -6px;overflow-y:auto;padding:0 6px 6px}
ul{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:0;padding:0;list-style:none}
a{color:inherit;text-decoration:none}
li a{display:block;padding:8px;border:1px solid #0002;border-radius:10px;background:#fff}
a:hover,a:focus-visible{outline:2px solid #2f6fed;outline-offset:1px}
li span{display:grid;place-items:center;aspect-ratio:16/10;overflow:hidden;border-radius:6px;background:#0001}
img{display:block;max-width:100%;max-height:100%}
li b{display:block;margin-top:6px;overflow:hidden;font-weight:500;text-overflow:ellipsis;white-space:nowrap}
footer{padding-top:12px;text-align:right}
footer a{display:inline-block;padding:7px 14px;border:1px solid #0003;border-radius:8px}
@media(prefers-color-scheme:dark){body{background:#1a1917;color:#f1ece4}li a{border-color:#fff2;background:#262421}li span{background:#fff1}footer a{border-color:#fff3}}
`;

export function pickerPage(server: string, choices: readonly Choice[]): string {
  const screensIn = choices.filter(({ screen }) => screen);
  const nameOf = (one: Choice): string => {
    if (!one.screen) {
      return one.name;
    }
    return screensIn.length === 1
      ? L("main.servers.wholeScreen")
      : L("main.servers.screenNumber", { n: screensIn.indexOf(one) + 1 });
  };
  const list = (title: string, screens: boolean): string => {
    const items = choices.flatMap((one, index) => {
      const { picture, screen } = one;
      if (screen !== screens) {
        return [];
      }
      const name = safe(nameOf(one));
      const image =
        picture === undefined ? "" : `<img alt="" src="${safe(picture)}">`;
      return [
        `<li><a href="${LINK}${index}" title="${name}"><span>${image}</span><b>${name}</b></a></li>`,
      ];
    });
    return items.length === 0
      ? ""
      : `<h2>${safe(title)}</h2><ul>${items.join("")}</ul>`;
  };
  const title = L("main.servers.chooseWhatToShow");
  return `<!doctype html><html lang="${lang()}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${safe(title)}</title><style>${STYLE}</style><h1>${safe(title)}</h1><p>${safe(L("main.servers.everyoneInTheCallSeesIt", { server }))}</p><main>${list(L("main.servers.screens"), true)}${list(L("main.servers.windows"), false)}</main><footer><a href="${LINK}cancel">${safe(L("main.servers.cancel"))}</a></footer></html>`;
}
