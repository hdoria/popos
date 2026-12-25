// Someone sending a request by hand, a piece at a time, as a browser on a slow
// connection does: what they hear meanwhile, and how their connection ends.
import { once } from "node:events";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export const until = async (ok: () => boolean): Promise<void> => {
  const by = Date.now() + 5000;
  while (!ok()) {
    if (Date.now() > by) {
      throw new Error("it never happened");
    }
    // oxlint-disable-next-line no-await-in-loop -- asks again until it is so
    await delay(5);
  }
};

export interface Sender {
  socket: Socket;
  heard: () => string;
  // What it was answered, once that came.
  answered: () => Promise<string>;
  // How its connection ended: "" by itself, or with an error's code.
  ended: () => Promise<string>;
  // Sends without a pause until it is cut. How much went out.
  flood: (piece?: Buffer) => Promise<number>;
}

// A form with nothing in it, that long: read as JSON and as a page's alike.
export const nothing = (length: number): string => "{}".padEnd(length);

const PIECE = Buffer.alloc(64 * 1024);

// Says it will send `length` bytes, or in chunks and not how many, and sends
// none yet.
export async function sender(
  port: number,
  length: number | "chunked",
  path = "/rpc",
  headers: Readonly<Record<string, string>> = {}
): Promise<Sender> {
  const socket = connect(port, "127.0.0.1");
  let heard = "";
  let failed = "";
  socket.setEncoding("latin1").on("data", (piece: string) => {
    heard += piece;
  });
  socket.on("error", (error: NodeJS.ErrnoException) => {
    failed = error.code ?? error.message;
  });
  await once(socket, "connect");
  const more = Object.entries(headers).map(
    ([name, value]) => `${name}: ${value}\r\n`
  );
  const how =
    length === "chunked"
      ? "transfer-encoding: chunked"
      : `content-length: ${length}`;
  socket.write(
    `POST ${path} HTTP/1.1\r\nhost: x\r\n${more.join("")}${how}\r\n\r\n`
  );
  const ended = async (): Promise<string> => {
    await until(() => socket.closed);
    return failed;
  };
  const answered = async (): Promise<string> => {
    await until(() => heard.includes("\r\n\r\n"));
    return heard;
  };
  const flood = async (piece: Buffer = PIECE): Promise<number> => {
    let sent = 0;
    const send = (): void => {
      while (!socket.destroyed && socket.write(piece)) {
        sent += piece.length;
      }
    };
    socket.on("drain", send);
    send();
    await ended();
    return sent;
  };
  return { answered, ended, flood, heard: () => heard, socket };
}
