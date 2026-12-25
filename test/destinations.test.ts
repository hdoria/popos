// What counts as the same destination (src/shared/destinations.ts): how a
// domain is kept however it was typed, and which addresses each one lets
// through.
import { describe, expect, it, test } from "vitest";

import {
  ANY_DESTINATION,
  DESTINATION_LIMITS,
  destinationOf,
  mayReach,
  placeOf,
} from "../src/shared/destinations";

const reaches = (domains: string[], url: string): boolean =>
  mayReach({ domains, restricted: true }, new URL(url));

describe("a domain as it is kept", () => {
  it.each([
    ["  Example.COM ", "example.com"],
    ["example.com.", "example.com"],
    ["*.Example.com", "*.example.com"],
    ["example.com:8443", "example.com:8443"],
    ["example.com:0443", "example.com:443"],
    ["*.example.com:8443", "*.example.com:8443"],
    ["münchen.example", "xn--mnchen-3ya.example"],
    ["XN--MNCHEN-3YA.example", "xn--mnchen-3ya.example"],
    ["*.münchen.example", "*.xn--mnchen-3ya.example"],
    ["my_team.example.com", "my_team.example.com"],
    ["localhost", "localhost"],
    ["https://example.com/a/secret?key=1#x", "example.com"],
    ["HTTP://example.com", "example.com"],
    ["93.184.216.34", "93.184.216.34"],
    // Three ways of writing one address.
    ["0x5db8d822", "93.184.216.34"],
    ["[2606:4700:0:0::1111]", "[2606:4700::1111]"],
    ["[2606:4700::1111]:8443", "[2606:4700::1111]:8443"],
  ])("%s is %s", (typed, kept) => {
    expect(destinationOf(typed)).toBe(kept);
    // Read again, as it comes back from the page, it is the same.
    expect(destinationOf(kept)).toBe(kept);
  });

  it.each([
    "",
    "*",
    "*.",
    "*.com",
    "a.*.example.com",
    "*example.com",
    "*.93.184.216.34",
    "*.[2606:4700::1111]",
    "2606:4700::1111",
    "example.com:",
    "example.com:0",
    "example.com:65536",
    "example.com:80:80",
    "user@example.com",
    "https://user:pass@example.com/",
    "example.com\\.other.example",
    "example%2ecom",
    "exam ple.com",
    "ex..ample.com",
    "ftp://example.com",
    "mailto:someone@example.com",
    `${"a".repeat(64)}.example`.repeat(5),
  ])("%s is not one", (typed) => {
    expect(destinationOf(typed)).toBeUndefined();
  });

  it("fits a name as long as DNS takes, and no longer", () => {
    const label = "a".repeat(61);
    const longest = `${`${label}.`.repeat(4)}abcde`;
    expect(longest).toHaveLength(253);
    expect(destinationOf(`*.${longest}:65535`)).toHaveLength(261);
    expect(261).toBeLessThanOrEqual(DESTINATION_LIMITS.length);
    expect(destinationOf(`${longest}${"a".repeat(10)}`)).toBeUndefined();
  });
});

describe("what a list lets through", () => {
  it("is everything until someone restricts it, and nothing once restricted with none", () => {
    const url = new URL("https://example.com/");
    expect(mayReach(ANY_DESTINATION, url)).toBeTruthy();
    // Kept for later, while any address goes.
    const domains = ["other.example"];
    expect(mayReach({ domains, restricted: false }, url)).toBeTruthy();
    expect(mayReach({ domains: [], restricted: true }, url)).toBeFalsy();
  });

  it.each([
    "https://example.com/",
    "https://example.com:443/any/path?q=1",
    "http://example.com/",
    "https://EXAMPLE.com/",
    "https://example.com./",
  ])("example.com lets %s", (url) => {
    expect(reaches(["example.com"], url)).toBeTruthy();
  });

  it.each([
    "https://www.example.com/",
    "https://example.com.evil.example/",
    "https://notexample.com/",
    "https://example.co/",
    "https://com/",
    "https://example.com:8443/",
    // The name is what comes after the "@".
    "https://example.com@evil.example/",
    "https://evil.example/example.com",
    "https://evil.example/?u=https://example.com/",
    // A Cyrillic "е" is another name.
    "https://еxample.com/",
  ])("example.com does not let %s", (url) => {
    expect(reaches(["example.com"], url)).toBeFalsy();
  });

  it("lets every name below *.example.com, and not itself", () => {
    const below = ["*.example.com"];
    expect(reaches(below, "https://api.example.com/")).toBeTruthy();
    expect(reaches(below, "https://a.b.example.com/")).toBeTruthy();
    expect(reaches(below, "https://API.example.com./")).toBeTruthy();
    expect(reaches(below, "https://example.com/")).toBeFalsy();
    expect(reaches(below, "https://notexample.com/")).toBeFalsy();
    expect(reaches(below, "https://api.example.com.evil.example/")).toBeFalsy();
    expect(reaches(below, "https://api.example.com:8443/")).toBeFalsy();
  });

  it("lets a port only where it is written", () => {
    expect(
      reaches(["example.com:8443"], "https://example.com:8443/")
    ).toBeTruthy();
    expect(reaches(["example.com:8443"], "https://example.com/")).toBeFalsy();
    expect(reaches(["example.com:443"], "https://example.com/")).toBeTruthy();
    expect(reaches(["example.com:443"], "http://example.com/")).toBeFalsy();
    expect(reaches(["example.com:80"], "http://example.com/")).toBeTruthy();
  });

  it("knows an international name in either form", () => {
    const kept = destinationOf("münchen.example") ?? "";
    expect(reaches([kept], "https://münchen.example/")).toBeTruthy();
    expect(reaches([kept], "https://xn--mnchen-3ya.example/")).toBeTruthy();
    expect(reaches([kept], "https://munchen.example/")).toBeFalsy();
  });

  it("lets an address only as itself, however it is written", () => {
    expect(reaches(["93.184.216.34"], "https://93.184.216.34/")).toBeTruthy();
    expect(reaches(["93.184.216.34"], "https://0x5db8d822/")).toBeTruthy();
    expect(reaches(["93.184.216.34"], "https://93.184.216.35/")).toBeFalsy();
    // A name that leads to an allowed address is still another name.
    expect(reaches(["93.184.216.34"], "https://example.com/")).toBeFalsy();
    expect(reaches(["example.com"], "https://93.184.216.34/")).toBeFalsy();
    expect(
      reaches(["[2606:4700::1111]"], "https://[2606:4700:0::1111]/")
    ).toBeTruthy();
  });
});

test("says where an address is and never what comes after it", () => {
  const url = "https://user:pass@Example.com.:8443/hook/secret?token=1#x";
  expect(placeOf(new URL(url))).toBe("example.com:8443");
  // Nor a name longer than any real one, which anyone can type.
  const long = new URL(`https://${"a.".repeat(1000)}example/`);
  expect(placeOf(long)).toHaveLength(DESTINATION_LIMITS.length);
  expect(placeOf(new URL("https://example.com:443/secret"))).toBe(
    "example.com"
  );
});
