// The first setup is over the app for the owner of a new installation
// (src/renderer/src/components/FirstSetup.tsx). A test about something else
// puts it off, as a person does.
import type { Pool } from "pg";
import type { Page } from "playwright";

export const skipFirstSetup = async (page: Page): Promise<void> => {
  const setup = page.locator(".first-setup");
  await setup.getByRole("button", { name: "Pular" }).click();
  await setup.waitFor({ state: "detached" });
};

// An installation that had an AI once isn't new: nothing of the setup shows.
export const withoutFirstSetup = async (admin: Pool): Promise<void> => {
  await admin.query(
    "INSERT INTO activity (id, at, person_id, kind) SELECT 'not-new', 1, id, 'ai.removed' FROM people WHERE role = 'owner'"
  );
};
