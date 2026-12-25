import { afterEach, describe, expect, it, vi } from "vitest";

import { tellCaughtError } from "../src/renderer/src/caught-error";

describe("an error a screen's guard caught", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is an error of the page, and in development says which component it was", () => {
    const heard = vi.fn<typeof reportError>();
    vi.stubGlobal("reportError", heard);
    const said = vi.spyOn(console, "error").mockReturnValue();
    const error = new Error("broken");
    const info = { componentStack: "\n    at PeopleRoles" };

    vi.stubEnv("DEV", false);
    tellCaughtError(error, info);
    expect(said).not.toHaveBeenCalled();

    vi.stubEnv("DEV", true);
    tellCaughtError(error, info);
    expect(said).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("at PeopleRoles")
    );
    expect(heard.mock.calls).toStrictEqual([[error], [error]]);
  });
});
