// What this process still holds once all that isn't held was let go of.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

export const held = (): number => {
  setFlagsFromString("--expose-gc");
  const collect: unknown = runInNewContext("gc");
  if (typeof collect !== "function") {
    throw new TypeError("No way to collect");
  }
  Reflect.apply(collect, undefined, []);
  const { external, heapUsed } = process.memoryUsage();
  return heapUsed + external;
};
