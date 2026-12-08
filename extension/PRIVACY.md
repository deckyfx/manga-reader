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
  and the addresses of its images, and downloads those images. Sites that need you to be signed in get your browser's
  usual cookies for that site, as they would if you opened the images yourself.

## Where it goes

- **Your Manga Reader server.** Pictures, images and chapters are sent to the server address you enter in the
  extension's options, with the API key you enter there. That server is one you or somebody you trust runs; we
  do not run it and cannot see what goes to it. What it keeps is up to whoever runs it.
- **Nowhere, for a region scan read in the browser.** With the in-browser reader (Tesseract) chosen, a region scan's
  picture is read on your computer and never leaves it. If you asked for a translation, only the text it read is sent,
  to your server.
- **Language files.** The in-browser reader downloads the language file for the language you chose from
  `tessdata.projectnaptha.com` when it starts. That site sees an ordinary download request from your browser, and
  nothing about the pages you read.

The extension sends nothing anywhere else: no analytics, no crash reports, no tracking.

## What it keeps

- **Settings**, in your browser's extension storage: the server address and API key stay on this computer; your other
  choices (which reader to use, whether to translate, and similar) are kept in Chrome's synced storage, so Chrome
  carries them to your other computers if you have Chrome sync turned on.
- **An import in progress**, in the browser's session storage, until it finishes or the browser closes.

Nothing else is kept. Removing the extension removes all of it.

## Sharing and selling

We do not sell, share or transfer anything the extension reads. It is used only to read and translate the text you
asked about, and never to decide creditworthiness or for any purpose but that.

## Changes and questions

A change to this policy is published here, in the extension's source repository, with the date above changed.
Questions go to the repository's issues: https://github.com/deckyfx/manga-reader/issues
