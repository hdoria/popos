// The phone apps carry the list of AI models, because the server only tells them which providers are connected.
// After a change to src/shared/ai-providers.ts: `npx vitest run test/mobile-ai-catalog.test.ts -u`, then
// `npm run strings` in mobile/android, which copies the file to that app.
import path from "node:path";

import { expect, test } from "vitest";

import { AI_CATALOG, isAiProvider, modelsOf } from "../src/shared/ai-providers";
import type { AiProvider } from "../src/shared/ai-providers";

const FILE = path.join(
  import.meta.dirname,
  "../mobile/ios/Tucano/Resources/ai-catalog.json"
);

const models = (provider: AiProvider, account?: string) =>
  modelsOf(account === undefined ? { provider } : { account, provider }).map(
    ({ id, name, efforts }) => ({ id, name, efforts })
  );

test("gives the phone apps the models that the server takes", async () => {
  const catalog = Object.fromEntries(
    Object.keys(AI_CATALOG)
      .filter(isAiProvider)
      .map((provider) => [
        provider,
        {
          name: AI_CATALOG[provider].name,
          key: models(provider),
          account: models(provider, "any"),
        },
      ])
  );
  await expect(`${JSON.stringify(catalog, null, 1)}\n`).toMatchFileSnapshot(
    FILE
  );
});
