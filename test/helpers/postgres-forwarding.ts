import { setTimeout as sleep } from "node:timers/promises";

type Docker = (args: string[]) => Promise<string>;

const BETWEEN_TRIES = 50;
// A server that is still starting refuses connections too, so its container is asked only after this long, and must
// answer twice.
const FIRST_CHECK = 10_000;
const BETWEEN_CHECKS = 5000;

const refused = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ECONNREFUSED";

const answersInside = async (
  docker: Docker,
  container: string
): Promise<boolean> => {
  try {
    await docker(["exec", container, "pg_isready", "--host", "127.0.0.1"]);
    return true;
  } catch {
    return false;
  }
};

// The pause after each failed connection to a server that is starting. Docker on a Mac runs in a virtual machine that
// forwards each published port. When that forwarding breaks, PostgreSQL runs but its port refuses every connection,
// so the pause throws instead of letting the caller try until its time is up.
export const pauseBetweenTries = (
  docker: Docker,
  server: { name: string; container: string; port: number }
): ((error: unknown) => Promise<void>) => {
  let nextCheck = Date.now() + FIRST_CHECK;
  let answered = false;
  return async (error) => {
    if (refused(error) && Date.now() >= nextCheck) {
      const answers = await answersInside(docker, server.container);
      if (answers && answered) {
        throw new Error(
          `PostgreSQL of ${server.name} answers inside its container, but 127.0.0.1:${server.port} refuses connections: Docker isn't forwarding the port. Restart Docker's virtual machine, or choose another engine with DOCKER_CONTEXT`,
          { cause: error }
        );
      }
      answered = answers;
      nextCheck = Date.now() + BETWEEN_CHECKS;
    }
    await sleep(BETWEEN_TRIES);
  };
};
