# Chrome Web Store listing

What goes in each field of the developer dashboard. The short description is the manifest's `description`, so it
changes there, not here.

## Store listing

**Name:** Manga Reader

**Summary** (from the manifest, 132 characters at most):
Read Japanese manga in English: read a panel's text in your browser, and translate panels or whole pages with your own server.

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
• Region scan: draw a box round a panel or a line of text to read it and see its translation beside it.
• Import a chapter: send the chapter you are reading to your server, to read it later in its reader or to edit the
  translation in its Studio.
• Right-click any page or image for the same three.

READING WITHOUT A SERVER
Region scan can also read text in the browser itself (with Tesseract): the picture and the text stay on your computer,
and only Tesseract's language file is downloaded, from tessdata.projectnaptha.com. Translation needs the server, and
once one is set, what Tesseract reads is sent to it to be translated.

PRIVATE BY DESIGN
Nothing goes to us. Pictures and pages go only to the server you set in the options, and the extension does nothing on
a page until you use it there. No account, no ads, no tracking.

Setting up a server: https://github.com/deckyfx/manga-reader
```

**Graphics:**
- Icon: `static/icons/128.png`
- Screenshots (1280×800), in this order: `store/screenshots/1-pick.png`, `2-translated.png`, `3-region.png`,
  `4-options.png`. The page in them is an original made for this (Nano Banana art, lettered by hand), not a real manga.
- Small promo tile (440×280): `art/store/promo-440x280.png`
- Marquee (1400×560, optional): `art/store/marquee-1400x560.png`

**Website:** https://github.com/deckyfx/manga-reader
**Support:** https://github.com/deckyfx/manga-reader/issues

## Privacy practices

**Single purpose:**
Reading Japanese manga in English: the extension reads and translates the text of manga the user selects in the
browser, through the user's own Manga Reader server.

**Permission justifications:**

| Permission | Why |
|---|---|
| `activeTab` | Region scan takes a picture of the tab the user started it on, and the selection box is drawn in that tab. |
| `scripting` | The selection box, the "click an image" picker and the chapter reader are put into a page only when the user starts one of them there; nothing is injected on its own. |
| `storage` | The user's settings (server address, API key, reader and translation choices) and an import in progress, so it survives the background worker sleeping. |
| `contextMenus` | Region scan, Translate image and Import chapter on the right-click menu. |
| Host permission `<all_urls>` | The server is at an address the user chooses, often on their own network. Translate image downloads the clicked image from whichever site hosts it, and chapter import reads the chapter on the site the user is reading (pages with that site's cookies, as the user would open them; images without). These are whatever sites the user reads, so they can't be listed in advance. |

**Remote code:** No. Everything the extension runs is in its package; it downloads only data (images, and Tesseract's
language files).

**Data usage:** tick two boxes.
- **Website content:** pictures of a selected region, page images, a chapter's address and title, and the text read
  from them, sent only to the server the user configured.
- **Authentication information:** the API key for that server, which the user enters, kept in the browser's local
  extension storage and sent only to that server, as the `x-api-key` header.

Nothing else is collected.
Certify all three: not sold to third parties; not used or transferred for purposes unrelated to the single purpose;
not used for creditworthiness or lending.

**Privacy policy URL:** https://github.com/deckyfx/manga-reader/blob/main/extension/PRIVACY.md

## Notes for the reviewer

The dashboard's test instructions field, if it is offered:

```
Region scan works without a server: open the extension's options, choose "This browser" (Tesseract) and Japanese,
click "Check language", then "Save settings" (the scan uses the saved settings). Then open an ordinary web page with
Japanese text, such as https://ja.wikipedia.org/wiki/漫画 (not the Chrome Web Store, a new tab or the PDF viewer:
Chrome lets no extension into those), click the toolbar icon → Region scan and draw a box round the text.
Translate image and chapter import need a Manga Reader server (https://github.com/deckyfx/manga-reader); it runs
locally with `docker compose up`.
```

## Releasing

Push the tag `extension-v<version>` (e.g. `extension-v0.1.0`). The release workflow builds exactly that version and
attaches `manga-reader-chrome.zip` to a GitHub release; that zip is what goes to the dashboard. Each upload must
have a higher version than the last one published.
