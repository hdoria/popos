// The address people open, for what this server writes to them. None when nobody
// said it, or when only this machine answers there, as docker-compose.yml says
// when the operator leaves TUCANO_URL out.
const HERE =
  /^(?:(?:.+\.)?localhost\.?|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[\da-f]{2}:[\da-f]+\])$/u;

export function openSite(url: string): string | undefined {
  if (!URL.canParse(url)) {
    return undefined;
  }
  const { hostname, protocol } = new URL(url);
  const web = protocol === "https:" || protocol === "http:";
  return web && !HERE.test(hostname) ? url : undefined;
}
