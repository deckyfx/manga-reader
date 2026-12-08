# Manga Reader extension: privacy policy

_Last updated: 8 December 2026_

The Manga Reader extension reads and translates the Japanese text in manga you look at in your browser. It has no
account with us, shows no ads, and sends nothing to us, the people who make it. This page says what it reads, where
that goes, and what it keeps.

## What it reads, and only when you ask

The extension does nothing on a page until you use it there.

- **Region scan:** when you select part of the screen, the extension takes a picture of the visible tab and keeps the
  part you selected.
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
  do not run it and cannot see what goes to it. What it keeps is up to whoever runs it.
- **Nowhere, for a region scan read in the browser.** With the in-browser reader (Tesseract) chosen, a region scan's
  picture is read on your computer and never leaves it. When a server is set, the text it read is sent to that server
  to be translated; without one, the text stays on your computer too.
- **Wherever your server translates.** Your server may hand the text it translates to a translation service, such as
  DeepL, if whoever runs it chose one in its settings. That choice is the server's, and what such a service does with
  the text is under its own terms; the extension itself sends to your server only.
- **Language files.** The in-browser reader downloads the language file for the language you chose from
  `tessdata.projectnaptha.com` when it starts. That site sees an ordinary download request from your browser, and
  nothing about the pages you read.

- **The sites the images are on.** An image you click, when the page doesn't let it be read directly, and a chapter's
  images when you import it, are downloaded from the sites that host them. Those sites see an ordinary image request,
  as they would if you opened the image yourself.

Nothing goes anywhere else: no analytics, no crash reports, no tracking.

## What it keeps

- **Settings**, in your browser's extension storage: the server address and API key stay on this computer; your other
  choices (which reader to use, which dictionary, and similar) are kept in Chrome's synced storage, so Chrome carries
  them to your other computers if you have Chrome sync turned on.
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
