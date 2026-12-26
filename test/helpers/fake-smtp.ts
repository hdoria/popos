// An SMTP server on 127.0.0.1 that keeps what it is given, for tests of the
// emails this server sends. It speaks just enough of the protocol for a real
// client, over TLS when it has a certificate, and refuses on request.
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { TLSSocket } from "node:tls";

export interface FakeMail {
  // The six digits it carries, when it carries a code.
  code?: string;
  from: string;
  subject: string;
  text: string;
  to: string;
}

export interface FakeSmtp {
  close: () => Promise<void>;
  // Whether it takes every message from now on and goes before saying so.
  hangUp: (on: boolean) => void;
  // What clients said, one entry per command.
  heard: string[];
  mails: FakeMail[];
  port: number;
  // The answer to every message from now on, instead of taking it. One that
  // starts with 535 refuses the sign-in.
  refuse: (answer: string | undefined) => void;
}

interface Options {
  port?: number;
  starttls?: boolean;
  tls?: { cert: string; key: string };
}

function unquoted(text: string): string {
  const bytes = text
    .replaceAll(/[=]\r?\n/gu, "")
    .replaceAll(/[=](?<hex>[0-9A-F]{2})/giu, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    );
  return Buffer.from(bytes, "latin1").toString("utf-8");
}

const decodeWord = (text: string): string =>
  text
    .replaceAll(/\?=\s+[=]\?/gu, "?==?")
    .replaceAll(
      /[=]\?utf-8\?(?<how>[bq])\?(?<said>[^?]*)\?=/giu,
      (_, how: string, said: string) =>
        how.toLowerCase() === "b"
          ? Buffer.from(said, "base64").toString("utf-8")
          : unquoted(said.replaceAll("_", " "))
    );

function readMail(from: string, to: string, data: string): FakeMail {
  const cut = data.indexOf("\r\n\r\n");
  const head = data.slice(0, cut).replaceAll(/\r\n[ \t]+/gu, " ");
  const raw = data.slice(cut + 4).replaceAll(/^\.\./gmu, ".");
  const header = (name: string): string =>
    new RegExp(`^${name}: (.*)$`, "imu").exec(head)?.[1] ?? "";
  const encoding = header("Content-Transfer-Encoding").toLowerCase();
  let text = raw;
  if (encoding === "base64") {
    text = Buffer.from(raw, "base64").toString("utf-8");
  } else if (encoding === "quoted-printable") {
    text = unquoted(raw);
  }
  const code = /^\d{6}$/mu.exec(text)?.[0];
  return {
    from,
    subject: decodeWord(header("Subject")),
    text: text.replaceAll("\r\n", "\n"),
    to,
    ...(code === undefined ? {} : { code }),
  };
}

export async function fakeSmtp(o: Options = {}): Promise<FakeSmtp> {
  const mails: FakeMail[] = [];
  const heard: string[] = [];
  const open = new Set<Socket>();
  let hangsUp = false;
  let refusal: string | undefined;

  const talk = (socket: Socket, greet: boolean, secure: boolean): void => {
    let buffer = "";
    let from = "";
    let to = "";
    let inData = false;
    const say = (line: string): void => {
      socket.write(`${line}\r\n`);
    };
    const command = (line: string): void => {
      heard.push(line);
      const word = line.split(/[ :]/u, 1)[0]?.toUpperCase();
      if (word === "EHLO") {
        const more = o.starttls === true && !secure ? "\r\n250-STARTTLS" : "";
        say(`250-fake${more}\r\n250 AUTH PLAIN`);
      } else if (word === "STARTTLS" && o.tls) {
        say("220 go");
        socket.removeAllListeners("data");
        const over = new TLSSocket(socket, { isServer: true, ...o.tls });
        over.on("error", () => {
          over.destroy();
        });
        talk(over, false, true);
      } else if (word === "STARTTLS") {
        say("502 no TLS here");
      } else if (word === "AUTH") {
        say(refusal?.startsWith("535") === true ? refusal : "235 in");
      } else if (word === "MAIL") {
        from = /<(?<address>.*)>/u.exec(line)?.[1] ?? "";
        say("250 ok");
      } else if (word === "RCPT") {
        to = /<(?<address>.*)>/u.exec(line)?.[1] ?? "";
        say(refusal ?? "250 ok");
      } else if (word === "DATA") {
        inData = true;
        say("354 go on");
      } else if (word === "QUIT") {
        say("221 bye");
        socket.end();
      } else {
        say("250 ok");
      }
    };
    const read = (): void => {
      const end = buffer.indexOf(inData ? "\r\n.\r\n" : "\r\n");
      if (end === -1) {
        return;
      }
      const said = buffer.slice(0, end);
      buffer = buffer.slice(end + (inData ? 5 : 2));
      if (inData) {
        inData = false;
        mails.push(readMail(from, to, said));
        if (hangsUp) {
          socket.destroy();
          return;
        }
        say("250 taken");
      } else {
        command(said);
      }
      read();
    };
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      read();
    });
    if (greet) {
      say("220 fake");
    }
  };

  const server: Server = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => {
      open.delete(socket);
    });
    socket.on("error", () => {
      socket.destroy();
    });
    talk(socket, true, false);
  });
  await new Promise<void>((resolve) => {
    server.listen(o.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The fake SMTP server has no port");
  }
  return {
    close: async () => {
      for (const socket of open) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
    hangUp: (on) => {
      hangsUp = on;
    },
    heard,
    mails,
    port: address.port,
    refuse: (answer) => {
      refusal = answer;
    },
  };
}
