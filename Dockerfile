# The server runs the PostgreSQL chat and serves the renderer. It starts no
# local agent tools, browser or desktop process. Its only children are its own
# readers of links and files (src/server/reader-process.ts) and the programs of
# the subscriptions agents answer through (docs/adr/0012): fetched to /state on
# first use, never carried here, and held by Landlock.
FROM node:24-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build && rm out/main/index.js \
 && chmod a+r package.json && chmod -R a+rX out db/migrations config

# Trixie: its setpriv is the first that can set Landlock's rules.
FROM node:24-trixie-slim
WORKDIR /opt/tucano
COPY --from=build /src/package.json ./
# Server dependencies are bundled by electron-vite. Keep the desktop and build dependencies out.
COPY --from=build /src/out/main ./out/main
COPY --from=build /src/out/renderer ./out/renderer
COPY --from=build /src/db/migrations ./db/migrations
COPY --from=build /src/config ./config
# Separate the installation keys and the log needed to reconcile a restore.
RUN groupadd -g 10001 tucano && useradd -u 10001 -g tucano -m tucano \
 && install -d -m 0700 -o tucano -g tucano /state /revocations
ENV NODE_ENV=production TUCANO_HOST=0.0.0.0 TUCANO_PORT=7337 \
    TUCANO_DATA=/state TUCANO_REVOCATIONS=/revocations
USER tucano
VOLUME ["/state", "/revocations"]
EXPOSE 7337
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:7337/readyz',{method:'HEAD'}).then(r=>process.exit(r.status===204?0:1),()=>process.exit(1))"
CMD ["node", "out/main/server.js"]
