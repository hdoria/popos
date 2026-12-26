# The runner (docs/agent-computers.md), in two images made from one file. Node runs its TypeScript as it is: it has
# no packages and no build. Build from the repository's root:
#   docker build --file docker/runner/Dockerfile --target link --tag popos-runner-link .
#   docker build --file docker/runner/Dockerfile --target code --tag popos-runner-code .
# Named by digest, so that a build takes what was proven (test/runner-docker.test.ts).
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base

# Laid out as in the repository, since the files name one another by where they are.
FROM base AS runner
WORKDIR /program
COPY src/runner/*.ts runner/
COPY src/shared/net.ts src/shared/public-address.ts shared/
# Outside the repository nothing else says these are modules.
RUN echo '{"type":"module"}' > package.json && chmod -R a+rX .

# Talks to the server and to the boxes. It never runs an agent's code.
FROM base AS link
RUN groupadd -g 10001 link && useradd -u 10001 -g link -M link
COPY --from=runner /program /opt
WORKDIR /opt/runner
USER link
CMD ["node", "link.ts", "check"]

# Where an agent's code runs. Its program is root so that the code can be another user, who can't reach it.
FROM base AS code
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    ca-certificates curl file fonts-liberation \
    libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-writer-nogui poppler-utils \
    python3 python3-docx python3-matplotlib python3-openpyxl python3-pandas python3-pip python3-pypdf \
    python3-requests python3-xlrd \
    sqlite3 unzip zip \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 10002 code && useradd -u 10002 -g code -d /work -M code \
 && install -d /work /link
COPY --from=runner /program /opt
WORKDIR /opt/runner
CMD ["node", "box.ts"]
