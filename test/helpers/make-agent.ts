// Makes an agent as its manager does, in the new agent's dialog (src/renderer/
// src/components/NewAgent.tsx), and waits for its conversation to open.
import type { Locator, Page } from "playwright";

// `who` and `job`: what else to do in each step before it is left.
export const makeAgent = async (
  page: Page,
  name: string,
  {
    job,
    who,
  }: {
    job?: (editor: Locator) => Promise<void>;
    who?: (editor: Locator) => Promise<void>;
  } = {}
): Promise<void> => {
  await page.getByRole("button", { name: "Novo agente" }).click();
  const editor = page.locator(".new-agent");
  await editor.getByLabel("Nome").fill(name);
  await who?.(editor);
  await editor.getByRole("button", { name: "Continuar" }).click();
  // With an AI service the step starts at the description of a draft.
  await editor.getByRole("button", { name: "Em branco" }).click();
  await editor.locator("textarea").waitFor();
  await job?.(editor);
  await editor.getByRole("button", { name: "Criar agente" }).click();
  await editor.waitFor({ state: "detached" });
  await page.locator(".empty--agent", { hasText: name }).waitFor();
};
