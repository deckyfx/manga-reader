# Manga Reader

![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/deckyfx/manga-reader?utm_source=oss&utm_medium=github&utm_campaign=deckyfx%2Fmanga-reader&labelColor=171717&color=FF570A&link=https%3A%2F%2Fcoderabbit.ai&label=CodeRabbit+Reviews)

Read Japanese manga in your browser. Select a speech bubble to read and translate it, or translate a whole page and
see it relettered in English, right where it was.

**[Get it from the Chrome Web Store](https://chromewebstore.google.com/detail/manga-reader/blilehjonlkjbcohmnhngnbmplbpcbif)**

> The extension began as [brian-girko/image-reader](https://github.com/brian-girko/image-reader), the OCR Image
> Reader extension by Brian Girko (MPL 2.0), and has since been rewritten.

## What it does

- **Read any part of a page**: drag over a bubble, and its text and a translation appear beside it.
- **Look words up**: a dictionary panel for each word, with its reading and JLPT level.
- **Translate whole pages**: your server finds the text, translates it, cleans it off the art and letters the
  English in, then puts the finished page in place of the original.
- **Fix what the machine got wrong** in the Studio: move, restyle or retype any line, and repaint what was cleaned.
- **Keep a library** of series, volumes and chapters, and read them in the built-in reader, right to left or left to
  right, picking up where you left off.
- **Choose your translator**: a built-in model, DeepL, Sugoi, or a language model running on your own machine.

## Screenshots

<table>
  <tr>
    <td width="33%" valign="top">
      <a href="extension/store/screenshots/1-translated.png"><img src="extension/store/screenshots/1-translated.png" alt="A page translated by the extension"></a>
      <br><b>Translate a page:</b> your server reads, translates, cleans and letters it, then puts it in place of the original.
    </td>
    <td width="33%" valign="top">
      <a href="extension/store/screenshots/2-region.png"><img src="extension/store/screenshots/2-region.png" alt="A speech bubble read and translated"></a>
      <br><b>Read a bubble:</b> drag over it, and its text and a translation appear beside it.
    </td>
    <td width="33%" valign="top">
      <a href="extension/store/screenshots/3-options.png"><img src="extension/store/screenshots/3-options.png" alt="The extension's options"></a>
      <br><b>Options:</b> read in this browser, or with your own server.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <a href="extension/store/screenshots/4-studio.png"><img src="extension/store/screenshots/4-studio.png" alt="The Studio, editing a page"></a>
      <br><b>The Studio:</b> each detected line with its Japanese and its translation, ready to correct before it is published.
    </td>
    <td width="33%" valign="top">
      <a href="extension/store/screenshots/5-manage.png"><img src="extension/store/screenshots/5-manage.png" alt="Managing a chapter"></a>
      <br><b>Manage:</b> a chapter's pages, translated in one go and published to the reader.
    </td>
    <td width="33%" valign="top">
      <a href="extension/store/screenshots/6-read.png"><img src="extension/store/screenshots/6-read.png" alt="Reading a translated page"></a>
      <br><b>Read:</b> the finished page in the built-in reader.
    </td>
  </tr>
</table>

## Two ways to use it

**The extension on its own.** Install it, and it reads and translates text in your browser, with nothing else to set
up. Good for picking out a line or a word.

**The extension with your own server.** The server does the heavy work: whole-page translation, the Studio, the
library and reader, and better translators. It runs on your computer or one at home, and what you read stays there.
Two things can leave it. The text it translates goes to the translator you choose: the built-in one and a language
model on the same machine keep it there, while DeepL, or a Sugoi or language-model server somewhere else, receives
it. A language model is also sent what you wrote for the series: its notes, character sheet and glossary. A region
scan read by the server tells it the address of the page it was taken on, so a bubble is translated with the ones you
scanned before it there; the server keeps the address with the scan in your scan history. And
**Explain** may look a word up at jisho.org: with the extension's default dictionary, "Jisho (online)", for any word
the server's own dictionary doesn't have, and with "Jitendex on the server (offline)" only while that dictionary isn't
loaded.

## Get the extension

Install **Manga Reader** from the
[Chrome Web Store](https://chromewebstore.google.com/detail/manga-reader/blilehjonlkjbcohmnhngnbmplbpcbif). It works in Chrome,
Edge and other Chromium browsers.

## Set up your server

You need [Docker](https://docs.docker.com/get-docker/) on a 64-bit Linux, Windows or Mac computer (x86-64), and about
2 GB of free disk space, or 8 GB with the language model.

**1. Start it:**

```bash
docker run -d --name manga-reader --restart unless-stopped \
  -p 127.0.0.1:3579:3579 -v manga-reader-data:/app/data \
  deckyfx/manga-reader:latest
```

Your library, settings and downloaded models are kept in the `manga-reader-data` volume, so they survive updates.

**2. Find your setup key:**

```bash
docker logs manga-reader
```

It prints a link and a **setup key**. Keep the key to yourself: until setup is finished, it is the only thing that
guards your server.

**3. Answer the setup questions.** Open <http://localhost:3579>, enter the setup key, and follow the five steps:
- your admin account;
- how to read text;
- how to translate;
- which models to download, and how much sound-effect lettering to clean;
- a final review.

How it reads and translates can be changed later in **Settings**.

**4. Wait for the downloads.** The first start downloads the models, which takes a few minutes; `docker logs -f
manga-reader` shows how far it has got. The page moves on to sign-in when the server is ready.

### Connect the extension

1. On your server, open your account page (your name in the sidebar, or <http://localhost:3579/user>) → **API keys**,
   and create a key. Copy it: it is shown only once.
2. In the extension's options, choose **Remote server**, enter your server's address (`http://localhost:3579`) and
   paste the key.
3. Click **Test connection**, then **Save**.

### Reach it from other devices

The command above lets only the computer it runs on reach the server. To use it from a laptop or tablet on your home
network, start it with `-p 3579:3579` instead of `-p 127.0.0.1:3579:3579`, and use the computer's address, such as
`http://192.168.1.20:3579`.

Over plain `http`, anyone on the same network can read what passes between you and the server, your API key
included, and the extension asks before it sends the key that way. Plain `http` is for trying it out on a network you
trust; to keep it running, put it behind https.

### Update it

```bash
docker pull deckyfx/manga-reader:latest
docker rm -f manga-reader
```

Then run the command you started it with again, with the same `-p`, so it stays reachable the way it was (only
from this computer, or from your network). Your data stays in its volume.

### More

Running it without Docker, using a GPU for the language model, adding a Sugoi translator, and every setting are in
[docs/SERVER.md](docs/SERVER.md).

## Support

This is free, and staying that way. If it saved you an afternoon and you'd like to put something in the hat:

- [Trakteer](https://trakteer.id/decky_fiyemonda): QRIS and the usual Indonesian e-wallets, one-off
- [Patreon](https://www.patreon.com/u25753383): if you'd rather make it monthly

Neither buys priority, a support contract, or a say in what gets built: it buys coffee, and the occasional model
download. Bug reports and pages that translate badly are worth more than either; please send them as
[issues](https://github.com/deckyfx/manga-reader/issues).
