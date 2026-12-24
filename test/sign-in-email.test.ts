// Signing in by email, the parts that need no database (docs/adr/0013): how an
// address is written, the operator's SMTP settings, what the messages say and
// the page someone signs in on.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";

import { networkOf } from "../src/core/postgres/email-limits";
import { emailSecrets } from "../src/core/postgres/email-secrets";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import { mailConfig } from "../src/server/mail-config";
import { openSite } from "../src/server/open-site";
import { askedFrom, emailText, emailWriter } from "../src/server/sign-in-email";
import { signInPage } from "../src/server/sign-in-page";
import type { SignInStep } from "../src/server/sign-in-page";
import { inLang, LANGS } from "../src/shared/lang";
import type { Lang } from "../src/shared/lang";
import { signInEmail, typedCode } from "../src/shared/sign-in-email";

describe("an address", () => {
  it("is compared in one form, and one that could read as another's is refused", () => {
    expect(signInEmail("  Ana.Prado+x@Example.COM ")).toBe(
      "ana.prado+x@example.com"
    );
    // The Kelvin sign and the dotted I lower to ASCII letters.
    for (const wrong of [
      "ana\u212A@example.com",
      "\u0130na@example.com",
      "ana@exa\u043Cple.com",
      "ana@example.com\r\nBcc: bia@example.com",
      "ana@example.com,bia@example.com",
      "Ana <ana@example.com>",
      "ana@example",
      "ana@@example.com",
      ".ana@example.com",
      `${"a".repeat(65)}@example.com`,
      "",
      undefined,
      { toString: () => "ana@example.com" },
    ]) {
      expect(signInEmail(wrong)).toBeUndefined();
    }
  });

  it("takes a code as people paste it", () => {
    expect(typedCode(" 123 456 ")).toBe("123456");
    expect(typedCode("123-456")).toBe("123456");
    for (const wrong of ["12345", "1234567", "12345a", "١٢٣٤٥٦", 123_456]) {
      expect(typedCode(wrong)).toBeUndefined();
    }
  });

  it("keeps the same code differently in each request, and in each server", () => {
    const [mine, theirs] = [1, 2].map((n) =>
      emailSecrets(Buffer.alloc(32, n), "installation")
    );
    const kept = [
      mine?.codeHash("request-a", "123456"),
      mine?.codeHash("request-b", "123456"),
      theirs?.codeHash("request-a", "123456"),
    ];
    expect(new Set(kept).size).toBe(3);
  });

  it("counts a whole IPv6 block and a mapped IPv4 as one network", () => {
    expect(networkOf("2001:db8:7:1::1")).toBe(
      networkOf("2001:0DB8:0007:ffff:1::2")
    );
    expect(networkOf("2001:db8:8::1")).not.toBe(networkOf("2001:db8:7::1"));
    expect(networkOf("::ffff:192.0.2.1")).toBe("192.0.2.1");
  });
});

const SMTP = {
  TUCANO_SMTP_FROM: "popos@example.com",
  TUCANO_SMTP_HOST: "smtp.example.com",
};

describe("the SMTP settings", () => {
  it("send nothing when none is set, and use TLS by default", () => {
    expect(mailConfig({ TUCANO_SMTP_HOST: " " })).toBeUndefined();
    expect(mailConfig(SMTP)).toStrictEqual({
      from: "popos@example.com",
      host: "smtp.example.com",
      port: 587,
      security: "starttls",
    });
    expect(mailConfig({ ...SMTP, TUCANO_SMTP_PORT: "465" })).toMatchObject({
      port: 465,
      security: "tls",
    });
  });

  it("read the password from a file, without its last line break", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "smtp-")), "pass");
    writeFileSync(file, "s3cret word\n");
    expect(
      mailConfig({
        ...SMTP,
        TUCANO_SMTP_PASSWORD_FILE: file,
        TUCANO_SMTP_USER: "popos",
      })
    ).toMatchObject({ password: "s3cret word", user: "popos" });
  });

  it.each([
    ["no TLS to another machine", { TUCANO_SMTP_SECURITY: "none" }, "SECURITY"],
    ["a missing host", { TUCANO_SMTP_HOST: "" }, "HOST"],
    ["a host with a port", { TUCANO_SMTP_HOST: "mail:25" }, "HOST"],
    ["a sender that is no address", { TUCANO_SMTP_FROM: "PopOS" }, "FROM"],
    ["a password without a user", { TUCANO_SMTP_PASSWORD: "hush" }, "USER"],
    ["a user without a password", { TUCANO_SMTP_USER: "ana" }, "PASSWORD"],
    ["a port out of range", { TUCANO_SMTP_PORT: "70000" }, "PORT"],
  ])("refuse %s, naming only the setting", (_what, change, name) => {
    const env = { ...SMTP, ...change };
    expect(() => mailConfig(env)).toThrow(`TUCANO_SMTP_${name}`);
    expect(() => mailConfig(env)).not.toThrow("hush");
  });
});

describe("the messages", () => {
  it.each(LANGS)("carry the code alone on a line, and no link (%s)", (lang) => {
    for (const kind of ["sign-in", "confirm"] as const) {
      const { subject, text } = emailText({
        code: "012345",
        device: "Chrome · macOS",
        kind,
        lang,
      });
      expect(text).toMatch(/^012345$/mu);
      expect(`${subject}${text}`).not.toMatch(/https?:|www\.|[{}<>]/u);
      // Lock screens show the subject.
      expect(subject).not.toContain("012345");
    }
  });

  // Whoever makes an invite picks the address, so nothing of theirs is in it.
  it.each(LANGS)(
    "say where to open an invite, and nothing else (%s)",
    (lang) => {
      const site = "https://popos.example.com/";
      const { subject, text } = emailText(
        { code: "012345", device: "Chrome · macOS", kind: "invite", lang },
        site
      );
      expect(text.match(/https?:\S+/gu)).toStrictEqual([site]);
      expect(text).toMatch(/^https:\/\/popos\.example\.com\/$/mu);
      // Nor how long it lasts: it may be hours old by the time it arrives.
      expect(text).not.toMatch(/\b7\b/u);
      expect(`${subject}${text}`).not.toMatch(/012345|Chrome|[{}<>]/u);
      expect(subject).not.toBe("");
    }
  );

  it("invite nobody without the address to open, and still carry the codes", () => {
    const write = emailWriter(undefined);
    expect(write({ kind: "invite", lang: "pt" })).toBeUndefined();
    const { text } = write({ code: "012345", kind: "sign-in", lang: "pt" }) ?? {
      text: "",
    };
    expect(text).toContain("012345");
  });

  it("send people only where they can go: never to the server itself", () => {
    for (const site of [
      "https://popos.example.com",
      "https://popos.example.com:8443",
      "http://popos.local:7337",
      "http://192.168.0.7:7337",
      "http://[fd00::7]:7337",
      "https://localhost.example.com",
      "https://127.example.com",
    ]) {
      expect(openSite(site)).toBe(site);
    }
    for (const site of [
      "",
      "http://127.0.0.1:7337",
      "http://127.1:7337",
      "http://127.0.53.2",
      "http://localhost:7337",
      "http://LOCALHOST.:7337",
      "http://popos.localhost",
      "http://0.0.0.0:7337",
      "http://[::1]:7337",
      "http://[::]:7337",
      "http://[::ffff:127.0.0.1]:7337",
      "popos.example.com",
      "popos.example.com:7337",
      "ftp://popos.example.com",
    ]) {
      expect(openSite(site)).toBeUndefined();
    }
  });

  it("name the device only from a fixed list", () => {
    expect(askedFrom.app("darwin", "PopOS")).toBe("PopOS · macOS");
    expect(askedFrom.app("visit evil.example", "PopOS")).toBe("PopOS");
    expect(askedFrom.app("constructor", "PopOS")).toBe("PopOS");
    expect(askedFrom.browser("visit evil.example")).not.toContain("evil");
  });
});

const page = (step: SignInStep, more: { error?: string; lang?: Lang } = {}) => {
  const lang = more.lang ?? "en";
  const brand = DEFAULT_PAGE_BRAND;
  const html = inLang(lang, () => signInPage({ brand, ...more, lang }, step));
  return parseHTML(html).document;
};

describe("the page", () => {
  it.each(LANGS)("labels its fields and names its language (%s)", (lang) => {
    const document = page(
      { email: "ana@example.com", resendIn: 30, step: "code" },
      { lang }
    );
    const code = document.querySelector("#code");
    expect(code?.getAttribute("autocomplete")).toBe("one-time-code");
    expect(code?.getAttribute("inputmode")).toBe("numeric");
    expect(document.querySelector("label[for=code]")?.textContent).not.toBe("");
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(document.documentElement.lang).toMatch(new RegExp(`^${lang}`, "u"));
  });

  it("ties an error to its field and says it at once", () => {
    const document = page({ step: "email" }, { error: "Not right" });
    expect(document.querySelector("[role=alert]")?.textContent).toBe(
      "Not right"
    );
    expect(
      document.querySelector("#email")?.getAttribute("aria-describedby")
    ).toBe("err");
  });

  it("runs no script and draws what was typed as text", () => {
    const typed = '"><script>alert(1)</script>';
    for (const step of [
      { email: typed, step: "email" },
      { email: typed, resendIn: 0, step: "code" },
      { info: { by: typed, name: typed, role: "member" }, step: "join" },
    ] satisfies SignInStep[]) {
      const document = page(step, { error: typed });
      expect(document.querySelector("script")).toBeNull();
    }
  });

  it("asks for no email on a server that sends none, and says how to come in", () => {
    const document = page({ step: "no-email" });
    expect(document.querySelector("form")).toBeNull();
    expect(document.querySelector("main")?.textContent).toMatch(/invite/u);
  });
});
