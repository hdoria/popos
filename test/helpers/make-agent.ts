// Makes an agent as its manager does, in the new agent's dialog (src/renderer/
// src/components/NewAgent.tsx), and waits for its conversation to open.
import type { Locator, Page } from "playwright";

// `who` and `job`: what else to do in each step before it is left. The team gets
// it at once, unless it is asked for in test.
export const makeAgent = async (
  page: Page,
  name: string,
  {
    job,
    testing = false,
    who,
  }: {
    job?: (editor: Locator) => Promise<void>;
    testing?: boolean;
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
  // Not offered to someone who is here alone.
  const test = editor.getByLabel("Testar antes de liberar para a equipe");
  if ((await test.count()) > 0) {
    await test.setChecked(testing);
  }
  await job?.(editor);
  await editor.getByRole("button", { name: "Criar agente" }).click();
  await editor.waitFor({ state: "detached" });
  await page.locator(".empty--agent", { hasText: name }).waitFor();
};
