// How a call to a connected service is read from what a model sent, and how a
// person reads it before approving (src/shared/agent-service-tools.ts).
import { describe, expect, it } from "vitest";

import { fingerprintOf } from "../src/core/remote-mcp/fingerprint";
import {
  SERVICE_LIMITS,
  SERVICE_TOOL_NAMES,
  serviceCall,
  shownArguments,
} from "../src/shared/agent-service-tools";

const call = (name: string, args: unknown) => ({
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  name,
});
const reading = (args: unknown) =>
  serviceCall(
    [call("service_read", { arguments: args, service: "S", tool: "t" })],
    SERVICE_TOOL_NAMES
  );
const nested = (levels: number): string =>
  `{"a":${"[".repeat(levels)}${"]".repeat(levels)}}`;

describe("a call to a connected service", () => {
  it("is read from one whole call to a tool offered", () => {
    const one = call("service_propose", {
      arguments: '{"title":"Pear"}',
      service: " Tracker ",
      tool: "create",
    });
    expect(serviceCall([one], ["service_propose"])).toStrictEqual({
      arguments: { title: "Pear" },
      name: "service_propose",
      service: "Tracker",
      tool: "create",
    });
    expect(serviceCall([one], ["service_read"])).toBeUndefined();
    expect(serviceCall([one, one], SERVICE_TOOL_NAMES)).toBeUndefined();
    expect(serviceCall([], SERVICE_TOOL_NAMES)).toBeUndefined();
    for (const bad of ["{not json", "[]", "null", { tool: "create" }]) {
      expect(
        serviceCall([call("service_propose", bad)], SERVICE_TOOL_NAMES)
      ).toBeUndefined();
    }
    expect(
      serviceCall(
        [call("service_tools", { query: "x".repeat(201), service: "S" })],
        SERVICE_TOOL_NAMES
      )
    ).toBeUndefined();
  });

  it("carries its arguments only as one JSON object within the limits", () => {
    expect(reading('{"id":7}')).toHaveProperty("arguments", { id: 7 });
    expect(reading({ id: 7 })).toHaveProperty("arguments", { id: 7 });
    expect(reading("")).toHaveProperty("arguments", {});
    for (const bad of [
      "[1]",
      "seven",
      "{'id':7}",
      7,
      JSON.stringify({ q: "x".repeat(SERVICE_LIMITS.read) }),
      nested(SERVICE_LIMITS.depth),
      String.raw`{"q":"\u0000"}`,
      String.raw`{"q":"\ud800"}`,
      String.raw`{"\ud800":1}`,
    ]) {
      expect(reading(bad)).toMatchObject({ service: "S", tool: "t" });
      expect(reading(bad)).not.toHaveProperty("arguments");
    }
    expect(reading(nested(SERVICE_LIMITS.depth - 1))).toHaveProperty(
      "arguments"
    );
  });

  it("shows every character of its arguments, hidden ones by their code", () => {
    const args = { note: "pay\u202E001\u200B", path: "a\nb", é: "ação" };
    const shown = shownArguments(args);
    expect(shown).toBe(
      String.raw`{
  "note": "pay\u{202E}001\u{200B}",
  "path": "a\nb",
  "é": "ação"
}`
    );
  });
});

describe("a tool's fingerprint", () => {
  const tool = {
    description: "Creates",
    inputSchema: { properties: { a: {}, b: {} }, type: "object" },
    name: "create",
    reads: false,
  };

  it("changes with anything a person or the agent went by, not with order", () => {
    const was = fingerprintOf(tool);
    expect(
      fingerprintOf({
        ...tool,
        inputSchema: { type: "object", properties: { b: {}, a: {} } },
      })
    ).toBe(was);
    for (const now of [
      { ...tool, name: "delete" },
      { ...tool, reads: true },
      { ...tool, description: "Deletes" },
      { ...tool, inputSchema: { type: "object" } },
    ]) {
      expect(fingerprintOf(now)).not.toBe(was);
    }
  });
});
