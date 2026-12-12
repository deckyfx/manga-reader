# Manga Reader extension: privacy policy

_Last updated: 12 December 2026_

The Manga Reader extension reads and translates the Japanese text in manga you look at in your browser. It has no
account with us, shows no ads, and sends nothing to us, the people who make it. This page says what it reads, where
that goes, and what it keeps.

## What it reads, and only when you ask

The extension does nothing on a page until you use it there.

- **Region scan:** when you select part of the screen, the extension takes a picture of the visible tab and keeps the
  part you selected. When your server reads it, the extension also sends the address of the page you scanned
  (without anything after a `#`), so the server can translate a bubble with the ones you scanned before it on that
  page; your server keeps the address with the scan in your scan history. A scan read in this browser sends no address.
- **Translate image:** when you click an image on a page, the extension downloads that image.
- **Explain:** when you ask for a line's words to be explained, the extension sends that line's text to your server.
  The server looks the words up in its own dictionary, or at jisho.org when the options say so; the extension itself
  never contacts jisho.org.
- **Chapter import:** when you import the chapter you are looking at, the extension reads that page's address, title
  and the addresses of its images, and downloads those images. Where a chapter's pages have to be opened one by one to
  find their images, those pages are read with your browser's usual cookies for that site, as if you opened them
  yourself; the images themselves are downloaded without them.

## Where it goes

- **Your Manga Reader server.** Pictures, images and chapters are sent to the server address you enter in the
  extension's options, with the API key you enter there. That server is one you or somebody you trust runs; we
  do not run it and cannot see what goes to it. What it keeps is up to whoever runs it. Each request to it also
  names the extension and its version (such as `extension/0.2.1`), so the server can say when this one is too old
  for it; nothing about you goes with that.
- **Nowhere, for a region scan read and translated in the browser.** With "This browser" chosen, a region scan's
  picture is read on your computer (by the manga reader or by Tesseract) and never leaves it. With translation set to
  this browser, the text is translated on your computer by Chrome's built-in translator and doesn't leave it either.
  With translation set to your server, the text that was read is sent to that server to be translated.
- **Wherever your server translates.** Your server may hand the text it translates to a translation service, such as
  DeepL, if whoever runs it chose one in its settings. That choice is the server's, and what such a service does with
  the text is under its own terms; the extension itself sends to your server only.
- **Model and language files.** These are the only downloads the in-browser mode makes, and none of them carries
  anything you read:
  - The manga reader's model (Baberu, about 122 MB) is downloaded once, when you click Download in the options, from
    `huggingface.co` (which hands the files over from its download servers, such as `cdn.hf.co`). It is kept in this
    browser until you remove it there.
  - Tesseract downloads the language file for the language you chose from `tessdata.projectnaptha.com` when it starts.
  - Chrome's built-in translator runs on your computer. Chrome downloads its Japanese → English model from Google,
    once, when you click its Download button in the options; that download is Chrome's own, under Google's terms.

  Those sites see an ordinary download request from your browser, and nothing about the pages you read.

- **The sites the images are on.** An image you click, when the page doesn't let it be read directly, and a chapter's
  images when you import it, are downloaded from the sites that host them. Those sites see an ordinary image request,
  as they would if you opened the image yourself.

Nothing goes anywhere else: no analytics, no crash reports, no tracking.

## What it keeps

- **Settings**, in your browser's extension storage: the server address and API key stay on this computer; your other
  choices (which reader to use, which dictionary, and similar) are kept in Chrome's synced storage, so Chrome carries
  them to your other computers if you have Chrome sync turned on.
- **The manga reader's model**, in this browser's cache storage for the extension, until you click "Remove download"
  in the options or remove the extension.
- **An import**, in the browser's session storage: the chapter's address and title, the addresses of its images (or,
  for a gallery read one page at a time, of its pages), and the import's progress: when it started and finished, how
  far it got, and any error. It stays until you clear it in the popup (Done) or the browser session ends.

Nothing else is kept. Removing the extension removes all of it.

## Sharing and selling

We do not sell, share or transfer anything the extension reads. It is used only to read and translate the text you
asked about, and never to decide creditworthiness or for any purpose but that.

## Changes and questions

A change to this policy is published here, in the extension's source repository, with the date above changed.
Questions go to the repository's issues: https://github.com/deckyfx/manga-reader/issues
