// Fetches the program subscriptions answer through, checked as the server checks
// it (src/core/engines/claude-release.ts), for the proof that runs the
// published one: npx -y tsx@4.23.16 test/helpers/claude-program.ts <folder>
import { claudeProgram } from "../../src/core/engines/claude-release";

const [folder] = process.argv.slice(2);
if (folder === undefined) {
  throw new Error("Say the folder it goes in");
}
process.stdout.write(`${await claudeProgram(folder)()}\n`);
