# Branding a server

Every server shows a name, an icon and a pair of accent colors. By default they come from the product. A company can put its own on top with one folder, `BRAND_DIR`, without touching the code, the translations or the data. The decision behind this is [ADR 0003](adr/0003-marca-e-identidade.md).

Two layers, read in this order:

1. **The product**, in `config/product.json`. The name every page says when no company brand is set, the default icons, and the project it builds on.
2. **The company**, in `BRAND_DIR/brand.json` on each server. Name, colors, icon, support contact and legal documents. Fields it leaves out keep the product's value.

## What never changes with the name

The brand only touches what people read. These stay the same whatever the product or the company is called, so a rename installs over the same app and opens the same workspace, signed in, with its paired devices:

- the desktop app's id, folder, executable and link scheme (`popos://`), in `config/identity.json` ([what each one does](desktop-client.md#its-own-identity))
- the server's data folder (`TUCANO_DATA`, `~/.tucano-server`) and its `server.key`
- the session cookie (`tucano`) and the update channel
- the license and the credit to Tucano, which the About card always shows

## Renaming the product

Edit `displayName` (and `shortName`, up to 12 characters) in `config/product.json`:

```json
{
  "displayName": "PopOS",
  "shortName": "PopOS",
  "server": "",
  "icons": {
    "app": "build/icon.png",
    "web": "src/renderer/public/apple-touch-icon.png",
    "favicon": "src/renderer/public/favicon.png"
  },
  "basedOn": { "name": "Tucano", "license": "Apache-2.0", "url": "https://github.com/eduwxyz/tucano" }
}
```

`server` is the address the desktop app opens on, such as `https://popos.example.com`. Empty, the app asks for it. [Other ways to set it](desktop-client.md#the-servers-address).

Then build again (`npm run build`). The messages that name the product take it as a value (`{product}` in `locales/en.json` and `locales/pt.json`), so no translation changes. `L()` fills `{product}` in by itself with the name the page or the server goes by; a caller may still pass its own.

A few messages keep the word Tucano on purpose, and `test/brand-messages.test.ts` lists each one with its reason: the upstream's account, cloud and Store, its feedback and usage data (written by the people who make Tucano), and names other systems show, such as the iPhone app, the GitHub App, the system's permission entries and the wiki's "(Tucano’s version)" files. A new message that names the product uses `{product}`; that test fails on one that doesn't. A server reads the `config/product.json` that sits beside its build, which is why the Docker image ships that folder.

The packaged apps take their shown names from the same file through `config/electron-builder.product.cjs`, which `package.json`'s `build.extends` loads: the macOS display name and permission prompts, and the Linux menu entry. The Windows shortcut keeps its name, since renaming it would leave the old shortcut behind on update.

The icons come from one picture, `config/icon.png` (512 px, pixel art on a dark square): `build/icon.png`, `build/icon.icns` and `build/icons/` put it on a rounded tile with Apple's margins, `build/tray.png` is the drawing alone with nothing around it, and the web's `apple-touch-icon.png` and `favicon.png` are the ones a page shows. Below 64 px the drawing fills the tile.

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

Everything in `BRAND_DIR` is public: it's served before sign-in. On Docker, mount it read-only; [server.md](server.md#a-companys-brand) has the Compose lines.

### Colors, light and dark

The app keeps its light, dark and automatic themes. The brand changes the accent (badges, the focused option, Leve's main button) and the buttons on the side it sets. Where the accent is used as text (links, toasts, the invite's links), the server makes a darker shade of it for the light side and a lighter one for the dark side, just enough to read at 4.5:1 on that side's surfaces; an accent that already reads stays as it is. Tucano's Christmas decoration, which turns the accent red, never comes on in PopOS (`src/shared/holiday.ts`).

A brand's colors dress Paper, the look everyone starts in. Someone who picks [another look](postgres-administration.md#your-display-preferences) sees that look's colors instead, on their own account only. The name and the icon stay the company's in every look.

The icon sits on a light plate on the pairing, no-access and invite pages, so a dark logo stays visible in the dark.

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

# Set TUCANO_DATABASE_URL for a new, empty PostgreSQL database as in docs/server.md.
export BRAND_DIR="$BRAND" TUCANO_DATA="$(mktemp -d)" TUCANO_PORT=7341
export TUCANO_INSTALLATION_ID=brand-example TUCANO_REVOCATIONS="$(mktemp -d)"
node out/main/server.js owner "Example Owner"
node out/main/server.js pair   # Save the browser URL for the next step.
node out/main/server.js
```

Open the browser URL after the server starts. In another terminal, check the public files.

```sh
curl -s http://127.0.0.1:7341/brand.json
curl -s http://127.0.0.1:7341/manifest.webmanifest
```

The tab says Acme Works, and the buttons and the accent follow the colors in light and dark. Open `http://127.0.0.1:7341/?invite=x` in a private window to see the invite page with the same brand.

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
- `productName()` is the brand's name, for text outside the catalogs. Messages get it on their own: `L('ui.people.peopleInThisTucano', …)` says the brand.
- `brandStyle('light' | 'dark')` gives the brand's CSS variables for one side, for a surface drawn apart from the page's root.
- `applyBrand(brand | null)` replaces the brand on the page whole. With `null` it goes back to the product.

On the server, `src/server/brand.ts` loads the brand once. `brand.page` (a `PageBrand`) carries the name, the inline icon and the page CSS for pages the server writes itself: `pageHead(brand.page)` puts them in a `<head>` and `pageMark(brand.page)` draws the icon in the body. `invitePage`, `pairPage`, `usedPage` and `noAccessPage` take it. The page an open session turns into when its access ends (`src/server/web-shim.ts`) uses the page's colors, checks the local icon path and writes the name as text. The server passes the verified name to the separately built core for messages such as access and import errors.

`src/shared/brand.ts` holds the checks and the CSS, shared by both sides. A new brand field starts there, with a test in `test/brand.test.ts`.

## Limits

The web app, its opening and onboarding, and the server pages carry the brand. Some places still say Tucano:

- the messages kept on purpose, above
- the desktop app's menus, dialogs and tray (`src/main/`, the `main.*` messages), and its update messages
- some prompts and tool descriptions that agents read, so an agent may still call the product Tucano in a reply
- the agent Tuca and its toucan art, which belong to the product's look
- the mobile apps (`mobile/`)

Restart the server to apply brand changes. The public brand, icon, theme and manifest load before sign-in. The invitation and pairing pages use the same brand.
