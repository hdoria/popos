// How big a page's call may be, decided while it arrives (src/server/rpc-body.ts, body in src/server/guard.ts).
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";

import { describe, expect, it } from "vitest";

import { body } from "../src/server/guard";
import {
  RPC_MAX_BODY,
  RPC_TEXT_BODY,
  rpcBodyLimit,
} from "../src/server/rpc-body";
import {
  base64Length,
  MESSAGE_ATTACHMENTS,
} from "../src/shared/message-attachments";

const CHUNK = 64 * 1024;
const FILES = [
  "addFileToSpecialty",
  "docAdd",
  "docAddVersion",
  "docInboxAdd",
  "importSkill",
  "sendMessage",
  "wikiAddFile",
];

// A call of exactly `size` bytes, written as the page writes it.
function call(method: string, size: number): Buffer {
  const start = `{"id":7,"method":"${method}","params":{"text":"`;
  const end = '"}}';
  return Buffer.from(
    start + "x".repeat(size - start.length - end.length) + end
  );
}

function pieces(all: Buffer, first = CHUNK): Buffer[] {
  const cut = [all.subarray(0, first)];
  for (let at = first; at < all.length; at += CHUNK) {
    cut.push(all.subarray(at, at + CHUNK));
  }
  return cut;
}

// What the server reads of it: how many bytes, or why it stopped.
async function reads(chunks: Buffer[]): Promise<number | string> {
  const req = new IncomingMessage(new Socket());
  for (const chunk of chunks) {
    req.push(chunk);
  }
  req.push(null);
  try {
    const text = await body(req, RPC_TEXT_BODY, rpcBodyLimit);
    return text.length;
  } catch (error) {
    return error instanceof Error ? error.message : "unknown";
  }
}

describe("a call's size", () => {
  it("has room for a message's files, or a document's, only in the calls that carry them", () => {
    expect(RPC_MAX_BODY - RPC_TEXT_BODY).toBe(
      base64Length(MESSAGE_ATTACHMENTS.total)
    );
    for (const method of FILES) {
      expect(rpcBodyLimit(`{"id":12,"method":"${method}","params":{`)).toBe(
        RPC_MAX_BODY
      );
    }
    for (const start of [
      '{"id":12,"method":"setMyProfile","params":{',
      '{"id":12,"method":"sendMessages","params":{',
      '{"id":12,"method":"setMyProfile","params":{"method":"sendMessage"',
    ]) {
      expect(rpcBodyLimit(start)).toBe(RPC_TEXT_BODY);
    }
  });

  it("keeps the room for files when the method isn't said first", () => {
    for (const start of [
      '{"params":{"images":[{"data":"iVBOR',
      '{"method":"sendMessage","id":12,"params":{',
      '{ "id": 12, "method": "sendMessage", "params": {',
      '{"id":12,"params":{"method":"setMyProfile"',
      "",
    ]) {
      expect(rpcBodyLimit(start)).toBe(RPC_MAX_BODY);
    }
  });

  it("is read up to its limit, and not one byte past it", async () => {
    const last = pieces(call("setMyProfile", RPC_TEXT_BODY));
    await expect(reads(last)).resolves.toBe(RPC_TEXT_BODY);
    const past = pieces(call("setMyProfile", RPC_TEXT_BODY + 1));
    await expect(reads(past)).resolves.toBe("too large");
    const files = pieces(call("sendMessage", RPC_MAX_BODY));
    await expect(reads(files)).resolves.toBe(RPC_MAX_BODY);
    const tooMany = pieces(call("sendMessage", RPC_MAX_BODY + 1));
    await expect(reads(tooMany)).resolves.toBe("too large");
  });

  it("is looked at no more once it is past the limit, in however many pieces the rest comes", async () => {
    const req = new IncomingMessage(new Socket());
    let looked = 0;
    const read = body(req, 4, () => {
      looked += 1;
      return 4;
    });
    for (let i = 0; i < 1000; i += 1) {
      req.push("x");
    }
    req.push(null);
    await expect(read).rejects.toThrow("too large");
    expect(looked).toBe(1);
  });

  it("is told by how it starts, even when that comes in pieces or all at once", async () => {
    const size = RPC_TEXT_BODY + 1;
    const halfway = pieces(call("sendMessage", size), 12);
    await expect(reads(halfway)).resolves.toBe(size);
    const cut = pieces(call("setMyProfile", size), 12);
    await expect(reads(cut)).resolves.toBe("too large");
    await expect(reads([call("sendMessage", size)])).resolves.toBe(size);
    await expect(reads([call("setMyProfile", size)])).resolves.toBe(
      "too large"
    );
  });
});
