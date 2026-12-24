import { isBuiltin } from 'node:module'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { parseProduct, PRODUCT } from './src/shared/product'

// Each bundle carries the catalog messages of its own code (locales/, ids grouped by where they
// are used): the window doesn't carry the agents' prompts, the core doesn't carry the window's
// labels. test/i18n.test.ts keeps each file to its own groups.
const catalogPart = (groups: string[]): Plugin => ({
  name: 'tucano-catalog-part',
  enforce: 'pre',
  transform(code, id) {
    if (!/[\\/]locales[\\/][^\\/]+\.json$/.test(id)) return null
    const all = JSON.parse(code) as Record<string, string>
    return { code: JSON.stringify(Object.fromEntries(Object.entries(all).filter(([k]) => groups.includes(k.slice(0, k.indexOf('.')))))), map: null }
  }
})

// The page's first title, before the app runs: the product's name (config/product.json). A server
// puts its own brand's over it (src/server/brand.ts brandIndex).
const productTitle = (): Plugin => ({
  name: 'tucano-product-title',
  transformIndexHtml: (html) => html.replace('%PRODUCT_NAME%', PRODUCT.displayName.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`))
})

// The desktop app of one company opens on its server: POPOS_SERVER=https://popos.example.com npm run build
// (docs/desktop-client.md). An address the app wouldn't connect to stops the build.
const productServer = (server: string | undefined): Plugin => ({
  name: 'popos-product-server',
  enforce: 'pre',
  transform(code, id) {
    if (server === undefined || server === '' || !/[\\/]config[\\/]product\.json$/u.test(id)) {
      return null
    }
    const manifest: unknown = JSON.parse(code)
    return { code: JSON.stringify(parseProduct(typeof manifest === 'object' ? { ...manifest, server } : manifest)), map: null }
  }
})

// The server's image has no node_modules (Dockerfile). A package its entries import at start and that stayed out
// of their bundle keeps it from starting there, and nowhere else.
const serverStandsAlone = (): Plugin => ({
  name: 'tucano-server-stands-alone',
  generateBundle(_options, bundle) {
    const reached = new Set(Object.values(bundle).flatMap((f) => (f.type === 'chunk' && f.isEntry && f.name !== 'index' ? [f.fileName] : [])))
    for (const file of reached) {
      const chunk = bundle[file]
      for (const from of chunk?.type === 'chunk' ? chunk.imports : []) {
        if (bundle[from] !== undefined) {
          reached.add(from)
        } else if (!isBuiltin(from)) {
          this.error(`The server would need ${from} from node_modules, which its image doesn't have (${file})`)
        }
      }
    }
  }
})

export default defineConfig({
  main: {
    plugins: [catalogPart(['core', 'main', 'server', 'shared']), productServer(process.env.POPOS_SERVER), serverStandsAlone()],
    build: {
      // The server's image has no node_modules (Dockerfile): what the server uses goes into its bundle.
      externalizeDeps: { exclude: ['@modelcontextprotocol/sdk', 'jose', 'smol-toml'] },
      rolldownOptions: {
        input: { index: 'src/main/index.ts', server: 'src/server/index.ts', 'read-document': 'src/server/read-document.ts' }
      }
    }
  },
  // Sandboxed preloads must be CommonJS.
  preload: {
    build: {
      rolldownOptions: {
        input: { connect: 'src/preload/connect.ts', server: 'src/preload/server.ts' },
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    plugins: [catalogPart(['ui', 'shared']), react(), productTitle()],
    build: { minify: true }
  }
})
