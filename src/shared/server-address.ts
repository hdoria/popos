// The address of a server, as the app keeps it: scheme and host, nothing after.

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

// Only https, or http to this very computer (a server under test): what goes to
// a server opens someone's session. An address with a name in it (you@host) is
// a trick to make one host read like another.
export function safeOrigin(url: string): string | undefined {
  const u = URL.parse(url);
  if (!u || u.username !== "" || u.password !== "") {
    return undefined;
  }
  const isSafe =
    u.protocol === "https:" ||
    (u.protocol === "http:" && LOOPBACK.has(u.hostname));
  return isSafe ? u.origin : undefined;
}

// The address as a person types it: "popos.example.com", or what the browser
// shows, with a page after it.
export function typedServer(typed: string): string | undefined {
  const address = typed.trim();
  if (address === "" || /\s/u.test(address)) {
    return undefined;
  }
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(address)) {
    return safeOrigin(address);
  }
  const host = URL.parse(`http://${address}`)?.hostname ?? "";
  return safeOrigin(`${LOOPBACK.has(host) ? "http" : "https"}://${address}`);
}
