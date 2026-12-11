import { checkServerCompat } from "./compat-banner";
import { start as startImportPanel } from "./popup-import";
import { loadSettings } from "./settings-store";
import type { PopupModeMsg } from "./types";

document.getElementById("btn-region")?.addEventListener("click", () => {
  sendMode("region");
});

document.getElementById("btn-image")?.addEventListener("click", () => {
  sendMode("image");
});

function sendMode(mode: "region" | "image"): void {
  const msg: PopupModeMsg = { type: "popup-mode", mode };
  chrome.runtime.sendMessage(msg).catch(console.error);
  window.close();
}

// Which build this is: worth seeing at a glance when something goes wrong and needs reporting
const version = document.getElementById("version");
if (version) version.textContent = `v${chrome.runtime.getManifest().version}`;

// In "This browser" mode only Region scan works: Translate image and chapter import are the server's work
void loadSettings().then((settings) => {
  if (settings.ocrEngine === "server") {
    // Whether this server and this extension still agree: a note above the actions, never a block
    const banner = document.getElementById("compat");
    if (banner) void checkServerCompat(banner, settings.serverUrl);
    // The import panel decides for itself what to show: a running import, what this page holds, or why neither applies
    void startImportPanel();
    return;
  }
  const image = document.getElementById("btn-image") as HTMLButtonElement | null;
  if (image) {
    image.disabled = true;
    image.title = "Translate image needs your server: choose Remote server in the options";
    const desc = image.querySelector(".action-desc");
    if (desc) desc.textContent = "Needs Remote server";
  }
  const body = document.getElementById("import-body");
  if (body) {
    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = "Chapter import needs your server: choose Remote server in the options.";
    body.replaceChildren(note);
  }
});
