// The voice service's stand-in as a program, for the image that
// test/calls-host-docker.test.ts makes of it. It takes the settings the real one
// takes (deploy/calls.yaml).
import { LiveKitApi, spoken } from "./livekit-api";

const given = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is missing`);
  }
  return value;
};

spoken(
  new LiveKitApi(
    given("LIVEKIT_URL").replace(/^ws/u, "http"),
    given("LIVEKIT_API_KEY"),
    given("LIVEKIT_API_SECRET")
  ),
  given("SERVICE_TOKEN")
).listen(7890, "0.0.0.0");
