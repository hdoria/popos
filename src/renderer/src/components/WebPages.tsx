// Under an agent's answer, on PostgreSQL: the web pages it read, as the server
// opened them and not as the agent says (docs/adr/0018-paginas-da-web.md).
// Nothing loads from there until somebody opens the link.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { Icon } from "./ui";

// Without what every address starts with. The whole one is the link's title.
const short = (address: string): string => {
  const { host, pathname, search } = new URL(address);
  return host.replace(/^www\./u, "") + (pathname + search).replace(/^\/$/u, "");
};

export const WebPages = ({
  pages,
}: {
  pages: readonly string[];
}): ReactNode => (
  <div className="web-pages">
    <span className="web-pages__label">
      <Icon name="globe" size={12} />
      {L("ui.webPages.read", { count: pages.length })}
    </span>
    <ul aria-label={L("ui.webPages.read", { count: pages.length })}>
      {pages.map((page) => (
        <li key={page}>
          <a href={page} rel="noopener noreferrer" target="_blank" title={page}>
            {short(page)}
          </a>
        </li>
      ))}
    </ul>
  </div>
);
