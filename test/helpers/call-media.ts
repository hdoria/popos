// What reached a page of a call and what didn't, for a proof that fails to say
// which side stopped: the devices, the way to LiveKit, or LiveKit itself. It
// asks the browser, not LiveKit's client.
import type { BrowserContext, Page } from "playwright";

declare global {
  interface Window {
    // Every connection the page made, in order.
    lines: RTCPeerConnection[];
  }
}

// A browser with a camera and a microphone of its own, that reaches LiveKit over
// loopback (livekit.ts).
export const FAKE_DEVICES = [
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
  "--allow-loopback-in-peer-connection",
];

export const watchLines = async (context: BrowserContext): Promise<void> => {
  await context.addInitScript(() => {
    window.lines = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...o: ConstructorParameters<typeof RTCPeerConnection>) {
        super(...o);
        window.lines.push(this);
      }
    };
  });
};

// What tells the sides apart, of each kind of report.
const TELLING = {
  "candidate-pair": [
    "state",
    "bytesSent",
    "bytesReceived",
    "availableOutgoingBitrate",
  ],
  "inbound-rtp": ["kind", "bytesReceived", "packetsLost", "framesDecoded"],
  "media-source": ["kind", "frames", "audioLevel", "totalSamplesDuration"],
  "outbound-rtp": [
    "kind",
    "active",
    "bytesSent",
    "framesEncoded",
    "qualityLimitationReason",
  ],
};

export const linesOf = async (tab: Page): Promise<string> => {
  const said = await tab.evaluate(async (telling) => {
    const open = window.lines.filter((l) => l.connectionState !== "closed");
    const lines = await Promise.all(
      open.map(async (line) => {
        const reports = new Map<string, Record<string, unknown>>();
        const stats = await line.getStats();
        // oxlint-disable-next-line unicorn/no-array-for-each -- the browser's own report offers no typed iterator
        stats.forEach((report: Record<string, unknown>) => {
          reports.set(String(report.id), report);
        });
        const at = (id: unknown): string => {
          const end = reports.get(String(id));
          return [end?.protocol, end?.address, end?.port].join(" ");
        };
        return {
          connection: line.connectionState,
          ice: line.iceConnectionState,
          reports: [...reports.values()].flatMap((report) => {
            const names = new Map(Object.entries(telling)).get(
              String(report.type)
            );
            return names === undefined
              ? []
              : [
                  {
                    ...Object.fromEntries(
                      ["type", ...names].map((name) => [name, report[name]])
                    ),
                    ...(report.type === "candidate-pair" && {
                      from: at(report.localCandidateId),
                      to: at(report.remoteCandidateId),
                    }),
                  },
                ];
          }),
          sends: line.getSenders().flatMap(({ track }) =>
            track === null
              ? []
              : [
                  {
                    enabled: track.enabled,
                    kind: track.kind,
                    muted: track.muted,
                    state: track.readyState,
                  },
                ]
          ),
          signaling: line.signalingState,
        };
      })
    );
    return { lines, made: window.lines.length };
  }, TELLING);
  const lines = said.lines.map(({ reports, ...rest }) =>
    [rest, ...reports].map((one) => JSON.stringify(one)).join("\n  ")
  );
  return [`${said.made} made, ${lines.length} open`, ...lines].join("\n ");
};
