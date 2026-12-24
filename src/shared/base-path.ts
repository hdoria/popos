// The folder of the address people open: "/" for a server at the root of its host, "/os/" for one
// behind a proxy that takes the folder off (TUCANO_URL=https://acme.example/os). What the browser
// keeps for this server (its cookie, its web app, its brand's addresses) stays inside the folder, so
// another application at the root of the same host never receives it.

const FOLDER = /^\/(?:[A-Za-z0-9_-]+\/)*$/u;

// Always starts and ends with "/". Throws on an address with anything but plain folder names in it:
// it goes into a cookie, a header and a page. Without an address, the root.
export function basePath(publicUrl: string | undefined): string {
  if (publicUrl === undefined || !URL.canParse(publicUrl)) {
    return "/";
  }
  const { pathname } = new URL(publicUrl);
  const folder = pathname.endsWith("/") ? pathname : `${pathname}/`;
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
