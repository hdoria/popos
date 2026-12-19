# Branding a server

Every server shows a name, an icon and a pair of accent colors. By default they come from the product. A company can put its own on top with one folder, `BRAND_DIR`, without touching the code, the translations or the data. The decision behind this is [ADR 0003](adr/0003-marca-e-identidade.md).

Two layers, read in this order:

1. **The product**, in `config/product.json`. The name every page says when no company brand is set, the default icons, and the project it builds on.
2. **The company**, in `BRAND_DIR/brand.json` on each server. Name, colors, icon, support contact and legal documents. Fields it leaves out keep the product's value.

## What never changes with the name

The brand only touches what people read. These stay the same whatever the product or the company is called, so a rename installs over the same app and opens the same workspace, signed in, with its paired devices:

- the app id (`dev.tucano.app`), `productName` (`Tucano`), the executable and the artifact names in `package.json`
- the data folders (`TUCANO_DATA`, `~/.tucano-server`), the keychain service and the server's `server.key` and `server-token`
- the session cookie (`tucano`), the link scheme (`tucano://`) and the update channel
- the license and the credit to Tucano, which the About card always shows

## Renaming the product

Edit `displayName` (and `shortName`, up to 12 characters) in `config/product.json`:

```json
{
  "displayName": "PopOS",
  "shortName": "PopOS",
  "icons": {
    "app": "build/icon.png",
    "web": "src/renderer/public/apple-touch-icon.png",
    "favicon": "src/renderer/public/favicon.png"
  },
  "basedOn": { "name": "Tucano", "license": "Apache-2.0", "url": "https://github.com/eduwxyz/tucano" }
}
```

Then build again (`npm run build`). The messages that name the product take it as a value (`{product}` in `locales/en.json` and `locales/pt.json`), so no translation changes. A server reads the `config/product.json` that sits beside its build, which is why the Docker image ships that folder.

The packaged apps take their shown names from the same file through `config/electron-builder.product.cjs`, which `package.json`'s `build.extends` loads: the macOS display name and permission prompts, and the Linux menu entry. The Windows shortcut keeps its name, since renaming it would leave the old shortcut behind on update.

## A company's brand

```
BRAND_DIR/
  brand.json
  art/icon.png        square PNG, 192 to 1024 px, up to 256 KB
  legal/terms.md      plain text or Markdown, up to 64 KB, served as text
  legal/privacy.md
  legal/vendors.md
```

| Field | Rule |
|---|---|
| `name` | Required. Up to 40 characters: letters, digits, spaces and `. , & ' ( ) + ! · _ -`. |
| `shortName` | Up to 12 characters, same rule. Used by the web manifest. |
| `theme.light`, `theme.dark` | Each side takes `accent` with `accentText`, and `button` with `buttonText`, as `#rrggbb`. Text on the accent needs 3:1 contrast, text on a button 4.5:1. A side you leave out keeps the native colors. |
| `icon` | A path inside `art/`, ending in `.png`. |
| `support.url` | An `https` address with no user or password in it. |
| `support.email` | An e-mail address. |
| `legal.terms`, `legal.privacy`, `legal.vendors` | Paths inside `legal/`, ending in `.md` or `.txt`. |

The server checks the whole folder when it starts. An unknown field, a color that isn't `#rrggbb`, an `http:` or `javascript:` link, a file that is a symlink or resolves outside `BRAND_DIR`, an icon that isn't a square PNG or a document that isn't UTF-8 stops it, and the log lists every problem. A server never runs with half a brand.

The CSS and the HTML come from the checked values only. Nothing in `brand.json` is copied into a page as markup or as a rule.

The legal documents are the company's own text. The product doesn't write or check what they say.

## Try it

From a checkout with dependencies installed, build once, then make a brand in a temporary folder:

```sh
npm run build

BRAND=$(mktemp -d)
mkdir -p "$BRAND/art" "$BRAND/legal"
cat > "$BRAND/brand.json" <<'EOF'
{
  "name": "Acme Works",
  "shortName": "Acme",
  "theme": {
    "light": { "accent": "#1f5fbf", "accentText": "#ffffff", "button": "#0b1f3a", "buttonText": "#ffffff" },
    "dark": { "accent": "#7fb2ff", "accentText": "#0b1320", "button": "#e6edf3", "buttonText": "#0b1320" }
  },
  "icon": "art/icon.png",
  "support": { "url": "https://help.acme.example/", "email": "help@acme.example" },
  "legal": { "terms": "legal/terms.md" }
}
EOF
printf '# Terms\n\nPlaceholder for the company text.\n' > "$BRAND/legal/terms.md"
# A 256 px square PNG in one color, made with Node alone.
node -e '
const z=require("zlib"),f=require("fs"),s=256;
const t=[...Array(256)].map((_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0});
const crc=b=>{let c=~0;for(const x of b)c=t[(c^x)&255]^(c>>>8);return(~c)>>>0};
const ch=(y,d)=>{const l=Buffer.alloc(4),r=Buffer.alloc(4),b=Buffer.concat([Buffer.from(y),d]);l.writeUInt32BE(d.length);r.writeUInt32BE(crc(b));return Buffer.concat([l,b,r])};
const h=Buffer.alloc(13);h.writeUInt32BE(s,0);h.writeUInt32BE(s,4);h[8]=8;h[9]=2;
const row=Buffer.concat([Buffer.from([0]),Buffer.alloc(s*3,0x1f)]);
f.writeFileSync(process.argv[1],Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),ch("IHDR",h),ch("IDAT",z.deflateSync(Buffer.concat(Array(s).fill(row)))),ch("IEND",Buffer.alloc(0))]))
' "$BRAND/art/icon.png"

DATA=$(mktemp -d)
BRAND_DIR="$BRAND" TUCANO_DATA="$DATA" TUCANO_PORT=7341 node out/main/server.js
```

In another terminal:

```sh
curl -s http://127.0.0.1:7341/brand.json
curl -s http://127.0.0.1:7341/manifest.webmanifest
TUCANO_DATA="$DATA" TUCANO_PORT=7341 node out/main/server.js link   # open the first line in a browser
```

The tab says Acme Works, the buttons and the accent follow the colors in light and dark, and Settings › Workspace › About lists the support contact, the terms and the credit to Tucano. Open `http://127.0.0.1:7341/?invite=x` in a private window to see the invite page with the same brand.

Stop the server and start it again with another `BRAND_DIR`, or with none, on the same `TUCANO_DATA`. The browser stays signed in, and nothing of Acme Works is left on any page. To see a refusal, set `"url": "http://help.acme.example/"` and start again: the server exits and names the field.

## What the server serves

These answer before sign-in, since an invite and a pairing page need them:

| Address | What |
|---|---|
| `/brand.json` | The public brand: `name`, `shortName`, `custom`, `theme`, `icon`, `support`, `legal`, `product`. |
| `/brand.css` | The app's CSS variables for the brand, empty for the native theme. |
| `/brand/icon.png` | The company's icon, or the product's. |
| `/brand/legal/terms`, `/privacy`, `/vendors` | The documents, as plain text in a sandbox. |
| `/manifest.webmanifest` | The web app manifest with the brand's name, icon and light accent. |

The app's own page (`/`) gets the brand's name in its title, its icon, a link to the manifest, the theme's rules and a copy of `/brand.json` that the app reads before it draws.

## For developers

In React, `src/renderer/src/brand.ts` is the one place to read the brand:

- `useBrand()` gives the whole brand and redraws when it changes.
- `productName()` is the name to pass to a message: `L('ui.app.loadingYourTucano', { product: productName() })`.
- `brandStyle('light' | 'dark')` gives the brand's CSS variables for one side, for a surface drawn apart from the page's root.
- `applyBrand(brand | null)` replaces the brand on the page whole. With `null` it goes back to the product.

On the server, `src/server/brand.ts` loads the brand once. `brand.page` (a `PageBrand`) carries the name, the inline icon and the page CSS for pages the server writes itself, and `pageHead(brand.page)` puts them in a `<head>`. `invitePage`, `pairPage`, `usedPage` and `noAccessPage` take it.

`src/shared/brand.ts` holds the checks and the CSS, shared by both sides. A new brand field starts there, with a test in `test/brand.test.ts`.

## Limits

The web and the server pages carry the brand. Some places still say Tucano:

- the desktop app's menus, dialogs, tray and update messages (`src/main/`, the `ui.update.*` messages)
- messages inside the app that mention Tucano as the product, such as the invite text a person copies to share, the onboarding and the connector guides
- the agent Tuca and its toucan art, which belong to the product's look
- the mobile apps (`mobile/`)

Telling the server about a brand takes a restart. A server with PostgreSQL configured answers every request with 503 for now, brand addresses included.
