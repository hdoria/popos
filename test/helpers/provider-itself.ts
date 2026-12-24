// A stand-in for a provider itself, at its own names: any name a program asks
// for resolves to this machine, which answers with a certificate the test made.
// So a published program goes the way it goes with a real account. Runs inside
// a container with no network, whose resolver is 127.0.0.1. Nothing here opens
// anything.
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

// Between two parts of an answer: long enough for a program to say the first
// before the second comes.
export const APART = 300;

export interface Asked {
  authorization: string | undefined;
  body: string;
  host: string;
  method: string;
  url: string;
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const pieces: Buffer[] = [];
  for await (const piece of req as AsyncIterable<Buffer>) {
    pieces.push(piece);
  }
  const raw = Buffer.concat(pieces);
  return (
    req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw
  ).toString("utf-8");
}

export abstract class ProviderItself {
  readonly asked: Asked[] = [];
  readonly names = new Set<string>();

  protected abstract serve(asked: Asked, res: ServerResponse): Promise<void>;

  // `certificate`: a folder with leaf.pem and leaf.key.
  async listen(certificate: string): Promise<void> {
    const names = createSocket("udp4");
    names.on("message", (question, from) => {
      names.send(this.resolved(question), from.port, from.address);
    });
    names.bind(53, "127.0.0.1");
    await once(names, "listening");
    const server = createServer(
      {
        cert: readFileSync(path.join(certificate, "leaf.pem")),
        key: readFileSync(path.join(certificate, "leaf.key")),
      },
      (req, res) => {
        void this.heard(req, res);
      }
    );
    server.on("upgrade", (_req, socket) => {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\n\r\n");
    });
    server.listen(443, "127.0.0.1");
    await once(server, "listening");
  }

  protected async heard(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const asked = {
      authorization: req.headers.authorization,
      body: await bodyOf(req),
      host: req.headers.host ?? "",
      method: req.method ?? "",
      url: req.url ?? "",
    };
    this.asked.push(asked);
    await this.serve(asked, res);
  }

  private resolved(question: Buffer): Buffer {
    const labels: string[] = [];
    let at = 12;
    for (let size = question[at] ?? 0; size > 0; size = question[at] ?? 0) {
      labels.push(question.subarray(at + 1, at + 1 + size).toString());
      at += size + 1;
    }
    this.names.add(labels.join("."));
    // IPv4 alone.
    const known = question.readUInt16BE(at + 1) === 1;
    const head = Buffer.from(question.subarray(0, 12));
    head.writeUInt16BE(0x81_80, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(known ? 1 : 0, 6);
    head.writeUInt32BE(0, 8);
    const here = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 127, 0, 0, 1];
    return Buffer.concat([
      head,
      question.subarray(12, at + 5),
      Buffer.from(known ? here : []),
    ]);
  }
}
