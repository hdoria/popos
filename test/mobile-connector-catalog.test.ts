// The phone apps carry the services that can be connected, because the server doesn't send them: the page has this
// list in it too. After a change to src/shared/connector-catalog.ts or to its texts:
// `npx vitest run test/mobile-connector-catalog.test.ts -u`, then `npm run strings` in mobile/android, which copies the
// file to that app.
import path from "node:path";

import { expect, test } from "vitest";

import {
  CATALOG,
  CATEGORIES,
  ownAppGuide,
} from "../src/shared/connector-catalog";
import type { AppProvider } from "../src/shared/connector-catalog";
import { inLang } from "../src/shared/lang";
import type { Lang } from "../src/shared/lang";

const FILE = path.join(
  import.meta.dirname,
  "../mobile/ios/Tucano/Resources/connector-catalog.json"
);

// Where the apps put the server's own return address, in a text and, encoded, in a link. Only letters: it reads the
// same encoded.
const ADDRESS = "RETURNADDRESS";

const PROVIDERS: AppProvider[] = ["google", "slack"];

// What the page offers (ConnectService.tsx): a program on someone's computer isn't reached from a server.
const services = () =>
  CATALOG.filter((entry) => entry.local === undefined).map((entry) => ({
    about: entry.about(),
    app: entry.app?.provider,
    category: entry.category,
    fields: (entry.fields ?? []).map((field) => ({
      hint: field.hint?.(),
      id: field.id,
      label: field.label(),
      placeholder: field.placeholder(),
      secret: field.secret === true,
    })),
    id: entry.id,
    name: entry.name,
    note: entry.note?.(),
    warning: entry.warning?.(),
  }));

const catalog = (lang: Lang) =>
  inLang(lang, () => ({
    categories: CATEGORIES(),
    guides: Object.fromEntries(
      PROVIDERS.map((provider) => [
        provider,
        ownAppGuide(provider, ADDRESS, true),
      ])
    ),
    services: services(),
  }));

test("gives the phone apps the services that the page offers", async () => {
  const both = { en: catalog("en"), pt: catalog("pt") };
  await expect(`${JSON.stringify(both, null, 1)}\n`).toMatchFileSnapshot(FILE);
});

test("leaves a place for the server's return address wherever a guide says it", () => {
  const { guides } = catalog("en");
  expect(JSON.stringify(guides.google)).toContain(ADDRESS);
  const links = (guides.slack?.steps ?? []).map((step) => step.link ?? "");
  expect(links.join(" ")).toContain(ADDRESS);
});
