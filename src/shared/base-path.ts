// The folder of the address people open: "/" for a server at the root of its host, "/os/" for one
// behind a proxy that takes the folder off (TUCANO_URL=https://acme.example/os). What the browser
// keeps for this server (its cookie, its web app, its brand's addresses) stays inside the folder, so
// another application at the root of the same host never receives it.

const FOLDER = /^\/(?:[A-Za-z0-9_-]+\/)*$/u;

// Whether an address that isn't http(s) has a folder after its host.
const namesFolder = (address: string): boolean =>
  address
    .replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\//iu, "")
    .replace(/\/+$/u, "")
    .includes("/");

// Always starts and ends with "/". Throws on an address with anything but plain folder names in it:
// it goes into a cookie, a header and a page. Without an http(s) address, the root: "localhost:7337"
// reads as a scheme and a path, and its port is no folder. A folder there ("acme.example/os") throws:
// taken for the root, it would hand the key to whatever else is on the host without a word.
export function basePath(publicUrl: string | undefined): string {
  const url = publicUrl === undefined ? null : URL.parse(publicUrl);
  if (url === null || !/^https?:$/u.test(url.protocol)) {
    if (publicUrl !== undefined && namesFolder(publicUrl)) {
      throw new Error(
        `TUCANO_URL: ${publicUrl} has a folder, and isn't a whole address, with https:// in front`
      );
    }
    return "/";
  }
  const { pathname } = url;
  const folder = `${pathname.replace(/\/+$/u, "")}/`;
  if (!FOLDER.test(folder)) {
    throw new Error(
      `TUCANO_URL: ${pathname} may only have letters, numbers, "-" and "_" in its folders`
    );
  }
  return folder;
}

// The folder of the page at this address, for a link to the same server.
export const folderOf = (pathname: string): string =>
  pathname.slice(0, pathname.lastIndexOf("/") + 1) || "/";
