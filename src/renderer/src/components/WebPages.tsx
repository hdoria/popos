// Under an agent's answer, on PostgreSQL: what it searched the web for and the
// pages it read, as the server sent and opened them and not as the agent says
// (docs/adr/0018-paginas-da-web.md). Nothing loads from there until somebody
// opens a link.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { SEARCH_SERVICE } from "../../../shared/web-search";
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

// Word for word and whole: it left for another company, and nobody read it
// first.
export const WebSearches = ({
  searches,
}: {
  searches: readonly string[];
}): ReactNode => {
  const said = [...new Set(searches)];
  const label = L("ui.webPages.searched", {
    count: said.length,
    service: SEARCH_SERVICE,
  });
  return (
    <div className="web-pages web-pages--searches">
      <span className="web-pages__label">
        <Icon name="search" size={12} />
        {label}
      </span>
      <ul aria-label={label}>
        {said.map((search) => (
          <li key={search}>{search}</li>
        ))}
      </ul>
    </div>
  );
};
