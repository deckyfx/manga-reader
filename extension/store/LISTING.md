# Chrome Web Store listing

What goes in each field of the developer dashboard. The short description is the manifest's `description`, so it
changes there, not here.

## Store listing

**Name:** Manga Reader

**Summary** (from the manifest, 132 characters at most):
Read Japanese manga in English: read and translate a panel right in your browser, or whole pages with your own server.

**Category:** Tools

**Language:** English

**Description:**

```
Read Japanese manga in English, on the page where you found it.

Manga Reader works with a Manga Reader server: a program you run on your own computer or home server, which reads the
Japanese text, translates it and letters the English back into the page. The extension is how your browser talks to it.

WHAT IT DOES
• Translate image: click a manga page on any site and it is replaced, in place, by the page with English lettered into
  its speech bubbles.
• Region scan: draw a box round a panel or a line of text to read it and see its translation beside it. With your
  server, the text shows first, and Translate and Explain are a click away (or happen by themselves: options →
  Remote server → After a scan).
• Import a chapter: send the chapter you are reading to your server, to read it later in its reader or to edit the
  translation in its Studio.
• Right-click any page or image for the same three.

READING WITHOUT A SERVER
Region scan can also read and translate in the browser itself, with nothing sent anywhere:
• Manga OCR reads the Japanese in a bubble, vertical text included. Its model (Baberu, about 122 MB) is downloaded
  once from huggingface.co and kept in the browser; you can remove it in the options.
• Or Tesseract, which needs no big download and reads many languages, though manga bubbles poorly.
• Chrome's built-in translator turns the Japanese into English on your computer (Chrome 138 or later, on a desktop).
  Chrome downloads its translation model from Google once.
Or have your server translate what the browser read.

PRIVATE BY DESIGN
Nothing goes to us. Pictures and pages go only to the server you set in the options, and the extension does nothing on
a page until you use it there. No account, no ads, no tracking.

Setting up a server: https://github.com/deckyfx/manga-reader
```

**Graphics:**
- Icon: `static/icons/128.png`
- Screenshots (1280×800; the store shows at most 5), in this order: `store/screenshots/1-translated.png`,
  `2-region.png`, `3-options.png`, `4-studio.png`, `5-manage.png`. `6-read.png` is for the README only. The page in
  them is an original made for this (Nano Banana art, lettered by hand), not a real manga.
- Small promo tile (440×280): `art/store/promo-440x280.png`
- Marquee (1400×560, optional): `art/store/marquee-1400x560.png`

**Website:** https://github.com/deckyfx/manga-reader
**Support:** https://github.com/deckyfx/manga-reader/issues

## Privacy practices

**Single purpose:**
Reading Japanese manga in English: the extension reads and translates the text of manga the user selects in the
browser, either on the user's computer or through the user's own Manga Reader server.

**Permission justifications:**

| Permission | Why |
|---|---|
| `activeTab` | Region scan takes a picture of the tab the user started it on, and the selection box is drawn in that tab. |
| `scripting` | The selection box, the "click an image" picker and the chapter reader are put into a page only when the user starts one of them there; nothing is injected on its own. |
| `storage` | The user's settings (server address, API key, reader and translation choices) and an import in progress, so it survives the background worker sleeping. The manga reader's model is kept in the extension's Cache Storage, which needs no permission. |
| `contextMenus` | Region scan, Translate image and Import chapter on the right-click menu. |
| Host permission `<all_urls>` | The server is at an address the user chooses, often on their own network. Translate image downloads the clicked image from whichever site hosts it, and chapter import reads the chapter on the site the user is reading (pages with that site's cookies, as the user would open them; images without). These are whatever sites the user reads, so they can't be listed in advance. |

**Remote code:** No. Everything the extension runs is in its package, including onnxruntime-web's WebAssembly (loaded
from the extension's own `ort/` folder, never a CDN). It downloads only data: images, Tesseract's language files, and
the manga reader's model weights (ONNX files from huggingface.co, checked against the hashes published for the pinned
version before they are kept).

**Data usage:** tick three boxes.
- **Website content:** pictures of a selected region, page images, a chapter's address and title, and the text read
  from them, sent only to the server the user configured. A region read in the browser stays on the computer as a
  picture; the text read from it goes to that server only when the user set "Translate with" to Remote server.
- **Web history:** the address of the page a region scan was taken on (without anything after a `#`), sent with a scan
  that server reads, so a bubble is translated with the ones scanned before it on that page; the server keeps it with
  the scan in the user's scan history. Only the page a scan was started on, never a list of pages visited; a scan read
  in the browser sends none.
- **Authentication information:** the API key for that server, which the user enters, kept in the browser's local
  extension storage and sent only to that server, as the `x-api-key` header.

Nothing else is collected.
Certify all three: not sold to third parties; not used or transferred for purposes unrelated to the single purpose;
not used for creditworthiness or lending.

**Privacy policy URL:** https://github.com/deckyfx/manga-reader/blob/main/extension/PRIVACY.md

## Notes for the reviewer

The dashboard's test instructions field, if it is offered:

```
Everything below works without a server. Open the extension's options and choose "This browser". Under "Read text with", choose "Manga OCR" and click "Download (122 MB)". Under "Translate with", choose "This browser" and click "Download Japanese → English" if Chrome offers it (Chrome 138+ on a desktop; if the first click is refused, wait a minute and click again while Chrome fetches its translation component). Click "Save settings".
Then open an ordinary web page with Japanese text, such as https://ja.wikipedia.org/wiki/漫画 (not the Chrome Web Store, a new tab or the PDF viewer: Chrome lets no extension into those), click the toolbar icon → Region scan, and draw a box round some Japanese text. The panel shows the Japanese and its English translation.
Translate image, chapter import and Explain need a Manga Reader server, so in this mode they are shown greyed out.
```

## Releasing

Push the tag `extension-v<version>` (e.g. `extension-v0.1.0`). The release workflow builds exactly that version and
attaches `manga-reader-chrome.zip` to a GitHub release; that zip is what goes to the dashboard. Each upload must
have a higher version than the last one published.
