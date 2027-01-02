# Running and building the server

The full reference for the server: running it from the binary or Docker, every setting, the models, the
translators, how the extension talks to it, building it, and releasing it. The [README](../README.md) is the short
version for people who just want to use it.

## Getting started

The server is the part that does the work: OCR, translation, the library, the Studio and the reader. Run it one of two
ways; the first start asks a few questions, then downloads the models it needs.

**The binary** (x86-64 Linux). Download `manga-reader-ubuntu64.tar.gz` from the
[latest release](https://github.com/deckyfx/manga-reader/releases), unpack it and start it; it keeps its settings
(`.env`) in the folder you start it from, and its data in `data/` there:

```bash
tar -xzf manga-reader-ubuntu64.tar.gz
cd manga-reader-ubuntu64
./app
```

In a terminal, its first question is where to answer the rest: **here**, or **in a browser**. Here, it asks the
settings and the admin account in the terminal. In a browser, it prints a link and a **setup key**; open the link
(on the same machine, `http://localhost:3579`), and the page takes the key, the admin account and the settings.
To set it up from another device, start it with `HOST=0.0.0.0`: it then prints a link for each of the machine's network
addresses, each carrying the key. With `SOCKET_PATH` set, the page is on that socket, as the server will be: open it
through the proxy that serves the socket.
Started without a terminal (by systemd, say), it goes straight to the browser page and prints the link and key to its
output, and waits there until somebody answers. For a scripted or headless install that should start straight away,
set `MANGA_READER_SETUP=skip`: it then starts on its defaults and whatever the environment sets, and the admin account
is made at `/setup`, with the setup key it prints to its log (and writes to `data/setup-key`).

**Docker.** From a clone of this repository:

```bash
docker compose up -d
docker compose logs -f server      # the setup key and link, then the model downloads
```

Open `http://localhost:3579` and paste the setup key from the log (the link it prints carries it). The setup is five
steps: the admin account, the OCR reader, the translator (with a DeepL key, a Sugoi address or a language-model server,
each optional), the models to download and the sound-effect level, then a review. Your choices are kept in the
database, where Settings changes them later; the port and who can reach it stay compose's to decide
(`MANGA_READER_PORT`, `MANGA_READER_BIND`).

**After the setup** the server starts by itself, and the page moves on to the sign-in page once it answers, which on the
first start is after the models have downloaded (several minutes; the log shows them). Sign in with the admin account
you just made. **Settings** (`/settings`) changes everything the setup asked while the server runs: the translator and
its keys and addresses, the OCR reader, which models are switched on. Your account page (`/user`) makes the API key the
extension and the desktop app need.

**Keep the setup key to yourself.** Until the setup is done, it is the only thing between whoever can reach the server
and its admin account. It is printed at start and written to `setup-key` in the data folder (`data/setup-key`,
readable by the server's account alone) for when the log has rotated; every start makes a new one while the setup is
pending, and the file is removed once the admin exists. A server reachable from the network (`HOST=0.0.0.0`, or
`MANGA_READER_BIND=0.0.0.0`) is exposed for as long as it waits there, so finish the setup promptly, or set it up on
loopback first.

## Project Structure

```
server/        Self-hosted server: OCR, translation, page pipeline, Studio (Bun + Elysia + ONNX)
extension/     Browser extension (TypeScript + Bun)
desktop/       Desktop companion app (Avalonia / C#)
docs/          Studio, library and reader plan
tools/         sugoi/: a Sugoi translation server in a container, for the server to use
MangaReader.slnx    .NET solution for the desktop app
```

## Extension Setup

### Requirements

- [Bun](https://bun.sh) v1.2+
- Chrome / Edge / Firefox (MV3)

### Build

```bash
cd extension
bun install
bun run build        # production — bumps patch version, outputs to dist/
bun run build:dev    # dev — skips version bump / archive
```

Load the extension in Chrome: `chrome://extensions` → **Load unpacked** → select `extension/dist/`

### Tesseract Engine (default)

No server needed. Language data is downloaded on first use from `tessdata.projectnaptha.com`.

Supported languages include Japanese (`jpn`), Japanese vertical (`jpn_vert`), English (`eng`), Chinese Simplified/Traditional, Korean, and more — selectable in the settings page.

### Self-hosted Server Engine

Requires the Bun server running locally. On first run it downloads the ONNX models it needs (OCR, translation, text detection, inpainting, bubble detection) and the Jitendex dictionary.

```bash
cd server
bun install
bun run dev
```

Default address: `http://localhost:3579` — reader at `/read`, library management at `/manage`, Studio at `/studio`, your account at `/user`, server settings at `/settings` (an admin also manages accounts, sessions and sign-in there). Every page asks you to sign in first.

### Where settings live

Two kinds, kept apart:

- **What the server needs before it starts**, in the environment or `server/.env` (or `data/settings.env`, which the
  setup writes in a container): `PORT`, `HOST`, `SOCKET_PATH`, `DATA_DIR`, `DATABASE_URL`, `TRUST_PROXY`,
  `WEBAUTHN_*`, `SECRET_KEY`, the folders (`*_MODELS_DIR`, `FONTS_DIR`, …), and an expert's overrides of where a model
  comes from (`*_MODEL_REPO`, `*_MODEL_REVISION`, `*_MODEL_FILES`, `HF_ENDPOINT`). [`.env.example`](../server/.env.example)
  lists them.
- **Everything else**, in **Settings**, kept in the database and changed by an admin while the server runs, with no
  restart: the translator, the DeepL key, the Sugoi address, a language-model server (address, model, key) or the
  model the server runs itself, time limits, the OCR reader, which models are switched on, how long a model stays in
  memory, and the sound-effect level. The setup asks them first. Keys are sealed in the database with
  `data/secret.key`, and never shown again in full. These are not read from the environment any more: a line for one
  left in `.env` or `settings.env` by an older version is ignored, and `--doctor` points it out.

**First run**: with no settings file, no database and no `DATABASE_URL`, the server sets itself up before it starts
(see [Getting started](#getting-started)): the settings and one admin account, in the terminal or in a browser with
the setup key it prints. A server that has settings but no account yet (an older install) offers `/setup` instead,
which asks for the setup key it logged at start (also in `data/setup-key`); that page closes itself as soon as an
account exists. Everything needs an account, reading included: a guest is sent to sign in from every page, and an admin decides in Settings → Authentication whether other people may register themselves.

The server binds to `127.0.0.1` by default. Set `HOST=0.0.0.0` to reach it from other devices. Plain http is fine for development, but it sends passwords and session cookies across the network in clear, so put TLS in front of any real deployment (and set `TRUST_PROXY`). Passkeys only work on `localhost` or over https.

`data/secret.key` appears on first start and encrypts the authenticator secrets. Back it up with the database: without it, enrolled authenticator apps stop working and have to be set up again.

Account pictures are kept in `data/avatars/` (256 and 64 pixel WebP files named after the account), beside `data/covers/` and the page folders, so a backup of the data folder carries them. An account's own page sets its display name, email and picture; the email is shown on that page and to admins in the account list, and nothing signs in with it or sends to it. An admin can take a picture down from Settings → Accounts, and deleting an account removes its picture.

### Choosing a reader

**Settings → Models** chooses what turns a crop into text. A reader whose model isn't here yet is downloaded first,
while the one before goes on reading; once it is in, it reads every crop from then on, the rest of a page being read
included. If your `.env` sets
`OCR_MODEL_REPO`, `OCR_MODEL_FILES` or `OCR_MODELS_DIR` (an expert's override), they replace the chosen reader's files
and have to be files of that reader; `--doctor` warns when they aren't.

| Reader | Languages | Download | Notes |
|---|---|---|---|
| `hayai` | Japanese, Chinese, Korean, English | 199 MB | [Hayai OCR](https://huggingface.co/JustANormalTinkerer/hayai-ocr-v2.7-supernova) v2.7, 158M parameters, in [this conversion](https://huggingface.co/artsaraiva/hayai-ocr-v2.7-onnx). Scores higher on the published Japanese benchmarks and reads a crop in about 70% of Baberu's time on a processor, for some 130 MB more memory. Sometimes writes a small kana large (`ねえ` for `ねぇ`), and writes half-width punctuation (`!?...`). Reads Latin letters and the punctuation of code that CharSpot drops. |
| `baberu` | Japanese, Chinese, English | 122 MB | [Baberu OCR](https://huggingface.co/genshiai-daichi/baberu-ocr) v1.2, 115M parameters. Writes full-width punctuation (`！？．．．`). |
| `charspot` (default) | Japanese | 193 MB | [CharSpot](https://huggingface.co/muscgab/manga-ocr-charspot-v2-base) v2-base, 47M parameters. Finds each character and the order they are read in rather than writing the text, so a crop is one pass of one graph: about 20 ms a crop on a 16-thread processor, with some 380 MB in memory. Its author's benchmark scores it above Hayai (96.7% of boxes exact on JMangaBench_Read, against 96.2%), though the author wrote the benchmark too. Writes half-width `!?`. The server downloads `model_fast.onnx`, which reads a reduced crop first and the whole one only when unsure: faster on a processor than `model.onnx`, and no less exact. |
| `manga-ocr` | Japanese | 461 MB | [Manga-OCR](https://huggingface.co/mayocream/manga-ocr-onnx), the older, widely used model. |

CharSpot is the default since January 2027, in place of Hayai: on 1,079 crops of real pages the two read differently,
beyond the style of their punctuation, on 146, and judged by eye CharSpot was right on 91 of them and Hayai on 33. Hayai
loops and drops lines on long passages and reads パ as バ; CharSpot drops Latin letters and the punctuation of code
(`f文` for `if文`). CharSpot also reads a crop in about 29 ms, against about 95 ms for Hayai.

**Upgrading from a version where Hayai was the default:** a server whose Settings never named a reader (it was left on
the default) reads with CharSpot after the upgrade, and downloads it (about 193 MB) at its next start; reading waits
for it, as it does for any model a start downloads (Hayai doesn't stand in meanwhile: only a reader changed in Settings
while the server runs is covered by the one before). To keep Hayai, choose it in Settings → Models before upgrading, or
after, where it takes over at once since its files are there. A server whose Settings name a reader keeps it.

Each reader's files can be removed from the same list once it isn't the one chosen ("Remove files", admins only):
its folder under `data/models/` is deleted, and choosing it again downloads it again. Nothing is removed while a reader
is being downloaded or made ready, and neither the reader chosen nor the one still reading until the chosen one is in.

`bun run ocr:compare <folder of crops>` reads the same pictures with each engine you have and times them;
`ENGINES=hayai,charspot bun run ocr:compare <folder>` compares only those.

### Which version of a model

The default models are pinned to the version this server was checked with, so two installs read a page the same way.
Switching a model on in **Settings → Models** downloads it the same way; switching one off lets it go from memory.
When an update of the server raises a pin, the next start moves an existing install to it: what changed is downloaded
beside the old files, checked against the hashes Hugging Face publishes, and swapped in as a set. Without a network, or
when a download fails, the old files stay and the log says so. `--doctor` shows which version each model is at.

| Variable in `server/.env` | What it does |
|---|---|
| `OCR_MODEL_REVISION`, `TRANSLATE_MODEL_REVISION`, `INPAINT_MODEL_REVISION`, `BUBBLE_MODEL_REVISION` | Another commit, tag or branch of that model's repo. With Baberu chosen, `OCR_MODEL_REVISION=v1.0` keeps it where it was before v1.2. |
| `TEXT_SEG_MODEL_URL`, `TEXT_SEG_MODEL_SHA256` | The text detector's address, and the hash it must have. |
| `HF_ENDPOINT` | A Hugging Face mirror. |

A repo of your own (`OCR_MODEL_REPO` and so on) follows `main` when it is first fetched, unless you name a revision, and
is never replaced afterwards; nor are files you put in a model folder yourself.

### Choosing a translator

Four engines, picked in **Settings → Translation** by an admin and remembered across restarts. The picker says, for
each, whether it can be chosen now and what it still needs; **Test** beside a key or an address asks that server
whether it answers, without translating anything (DeepL's usage, which spends no characters; Sugoi's `/health`; a
language-model server's `/models`, and for an Ollama its version, the model and its context window: see
[Using Ollama](#using-ollama)).

| | needs | notes |
|---|---|---|
| built-in | nothing | Opus-MT, downloaded on first run. Always available. |
| DeepL | a DeepL API key, in Settings | Fastest to set up, best general prose. |
| Sugoi | a Sugoi server's address, in Settings — see [`tools/sugoi/`](../tools/sugoi/) | Self-hosted, tuned for Japanese fiction. **Research use only**, see its README. |
| language model | a download of about 6 GB, and about 7 GB of memory while it works | Keeps to the story so far, and nothing leaves your machine. Slow: 15–30 seconds a page on a laptop's built-in GPU. |

The **language model** (Index-Translate 9B, run by llama.cpp) translates a page after reading the ones before it, with the
English they ended up with: a name you correct on page 3 is kept on page 4. An admin picks one from the server's
catalogue and downloads it in **Settings → Translation**, then chooses the engine; `auto` never does. It is started by
the first page that needs it and gives its memory back after ten minutes without one (a time limit there). A
language-model server of its own — an address, a model name and a key, at any OpenAI-compatible address such as
Ollama's — is the alternative, and then nothing is downloaded. Choosing another model, or another address, lets the
running one go; the next page starts what was chosen. The resource monitor counts it as a figure of its own ("Language
model"), since its process holds far more memory than the server's.

`auto` takes the best of the others. A page's blocks are translated in **one request** rather than one each, which
on a nine-bubble page cut translation from about four seconds to under one; a translator having a bad moment (a 429,
or a container still loading) is waited out and tried again, while an answer that makes no sense is not.

Whichever is chosen, the extension and the desktop app use it: they ask whether to translate, not how.

#### Using Ollama

Models that think before answering (Qwen 3.5 and others) are asked not to when translating (`reasoning_effort: "none"`, sent to Ollama only): otherwise the reasoning uses up the answer's tokens and the page comes back empty. Measured on a Mac mini M4 with Ollama 0.40.25 and `qwen3.5-uncensored:9b`: 25 s of thinking and an empty answer with it, 2 s and a whole answer without.

[Ollama](https://ollama.com) on another machine (a Mac mini, say) can be the language-model server. What it needs:

- **The address, with `/v1`**: `http://<that machine>:11434/v1` in *A language-model server of its own instead*, under
  the language model in **Settings → Translation**. No key, unless a proxy in front of it asks for one.
- **To be reachable from here**: Ollama listens on `127.0.0.1` alone unless `OLLAMA_HOST=0.0.0.0:11434` is set for
  `ollama serve`. Run as the macOS app (or a Homebrew service), set it with `launchctl setenv OLLAMA_HOST 0.0.0.0:11434`
  and restart Ollama (`brew services restart ollama`); a value set so lasts until the Mac restarts.
- **A context window of at least 16,384 tokens**: a page is sent with the pages before it, the rules and the series'
  notes, budgeted for 16,384. Ollama's own default is 4,096 on a machine with under 24 GiB of GPU memory, the OpenAI
  endpoint used here can't ask for more, and a longer prompt is cut from its *start* without a word — the rules and the
  series' notes go first. Set `OLLAMA_CONTEXT_LENGTH=16384` for `ollama serve` (by `launchctl setenv` as above, then
  restart it), or give the model `PARAMETER num_ctx 16384` in a Modelfile (`FROM qwen3:8b` and that line, then
  `ollama create qwen3-16k -f Modelfile`, and name `qwen3-16k` in Settings). `ollama ps` shows the window of a loaded
  model in its CONTEXT column.
- **A model pulled there** (`ollama pull <name>`), named in *Model to ask for* as `ollama list` shows it (`qwen3:8b`;
  a name without a tag means `:latest`). Once the address is saved, the field offers the models pulled there.

**Test** beside the address recognises an Ollama (its `/api/version`) and says its version, whether the model named is
pulled, and the context window it will get: the model's own `num_ctx` if its Modelfile sets one, else the window it is
loaded with now (`/api/ps`). Before the model is loaded and without a `num_ctx` of its own, the window is whatever
`ollama serve` was started with, which its API doesn't say; Test then says so, rather than guess, and a page translated
loads the model so the next Test can see it. A window under 16,384, or a model trained for less, is warned about.

**Memory**: the model, and the memory its context window takes (about 2 GB more at 16,384 for an 8B model), have to fit
in what the machine lets its GPU use — on a Mac, roughly two thirds to three quarters of its memory. 16 GB holds an 8B
model at Q4 (about 5 GB) with room; a 14B at Q4 (about 9 GB, with its window) is tight and may spill onto the processor,
which is much slower.

### Connecting the extension

1. In the server's UI, open `/user` → **API keys** and create one. It is shown once.
2. In extension settings, choose the **Remote Server** tab, enter the server URL and paste the key.
3. Click **Test Connection** — it reports whether the server is up *and* whether the key was accepted, naming the account it belongs to. Then save.

The extension names itself in every request to the server (`X-Client: extension/0.2.1`). Test Connection, and the
popup whenever it opens in server mode, read the server's `/health` and make two separate checks:

- **The API.** The server publishes the version of its API (`api`), which is raised only for a breaking change, and
  the extension compares it with the one it speaks. Release versions are not compared: a newer server or extension
  with the same API gets no notice. A server with no `api` (from before this check) or a lower one is older than
  the extension: update the server for everything it offers. A higher one is newer, and the extension may be missing
  things until it updates.
- **The oldest extension the server serves** (`min_client.extension`). An extension below it is told to update, and
  the server answers its every other request with 426. The extension shows the server's reason and how to update
  where the request was made: Test Connection, a region scan's result or its translation, Explain, Translate
  image's panel (the upload and its progress), and chapter import or a new series in the popup (including an import
  whose pages went in but whose translation run was refused, which says both). Two background
  requests only log it to the page's console: the watch that swaps in a newer revision of an already translated
  image, and the download of that revision. The watch stops rather than retrying.

Region scan never asks the server when both reading and translating are set to "This browser", so it keeps working
either way. With translation set to the server, the text read in the browser goes there, and a refused extension
gets the update message instead of a translation.

For a plain-`http` address that isn't on this machine (a LAN server, say), the extension withholds the key, and Test Connection refuses, until you tick **Send the key over plain http anyway**: anyone on that network could read the key.

Without a key the server refuses OCR, translation and page jobs. The desktop app takes the same key in its settings,
withholds it from a plain-http address that isn't this machine under the same tick-box, and follows no redirects —
a server that answers 302 would otherwise carry the key to wherever it points.

To build an executable: `bun run build`. It writes `server/dist/app` and copies the shared libraries its native
parts need into `server/dist/lib/`, which the binary loads itself at startup — so `./dist/app` runs as it is, with
`lib/` kept beside it. It reads the `.env` of whatever directory you start it from, so `bun run start` from
`server/` behaves like the dev server, models and database included.

On a first start (no settings file, no database, no `DATABASE_URL`) it asks a few questions — port, whether the
network may reach it, which reader and translator, whether to translate whole pages, and the admin account — in the
terminal or on a browser page guarded by a setup key, writes the settings, and carries on. Unattended it opens the
browser page straight away and prints its link and key, so a service manager can start it; `MANGA_READER_SETUP=skip`
skips the setup instead, for a scripted install. An install that has
anything already starts as it always did. Questions the environment already answers (`PORT`, `HOST`) are left out.

Settings are read from the environment first, then the `.env` in the directory it was started from, then
`DATA_DIR/settings.env` (where the setup writes in the container, whose `/app` isn't kept): a setting in a stronger
place wins over the same one in a weaker. The environment wins because it is what was set for this run or pinned by a
deployment; `.env` over `settings.env` because it is the file people edit by hand. `--setup` asks again,
`--doctor` reports what this machine can and cannot run (libraries, models, fonts, folders) and exits non-zero if
something would stop the server. `--licenses` prints the licences of the other fonts inside the executable (Dela Gothic One's symbols,
Comic Neue, a lettering family with lower case whose Bold also draws the braces and caret Anime Ace lacks, and Noto
Sans JP, cut down, for Japanese left in a bubble).

`bun run build --archive` also writes `dist/manga-reader-<target>.tar.gz` — the binary and its libraries, ready to hand
to CI or to a machine. `--target=` picks one of `ubuntu64` (the default), `linux-arm64`, `macos-arm64`,
`macos-x64` or `windows64`; the JavaScript cross-compiles, but the native libraries come from the machine doing the
building, so a build for another platform lands in its own folder and says what is missing.

A build for the machine doing the building is compiled to machine code ahead of time (Bun's `aot`) and trimmed of the
Bun and Node APIs the server never calls (`trim`): measured on a Linux x64 build it starts in about 10 ms instead of
60. `aot` can't cross-compile, so a build for another target is only trimmed. Both are experimental in Bun 1.5;
`--no-aot` and `--no-trim` build without them, should one of them get something wrong. Under either, the binary still
reads `.env` (it is asked to: `aot` would otherwise leave it unread) and never reads a `bunfig.toml`.

The models are not inside the binary; they are downloaded on first run into `DATA_DIR`.

### Signing in with an OpenID Connect provider

Besides a password, the sign-in screen can offer a button that signs in at an OpenID Connect provider: Pocket ID,
Authelia, Keycloak, Authentik, Google. Any provider works that publishes `/.well-known/openid-configuration` and
accepts one of the ways the server proves its client:
- the client secret in an `Authorization: Basic` header (`client_secret_basic`, the default);
- the secret in the token request (`client_secret_post`, when the provider lists only that);
- no secret, for a public client (`none`, PKCE alone).

A provider that needs a signed client assertion (`private_key_jwt`) isn't supported. Sign-in with a provider is off
until an admin sets it up.

1. **At the provider**, create a client (an "OIDC client" in Pocket ID). Its callback, or redirect, URL is the
   address you reach the server at, followed by `/auth/api/oidc/callback`: for `https://manga.example.com`, that
   is `https://manga.example.com/auth/api/oidc/callback`. Settings → Authentication shows it for the address you have
   it open at. Each address people use needs its own registered, since the provider sends them back to the one they
   started from. PKCE is always used, so a public client (no secret) works too.
   - **Pocket ID:** a new client lets nobody in until you choose **Unrestrict** under *Allowed User Groups* (or
     allow your groups). Otherwise the sign-in ends at Pocket ID with "You're not allowed to access this service".
2. **In Settings → Authentication**, fill in the sign-in provider's form, then **Save** once:
   - the issuer, exactly as the provider names itself (`https://id.example.com`; https, or http to this machine only);
   - the client ID;
   - the client secret (leave it empty for a public client);
   - the button text (default "Login with OIDC").

   The form is saved in one request, so a secret always goes with the issuer it was typed for. Test uses the saved
   settings, so it waits for a Save. Saving another issuer without a new secret forgets the old one, so a secret is
   never sent to a provider it wasn't made for: the form says so, and the new provider's secret goes in the same Save.
3. Press **Test**. It signs you in at the provider with the saved settings and comes back. Then switch on **Offer
   the provider on the sign-in screen**, and Save. The button appears only while it is switched on *and* a test with exactly
   these settings has worked. Changing the issuer, the client ID or the secret takes it away until the next test,
   even when you change it back.
4. **Each account links its identity once:** `/user` → **Security**, **Link account** on the OIDC card, then the password. From
   then on the button signs that account in.
   - An identity is matched by the provider's issuer and its `sub` only, never by email, so an unlinked identity
     signs nobody in. Nothing creates an account through the provider.
   - Signing in through the provider asks for no second factor, since the provider did the signing in.
5. **Optionally, sign in with the provider only:** switch on **Sign in with the provider only** and Save. No account
   signs in with its password from then on, admins included; the sign-in screen shows the provider's button alone.
   - It switches on only while the provider works and your own identity is linked, so you can always sign in to
     switch it off. Other accounts aren't checked: somebody who hasn't linked yet needs it switched off for a while,
     signs in with their password, and links.
   - Switching the provider off, or changing its issuer, client ID or secret, switches this off too: passwords work
     again, and you switch it on again once the provider is back and tested.
   - If the provider is down and nobody can sign in, stop the server and run `./app --allow-passwords` (in the
     container: `docker compose run --rm server --allow-passwords`), then start it again.

The flow runs on the server. The PKCE verifier, the nonce and the state are kept there, and the flow is bound to the
browser that started it by a short-lived cookie (HttpOnly, SameSite=Lax, Secure only over https), so plain http on a
home network works. The ID token's signature is checked against the provider's published keys.

### Running it in Docker

Each release is published as an image, [`deckyfx/manga-reader`](https://hub.docker.com/r/deckyfx/manga-reader) on
Docker Hub (`:latest` and `:<version>`, x86-64): the same executable, built by [`server/Dockerfile`](../server/Dockerfile)
on a slim Debian. On its own:

```bash
docker run -d --name manga-reader --restart unless-stopped -p 127.0.0.1:3579:3579 \
  -v manga-reader-data:/app/data deckyfx/manga-reader:latest
```

`manga-reader-data` is a named volume, which Docker creates owned by the image's user (uid 1000). To keep the data in
a folder instead, it has to be writable by uid 1000, whoever you are on the host:
`mkdir -p manga-reader-data && sudo chown 1000:1000 manga-reader-data`, then `-v "$PWD/manga-reader-data:/app/data"`.

Settings go in as `-e NAME=value`, or `--env-file` with a file that leaves `HOST`, `PORT` and `DATA_DIR` alone: the
image's own are right for it (every interface, 3579, `/app/data`), and a `HOST=127.0.0.1` written for a run from
source would leave the server unreachable from outside its container. Or with [`compose.yaml`](../compose.yaml), from the repository root, which takes care of that:

```bash
docker compose up -d                # the published image, on http://localhost:3579
docker compose logs -f server       # a first start downloads the models before it listens
docker compose pull && docker compose up -d   # moved to the newest release
docker compose up -d --build        # built here from ./server instead, for a change to the code
docker compose up -d --pull never   # the build made last, never the published image
```

`MANGA_READER_TAG=1.2.3` keeps it at a release rather than the newest. A `--build` is tagged with the published name.
Whether a plain `docker compose up -d` then keeps it or pulls the published `latest` over it depends on the Compose
version, and `docker compose pull` (or `up --pull always`) always replaces it: after a local build, run it with
`docker compose up -d --pull never`.
Releases are published on Docker Hub as `deckyfx/manga-reader:<version>` and `:latest` (0.1.0 is the first).

It reads `server/.env`, the file a run from source uses, so one set of settings describes both; whatever should
differ only in the container goes in `.env.docker` at the repository root, which is read second and wins. `HOST`,
`PORT`, `NODE_ENV`, `DATA_DIR` and `SOCKET_PATH` (cleared, so it listens on TCP) are fixed by the compose file; any other path in those files should stay relative and
under `./data`, as `.env.example`'s are, or what is written there is lost with the container. `.env` never enters the image — `server/.dockerignore` keeps it,
and its DeepL key, out of the build.

| Variable (shell or root `.env`) | Default | What it does |
|---|---|---|
| `MANGA_READER_DATA` | `manga-reader-data` (a volume) | Where the database, pages, logs, secret key and models live. `./server/data` reuses what a run from source has filled — stop that run first. A folder must exist and be writable by uid 1000 beforehand (`mkdir -p` it yourself): one Docker creates for you belongs to root. |
| `MANGA_READER_PORT` | `3579` | The port on the host. Anything else also needs `WEBAUTHN_ORIGIN` to match, for passkeys. |
| `MANGA_READER_BIND` | `127.0.0.1` | `0.0.0.0` opens it to the network, with the same caveat as `HOST` above. |
| `MANGA_READER_TAG` | `latest` | Which published release to run, e.g. `1.2.3`. |

The container runs as uid 1000, so a bind-mounted folder stays yours. Its health check passes only once `/health`
says `ready` (or `degraded`, the dictionary alone): OCR, the built-in translator or the text detector failing to load
leaves the server answering but not working, and that should not look healthy. The inpainter and the bubble detector
are optional — if they fail, the server warns in its log and stays healthy without them.

A [Sugoi](../tools/sugoi/) translator can run beside it: it is commented out in `compose.yaml`. In this order:

1. Uncomment its block, the `sugoi-models` volume and the server's `depends_on` (so the server waits while Sugoi's
   first start downloads its model).
2. `docker compose build sugoi`, then `docker compose up -d`, which starts Sugoi and makes the server again with its
   new `depends_on`.
3. In **Settings → Translation**, type `http://sugoi:14366` as the Sugoi server and press **Test**, which only checks
   that it answers; then **Save** it, and choose Sugoi (or `auto`) as the engine. From then on it is used, with no
   restart.

**The language model on a GPU.** The image carries the Vulkan loader and Mesa's drivers (about 250 MB more), so
llama.cpp can use an AMD or Intel GPU when the container is given one. Uncomment `devices:` and `group_add:` under the
server in `compose.yaml`, with your host's group ids: `getent group render video` prints them (e.g. `render:x:992:`,
`video:x:44:`), and the container's user needs both to open `/dev/dri/renderD128`. Then `docker compose up -d`.
`docker compose exec server /app/app --doctor` lists the device llama.cpp found ("llm device"), and **Settings →
Translation** says what the last start ran on. Without `/dev/dri` nothing changes: it finds no device and runs on the
processor. On a Radeon 780M (HawkPoint iGPU) with Index-Translate 9B, measured with llama-bench in this image: reading
the prompt 90 → 251 tokens a second, writing 10.5 → 14.6 tokens a second (the iGPU shares the processor's memory, which
bounds the writing).

The server itself is x86-64 only for now — the build knows where onnxruntime and sharp keep their libraries on that
platform alone.

The stack is always called `manga-reader` (`name:` in `compose.yaml`), so every checkout, clone and worktree shares
the same project and volume, `manga-reader_manga-reader-data`. That was chosen on purpose,
and it has a cost: a stack first started from a folder with another name was named after that folder, and its data is
still in `<oldname>_manga-reader-data`, which this one doesn't see. Nothing is lost. Either keep using it, by putting
`COMPOSE_PROJECT_NAME=<oldname>` in the root `.env` (it overrides `name:`), or copy it across once.

The copy goes into an empty volume only: copied over one that holds anything, the old database and secret key would
replace the new ones, and files only the new stack wrote would stay among them. So:

```bash
# 1. Stop both stacks, so neither is writing: the old one by its name, the new one from the repository root
docker compose -p <oldname> down
docker compose down

# 2. Is the new volume empty? No output means empty (or not there yet)
docker run --rm -v manga-reader_manga-reader-data:/d alpine ls -A /d
#    Anything listed was written by the new stack. Back it up, and only once that has worked, remove the volume so
#    step 3 starts it empty (or stop here and keep using the old name instead). The archive holds the database and
#    secret.key, so it is written by you, readable by you alone; tar reads the volume as root, since its files are
#    uid 1000's. It goes to a .partial file first and gets its own dated name only once it reads back, so an earlier
#    backup is never overwritten. If any part fails (a full disk, a folder you can't write), nothing is removed and
#    no backup is replaced: delete the .partial, stop and find out why
backup="manga-reader-data-backup-$(date +%Y%m%d-%H%M%S).tgz"
( umask 077 && docker run --rm -v manga-reader_manga-reader-data:/d:ro alpine tar -czf - -C /d . > "$backup.partial" ) \
  && chmod 600 "$backup.partial" \
  && tar -tzf "$backup.partial" > /dev/null \
  && mv "$backup.partial" "$backup" \
  && docker volume rm manga-reader_manga-reader-data

# 3. Only then copy, into a fresh, empty volume
docker volume create manga-reader_manga-reader-data
docker run --rm -v <oldname>_manga-reader-data:/from:ro -v manga-reader_manga-reader-data:/to alpine cp -a /from/. /to/
```

(`docker compose down` keeps volumes; only `down -v` would remove them.)

## Releasing

A server release is a tag. From an up-to-date `main`:

```bash
git tag server-v1.2.3
git push origin server-v1.2.3
```

[`.github/workflows/server.yml`](../.github/workflows/server.yml) then runs the checks and the container build, and if
they pass:

- **the binary**: `manga-reader-ubuntu64.tar.gz` (the executable and its `lib/`), attached to a GitHub release named
  for the tag, once an unpacked copy has passed `--doctor`;
- **the image**: `deckyfx/manga-reader:1.2.3` and `deckyfx/manga-reader:latest` on Docker Hub, for linux/amd64, once
  it has passed `--doctor` too. A prerelease (`server-v1.2.3-rc.1`) gets its version tag but not `latest`.

Both are stamped with the tag's version (`bun run build --version=1.2.3`, `--build-arg SERVER_VERSION=1.2.3`), so
they report `1.2.3` whatever `server/package.json` holds. Each job asks its artefact's `--version` and fails unless it
says the tag's version, and fails if `--doctor` finds an error, something that would stop the server. Its warnings
(models not downloaded yet, on a fresh build machine) are printed and don't stop the job. `/health` isn't asked, since the server only listens
once its models are downloaded; its `version.server` and `--doctor`'s header read the same value as `--version`
(`src/lib/server-version.ts`), which `test/server-version.test.ts` pins. A tag that isn't `server-v` and a semver version (`1.2.3`, or `1.2.3-rc.1`, with no leading
zeros, so not `01.2.3`) fails before anything is published. The image also carries OCI labels for its source, version and commit.
Both are stamped with the commit too (`--revision=<sha>`, `--build-arg REVISION=<sha>`), which `/health`'s `version.revision`
and the About page (`/about`) show; a local `bun run build` takes its checkout's `HEAD`, marked `-dirty` when it has
uncommitted changes, and a run from source has none.

The image needs two repository secrets, which nothing else uses:

| Secret | What |
|---|---|
| `DOCKERHUB_USERNAME` | `deckyfx` |
| `DOCKERHUB_TOKEN` | A Docker Hub access token: [Account settings → Personal access tokens](https://app.docker.com/settings/personal-access-tokens) → Generate new token, with **Read & Write** access. Not the account password. |

```bash
gh secret set DOCKERHUB_USERNAME --body deckyfx
gh secret set DOCKERHUB_TOKEN       # paste the token when asked, so it stays out of the shell's history
```

Without them the image job stops at its first step and names whichever is missing; the binary is released either way.
To try again after adding them, re-run the failed job from the tag's workflow run.

## Server Features

- ONNX OCR (CharSpot, Hayai, Baberu or Manga-OCR) and Japanese→English translation: the built-in Opus-MT, DeepL, a self-hosted Sugoi, or a language model
- Jitendex dictionary lookups with Kuromoji tokenization (`/analyze`)
- Page pipeline: comic text detection, block OCR and translation, LaMa inpainting to clean lettering, bubble-aware typesetting
- Studio for correcting and re-lettering pages, with per-stage state, partial re-runs, publish history and rollback
- Library of series, volumes, chapters and pages: import, reorder, batch translate, export, and a reader that is served published pages only
- Accounts with roles (admin, contributor, reader), authenticator apps and passkeys as second factors, and API keys for the extension and the desktop app
- What each page costs the machine, in the log and live in the Studio: processor, memory and GPU per stage
- SQLite (Drizzle) with migrations embedded in the build
- `/health` reports readiness while models load
