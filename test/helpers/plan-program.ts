// Fetches a program subscriptions answer through, checked as the server checks
// it (src/core/engines/releases.ts), for the proof that runs the published
// ones: npx -y tsx@4.23.16 test/helpers/plan-program.ts <provider> <folder>
import { published } from "../../src/core/engines/releases";
import { isPlanProvider } from "../../src/shared/ai-accounts";

const [provider, folder] = process.argv.slice(2);
if (!isPlanProvider(provider) || folder === undefined) {
  throw new Error("Say whose program, and the folder it goes in");
}
process.stdout.write(`${await published(provider, folder)()}\n`);
