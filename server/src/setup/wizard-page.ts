/**
 * The setup wizard's one page: plain HTML, CSS and script, with nothing to fetch but its own server's answers.
 *
 * It is a string in a module, not a file read from disk, so the compiled executable carries it like any other code
 * (a compiled binary resolves nothing from disk). No React and no bundle: the wizard runs before the server, and
 * must not need anything the server builds or loads.
 *
 * Written with String.raw and without `${`, so the script inside reads exactly as written.
 */
export const WIZARD_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Set up Manga Reader</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --panel: #171a21; --line: #2a2f3a; --text: #e6e8ee; --muted: #9aa3b2;
    --accent: #6ea8fe; --warn: #f0b35a; --bad: #f27a7a; --good: #6fd39a; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
  main { max-width: 640px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 0 0 8px; }
  p { margin: 0 0 10px; }
  .muted { color: var(--muted); font-size: 14px; }
  section, fieldset { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 18px; margin: 16px 0; }
  fieldset { min-width: 0; }
  legend { padding: 0 6px; font-weight: 600; }
  label { display: block; margin: 10px 0 4px; font-weight: 500; }
  input[type=text], input[type=password], input[type=number], select {
    width: 100%; padding: 9px 10px; border-radius: 7px; border: 1px solid var(--line); background: #0c0e12; color: var(--text); font: inherit; }
  input:focus-visible, select:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .choice { display: flex; gap: 10px; align-items: flex-start; margin: 8px 0; font-weight: 400; }
  .choice input { margin-top: 4px; }
  .choice small { display: block; color: var(--muted); }
  code { background: #0c0e12; border: 1px solid var(--line); border-radius: 5px; padding: 1px 5px; font-size: 13px; word-break: break-all; }
  button { margin-top: 16px; padding: 10px 18px; border: 0; border-radius: 8px; background: var(--accent); color: #0b1020; font: inherit; font-weight: 600; cursor: pointer; }
  button[disabled] { opacity: .6; cursor: progress; }
  .problem { color: var(--bad); font-size: 14px; margin: 4px 0 0; min-height: 0; }
  .problem:empty { display: none; }
  .note { border-left: 3px solid var(--warn); padding: 6px 10px; color: var(--muted); font-size: 14px; margin: 10px 0; }
  .spinner { width: 18px; height: 18px; border: 3px solid var(--line); border-top-color: var(--accent); border-radius: 50%;
    display: inline-block; vertical-align: -4px; margin-right: 8px; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <h1>Set up Manga Reader</h1>
  <p class="muted">This server has no settings and no accounts yet. Answer a few questions and it starts.</p>

  <section id="key-step" aria-labelledby="key-title">
    <h2 id="key-title">Setup key</h2>
    <p class="muted">The server printed a setup key when it started: in the terminal, or in <code>docker compose logs server</code>.
      It is also in the <code>setup-key</code> file in the server's data folder.</p>
    <form id="key-form" novalidate>
      <label for="key">Setup key</label>
      <input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required>
      <p class="problem" id="key-problem" role="alert"></p>
      <button type="submit">Continue</button>
    </form>
  </section>

  <form id="setup-form" hidden novalidate>
    <fieldset>
      <legend>Database</legend>
      <p>SQLite, in one file:</p>
      <p><code id="db-path"></code></p>
      <p class="muted">Everything the server keeps (database, pages, models, logs) lives in <code id="data-dir"></code>.
        The answers below are saved to <code id="settings-path"></code>.</p>
    </fieldset>

    <fieldset>
      <legend>Admin account</legend>
      <p class="muted">Manages the library and everyone else. Reading stays open to anyone.</p>
      <label for="username">User name</label>
      <input id="username" type="text" autocomplete="username" spellcheck="false" required minlength="2" maxlength="40" pattern="[A-Za-z0-9._\-]+">
      <p class="muted">Letters, digits, dots, dashes and underscores.</p>
      <p class="problem" id="username-problem" role="alert"></p>
      <label for="password">Password</label>
      <input id="password" type="password" autocomplete="new-password" required minlength="8" maxlength="200">
      <p class="muted">Eight characters or more.</p>
      <p class="problem" id="password-problem" role="alert"></p>
      <label for="password-again">Password again</label>
      <input id="password-again" type="password" autocomplete="new-password" required>
      <p class="problem" id="again-problem" role="alert"></p>
    </fieldset>

    <fieldset id="listen-set">
      <legend>Where it listens</legend>
      <div id="port-block">
        <label for="port">Port</label>
        <input id="port" type="number" min="1" max="65535" inputmode="numeric">
        <p class="problem" id="port-problem" role="alert"></p>
      </div>
      <p class="note" id="port-fixed" hidden></p>
      <div id="reach-block">
        <label class="choice"><input id="reachable" type="checkbox">
          <span>Reach it from other devices on your network
            <small>Over plain http, anyone on that network can read the passwords, cookies and keys that cross it. Put TLS in front before it matters.</small></span></label>
        <p class="note" id="reach-warning" hidden>You are using this page from another device. Unticked, the server answers only the machine it runs on, and this page will not reach it again.</p>
      </div>
    </fieldset>

    <fieldset>
      <legend>Translation</legend>
      <div id="translators" role="radiogroup" aria-label="Translator"></div>
      <div id="deepl-block" hidden>
        <label for="deepl-key">DeepL API key</label>
        <input id="deepl-key" type="password" autocomplete="off" spellcheck="false" placeholder="…:fx for a free key">
        <p class="problem" id="deepl-problem" role="alert"></p>
      </div>
      <div id="sugoi-block" hidden>
        <label for="sugoi-url">Where is the Sugoi server?</label>
        <input id="sugoi-url" type="text" spellcheck="false">
        <p class="problem" id="sugoi-problem" role="alert"></p>
      </div>
      <p class="problem" id="translator-problem" role="alert"></p>
    </fieldset>

    <fieldset>
      <legend>Reading</legend>
      <label for="ocr">OCR reader</label>
      <select id="ocr"></select>
      <p class="muted" id="ocr-hint"></p>
      <label class="choice"><input id="whole-pages" type="checkbox" checked>
        <span>Translate whole pages, not just selected regions
          <small>About 700 MB more to download: finding the text, cleaning it off, and reading the bubbles.</small></span></label>
    </fieldset>

    <p class="note" id="env-wins" hidden></p>
    <p class="problem" id="form-problem" role="alert"></p>
    <button type="submit" id="submit">Save and start the server</button>
  </form>

  <section id="wait-step" hidden aria-live="polite">
    <h2><span class="spinner" aria-hidden="true"></span>Starting the server</h2>
    <p>The settings are saved. The first start downloads the models, which can take several minutes; this page moves on to
      the sign-in page by itself when the server answers.</p>
    <p class="muted">Progress shows in the terminal, or in <code>docker compose logs -f server</code>.</p>
    <p class="muted" id="wait-elapsed"></p>
  </section>
</main>
<script>
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  /** The key the server last accepted: only it is sent with the answers. */
  var key = "";
  var info = null;
  /** Each key check is numbered, so an answer to one that has been superseded is ignored. */
  var attempt = 0;

  function show(id, on) { $(id).hidden = !on; }
  function say(id, text) { $(id).textContent = text || ""; }

  function post(path, body, withKey) {
    return fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-setup-key": withKey },
      body: JSON.stringify(body || {}),
      cache: "no-store",
    });
  }

  // A key in the link's fragment never reaches a server or a log; it is taken from there and the address cleaned
  function keyFromLink() {
    var found = new URLSearchParams(location.hash.slice(1)).get("key");
    if (found) {
      $("key").value = found;
      history.replaceState(null, "", location.pathname);
    }
    return found;
  }
  var fromLink = keyFromLink();
  // The link opened in a tab already on this page changes only the fragment, which reloads nothing. Taken while the
  // key is being asked for (also after a restart made the old one stale), never over a form being filled in
  window.addEventListener("hashchange", function () {
    if (!$("key-step").hidden && keyFromLink()) checkKey();
  });

  $("key-form").addEventListener("submit", function (event) {
    event.preventDefault();
    checkKey();
  });

  function checkKey() {
    var candidate = $("key").value.trim();
    var mine = ++attempt;
    say("key-problem", "");
    if (!candidate) { say("key-problem", "Paste the setup key the server printed."); return; }
    post("/api/setup/session", {}, candidate).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (mine !== attempt) return;
        if (res.status === 401) { say("key-problem", "That isn't this server's setup key. A restart makes a new one: use the latest."); return; }
        if (res.status === 409) { settled(body); return; }
        if (!res.ok) { say("key-problem", "The server answered " + res.status + "."); return; }
        key = candidate;
        info = body;
        showForm();
      });
    }).catch(function () {
      if (mine === attempt) say("key-problem", "The server didn't answer. Is it still running?");
    });
  }

  function localPage() {
    var host = location.hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  }

  /** The lists and listeners, made once: they don't depend on the session. */
  var built = false;
  function build() {
    if (built) return;
    built = true;
    $("reachable").addEventListener("change", function () {
      show("reach-warning", !$("reachable").checked && !localPage());
    });
    var group = $("translators");
    info.translators.forEach(function (choice, index) {
      var label = document.createElement("label");
      label.className = "choice";
      var input = document.createElement("input");
      input.type = "radio";
      input.name = "translator";
      input.value = choice.value;
      input.checked = index === 0;
      input.addEventListener("change", translatorChanged);
      var text = document.createElement("span");
      text.textContent = choice.label;
      var hint = document.createElement("small");
      hint.textContent = choice.hint;
      text.appendChild(hint);
      label.appendChild(input);
      label.appendChild(text);
      group.appendChild(label);
    });
    info.ocrs.forEach(function (choice) {
      var option = document.createElement("option");
      option.value = choice.value;
      option.textContent = choice.label;
      option.selected = choice.value === info.defaults.ocr;
      $("ocr").appendChild(option);
    });
    $("ocr").addEventListener("change", ocrChanged);
    $("sugoi-url").value = info.defaults.sugoiUrl;
    $("reachable").checked = !localPage();
  }

  /** What depends on the session: paths, which questions are asked, notes. Again after a new key, as it may differ. */
  function showForm() {
    build();
    show("key-step", false);
    show("setup-form", true);
    say("db-path", info.databasePath);
    say("data-dir", info.dataDir);
    say("settings-path", info.settingsPath);

    show("port-block", info.asks.port);
    if (info.asks.port && !$("port").value) $("port").value = info.defaults.port;
    show("reach-block", info.asks.reachable);
    var fixed = !info.asks.port || !info.asks.reachable;
    show("port-fixed", fixed);
    say("port-fixed", !fixed ? "" : info.container
      ? "In Docker, compose decides where it listens: the published port (MANGA_READER_PORT, 3579 by default) and who can reach it (MANGA_READER_BIND)."
      : "Set by the environment this server was started with: " + info.fixedListen.join(" and ") + ".");
    show("env-wins", info.environmentWins.length > 0);
    say("env-wins", info.environmentWins.length
      ? "Set in this server's environment, which wins over these answers: " + info.environmentWins.join(", ") + "."
      : "");
    ocrChanged();
    translatorChanged();
    $("username").focus();
  }

  function translator() {
    var picked = document.querySelector("input[name=translator]:checked");
    return picked ? picked.value : "";
  }
  function translatorChanged() {
    show("deepl-block", translator() === "deepl");
    show("sugoi-block", translator() === "sugoi");
  }
  function ocrChanged() {
    var value = $("ocr").value;
    var choice = info.ocrs.filter(function (c) { return c.value === value; })[0];
    say("ocr-hint", choice ? choice.hint : "");
  }

  var problemFields = {
    username: "username-problem", password: "password-problem", port: "port-problem",
    deeplKey: "deepl-problem", sugoiUrl: "sugoi-problem", translator: "translator-problem", ocr: "form-problem",
  };
  function clearProblems() {
    ["username-problem", "password-problem", "again-problem", "port-problem", "deepl-problem", "sugoi-problem",
      "translator-problem", "form-problem"].forEach(function (id) { say(id, ""); });
  }

  /**
   * A 409: set up already (by this tab or another), so wait for the server where it will be; or another browser is
   * saving its answers right now, which may yet fail, so this form stays open.
   */
  function settled(answer) {
    if (answer && answer.state === "saving") {
      $("submit").disabled = false;
      show("key-step", false);
      show("setup-form", !!info);
      if (!info) { show("key-step", true); say("key-problem", "Another browser is saving the setup right now. Try again in a moment."); }
      else say("form-problem", "Another browser is saving the setup right now. Try again in a moment.");
      return;
    }
    waitForServer(answer && answer.port);
  }

  $("setup-form").addEventListener("submit", function (event) {
    event.preventDefault();
    clearProblems();
    if ($("password").value !== $("password-again").value) {
      say("again-problem", "These two don't match.");
      $("password-again").focus();
      return;
    }
    var body = {
      admin: { username: $("username").value.trim(), password: $("password").value },
      ocr: $("ocr").value,
      translator: translator(),
      deeplKey: $("deepl-key").value,
      sugoiUrl: $("sugoi-url").value,
      wholePages: $("whole-pages").checked,
    };
    if (info.asks.port) body.port = $("port").value;
    if (info.asks.reachable) body.reachable = $("reachable").checked;
    var button = $("submit");
    button.disabled = true;
    post("/api/setup", body, key).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (answer) {
        if (res.ok) { waitForServer(answer.port); return; }
        button.disabled = false;
        if (res.status === 401) {
          show("setup-form", false);
          show("key-step", true);
          say("key-problem", "The setup key no longer matches. Was the server restarted? Use the latest key.");
          return;
        }
        if (res.status === 409) { settled(answer); return; }
        var problems = answer.problems || {};
        var first = null;
        Object.keys(problems).forEach(function (name) {
          var id = problemFields[name] || "form-problem";
          say(id, problems[name]);
          first = first || id;
        });
        if (!first) say("form-problem", answer.error || ("The server answered " + res.status + "."));
        var target = first && $(first);
        if (target && target.scrollIntoView) target.scrollIntoView({ block: "center" });
      });
    }).catch(function () {
      button.disabled = false;
      say("form-problem", "The server didn't answer. Is it still running?");
    });
  });

  /**
   * Waits for the server, then goes to its sign-in page. The port is given only when the port question was asked and
   * answered with another: otherwise the server takes this address over (behind a published port, say, the one in
   * this address bar is the right one, whatever it listens on inside).
   */
  function waitForServer(port) {
    show("key-step", false);
    show("setup-form", false);
    show("wait-step", true);
    var origin = port ? location.protocol + "//" + location.hostname + ":" + port : location.origin;
    var started = Date.now();
    function tick() {
      var seconds = Math.round((Date.now() - started) / 1000);
      say("wait-elapsed", "Waiting " + seconds + " s…");
      // Only Manga Reader's own answer counts: the wizard's says "setup", and something else on another port says
      // nothing with a server version in it. The server answers other origins (CORS), so this reads either way
      fetch(origin + "/health", { cache: "no-store" }).then(function (res) {
        return res.json().then(function (body) {
          return !!body && body.status !== "setup" && !!body.version && typeof body.version.server === "string";
        });
      }).catch(function () { return false; }).then(function (up) {
        if (up) location.href = origin + "/login";
        else setTimeout(tick, 2000);
      });
    }
    setTimeout(tick, 1500);
  }

  if (fromLink) checkKey();
  else $("key").focus();
})();
</script>
</body>
</html>
`;
