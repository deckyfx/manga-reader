# The server as a container: the same single executable `bun run build` makes, on a slim Debian with nothing else.
#
#   docker compose up -d --build                                from the repository root (compose.yaml)
#   docker build --platform linux/amd64 -t manga-reader server  just the image
#
# A release is published as deckyfx/manga-reader:<version> and :latest (.github/workflows/server.yml), built with
# --build-arg SERVER_VERSION=<version> so the executable reports the tag's version, and REVISION=<commit> for the label.
#
# The executable carries its code, client and fonts; its lib/ carries the shared libraries onnxruntime and sharp
# open. Models are downloaded on first start into /app/data, which is a volume — so they are fetched once, not on
# every rebuild. linux/amd64 only, hence the --platform: the build only knows where those libraries live on x64
# (see NATIVE_LIBS in build.ts), and on another architecture it would make a binary without them.

# Only runs `bun install`: `bun run build` then uses the `bun` devDependency. Raise them together (CLAUDE.md)
ARG BUN_VERSION=1.4.5

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /src
# The lockfile first, so a change to the code doesn't throw away the installed packages' layer
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
# Empty means package.json's version; a release passes the tag's (build.ts refuses anything not shaped like 1.2.3)
ARG SERVER_VERSION=""
# The commit, which the executable reports on its About page: there is no .git in this folder for build.ts to ask
ARG REVISION=""
# Embeds the migrations, type-checks, then compiles to dist/app with its libraries in dist/lib
RUN bun run build ${SERVER_VERSION:+"--version=$SERVER_VERSION"} ${REVISION:+"--revision=$REVISION"}

# Trixie, like the Bun image the executable was built on, so the two agree about glibc
FROM debian:trixie-slim
# libstdc++6 because libonnxruntime and libvips-cpp link against it (the slim image has it only for apt's sake);
# ca-certificates for the model downloads (Hugging Face) and the remote translators; curl for the health check. The
# rest are for the language model, should somebody choose it: llama.cpp is downloaded like a model, but it links
# against libgomp and libssl, and its build is a Vulkan one, which needs the Vulkan loader (libvulkan1) and Mesa's
# drivers (mesa-vulkan-drivers: AMD's RADV, Intel's ANV and more, about 100 MB) to find a GPU. It finds one only when
# the container is given /dev/dri (compose.yaml says how); without it llama.cpp lists no device and runs on the
# processor exactly as before, slowly
RUN apt-get update \
  && apt-get install -y --no-install-recommends libstdc++6 ca-certificates curl libgomp1 libssl3t64 libvulkan1 mesa-vulkan-drivers \
  && rm -rf /var/lib/apt/lists/*

# Not root. 1000 is the usual first user on a Linux desktop, so a bind-mounted data folder stays theirs. That folder
# must exist and be writable by uid 1000 before the first start: one Docker creates on its own belongs to root
RUN useradd --uid 1000 --user-group --no-create-home --home-dir /app app

# The working directory is where the server's relative paths start: DATA_DIR defaults to ./data, so an existing
# .env written for a run from source (DATABASE_URL=./data/ocr.db, ./data/models/…) means the same thing in here
WORKDIR /app
COPY --from=build /src/dist/app ./app
COPY --from=build /src/dist/lib ./lib
RUN mkdir data && chown app:app data
USER app

# MANGA_READER_IN_CONTAINER tells the first-run setup that only /app/data outlives the container, so it writes its
# settings to data/settings.env rather than a .env in /app (src/setup/settings-file.ts)
# MESA_SHADER_CACHE_DIR keeps the GPU's compiled shaders in the volume (the home folder isn't writable), so a language
# model on a GPU doesn't compile them again at every start
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3579 MANGA_READER_IN_CONTAINER=1 MESA_SHADER_CACHE_DIR=/app/data/cache/mesa
EXPOSE 3579
VOLUME ["/app/data"]

# The server listens once its models are loaded, and a first start downloads them (a few GB with everything
# enabled) — hence the long grace period. Answering is not enough: OCR, the built-in translator or the text detector
# failing to load leaves the server listening with "starting" for ever, so only "ready" (or "degraded", which is the
# dictionary alone) counts. The inpainter and bubble detector are optional: their failures are warnings, not this.
# /health answers anyone, so the check needs no key.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=20m --start-interval=10s \
  CMD curl -fsS "http://127.0.0.1:${PORT}/health" | grep -Eq '"status":"(ready|degraded)"' || exit 1

# Read by registries and `docker inspect`. Version and revision come from the release; a local build has neither.
# Last, so a new version or commit costs no more than this layer: a RUN after an ARG is rebuilt when its value changes
ARG SERVER_VERSION=""
ARG REVISION=""
LABEL org.opencontainers.image.title="manga-reader" \
  org.opencontainers.image.description="Manga Reader server: OCR, translation, page pipeline, Studio and reader" \
  org.opencontainers.image.source="https://github.com/deckyfx/manga-reader" \
  org.opencontainers.image.licenses="MPL-2.0" \
  org.opencontainers.image.version="${SERVER_VERSION}" \
  org.opencontainers.image.revision="${REVISION}"

ENTRYPOINT ["/app/app"]
