// A server as a browser on a bad network reaches it: every request arrives, but
// the answer to one form doesn't, and the person sends the form again. By then
// the server has done what the first one asked.
import { createServer, request } from "node:http";

export interface LosingDoor {
  close: () => Promise<void>;
  // The next form sent gets no answer. Resolves once the server gave one.
  loseNext: () => Promise<void>;
  url: string;
}

export async function losingDoor(server: string): Promise<LosingDoor> {
  let lost: (() => void) | undefined;
  const door = createServer((req, res) => {
    const { headers, method } = req;
    const isForm = method === "POST" && req.url === "/sign-in";
    const loses = isForm ? lost : undefined;
    if (loses !== undefined) {
      lost = undefined;
    }
    const asked = request(
      new URL(req.url ?? "/", server),
      { headers, method },
      (answer) => {
        if (loses !== undefined) {
          answer.resume();
          loses();
          return;
        }
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      }
    );
    asked.on("error", () => {
      res.destroy();
    });
    res.on("close", () => {
      asked.destroy();
    });
    req.pipe(asked);
  });
  await new Promise<void>((resolve) => {
    door.listen(0, "127.0.0.1", resolve);
  });
  const at = door.address();
  if (at === null || typeof at === "string") {
    throw new Error("the door is not listening");
  }
  return {
    close: async () => {
      door.closeAllConnections();
      await new Promise((resolve) => {
        door.close(resolve);
      });
    },
    loseNext: async () => {
      await new Promise<void>((resolve) => {
        lost = resolve;
      });
    },
    url: `http://127.0.0.1:${at.port}`,
  };
}
