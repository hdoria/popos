import { expect, it } from "vitest";

import { L } from "../L";
import { Message } from "../Models";

it("a message taken back says so in the language spoken when it is read", () => {
  const before = L.translate;
  try {
    const message = Message.decode({ deletedAt: 1, id: "m", text: "" });
    expect(message.text).toBe("Mensagem apagada");
    L.translate = () => "Message deleted";
    expect([message.text, message.copy({ at: 2 }).text]).toStrictEqual([
      "Message deleted",
      "Message deleted",
    ]);
    expect(Message.decode({ id: "m", text: "hi" }).copy().text).toBe("hi");
  } finally {
    L.translate = before;
  }
});
