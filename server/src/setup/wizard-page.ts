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
  /* The steps: a numbered row on top, the current one lit, the ones done clickable */
  .steps { list-style: none; display: flex; gap: 6px; padding: 0; margin: 18px 0 4px; flex-wrap: wrap; }
  .steps li { flex: 1 1 0; min-width: 0; }
  .steps button { margin: 0; width: 100%; padding: 8px 6px; background: var(--panel); color: var(--muted); border: 1px solid var(--line);
    font-weight: 500; font-size: 13px; text-align: left; display: flex; gap: 6px; align-items: center; cursor: pointer; }
  .steps button[disabled] { cursor: default; opacity: .55; }
  .steps .num { display: inline-flex; width: 20px; height: 20px; flex: none; border-radius: 50%; align-items: center; justify-content: center;
    background: #0c0e12; border: 1px solid var(--line); font-size: 12px; }
  .steps .name { overflow: hidden; text-overflow: ellipsis; line-height: 1.25; }
  .steps [aria-current=step] { border-color: var(--accent); color: var(--text); }
  .steps [aria-current=step] .num { background: var(--accent); color: #0b1020; border-color: var(--accent); }
  .steps .done .num { border-color: var(--good); color: var(--good); }
  .nav { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
  .nav .back { background: transparent; color: var(--muted); border: 1px solid var(--line); }
  .nav #submit { margin-left: auto; }
  details { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; margin: 10px 0; }
  summary { cursor: pointer; font-weight: 500; }
  summary small { color: var(--muted); font-weight: 400; }
  dl.review { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 0; }
  dl.review dt { color: var(--muted); }
  dl.review dd { margin: 0; word-break: break-word; }
  @media (max-width: 520px) {
    .steps .name { display: none; }
    .steps button { justify-content: center; }
    dl.review { grid-template-columns: 1fr; }
    dl.review dd { margin-bottom: 6px; }
  }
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
    <nav aria-label="Setup steps"><ol class="steps" id="steps"></ol></nav>

    <div class="step" data-step="1" data-title="Admin account">
      <fieldset>
        <legend>Admin account</legend>
        <p class="muted">Manages the library and everyone else. Everyone signs in, readers too.</p>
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
        <legend>Database</legend>
        <p>SQLite, in one file: <code id="db-path"></code></p>
        <p class="muted">Everything the server keeps (database, pages, models, logs) lives in <code id="data-dir"></code>.
          Where it listens is saved to <code id="settings-path"></code>; the rest of your answers are kept in the database,
          and an admin changes them later in Settings.</p>
      </fieldset>
    </div>

    <div class="step" data-step="2" data-title="Reading" hidden>
      <fieldset>
        <legend>Reading</legend>
        <p class="muted">The OCR reader turns the pictures into Japanese text. It downloads on the first start.</p>
        <div id="ocrs" role="radiogroup" aria-label="OCR reader"></div>
        <p class="problem" id="ocr-problem" role="alert"></p>
      </fieldset>
    </div>

    <div class="step" data-step="3" data-title="Translation" hidden>
      <fieldset>
        <legend>Translation</legend>
        <div id="translators" role="radiogroup" aria-label="Translator"></div>
        <p class="problem" id="translator-problem" role="alert"></p>

        <details id="deepl-block">
          <summary>DeepL <small id="deepl-need"></small></summary>
          <label for="deepl-key">DeepL API key</label>
          <input id="deepl-key" type="password" autocomplete="off" spellcheck="false" placeholder="…:fx for a free key">
          <p class="problem" id="deepl-problem" role="alert"></p>
        </details>
        <details id="sugoi-block">
          <summary>Sugoi <small id="sugoi-need"></small></summary>
          <label for="sugoi-url">Where is the Sugoi server?</label>
          <input id="sugoi-url" type="text" spellcheck="false">
          <p class="problem" id="sugoi-problem" role="alert"></p>
        </details>
        <details id="llm-block">
          <summary>Language model <small id="llm-need"></small></summary>
          <label for="llm-local">On this machine</label>
          <select id="llm-local"></select>
          <p class="muted" id="llm-local-hint"></p>
          <p class="problem" id="llm-local-problem" role="alert"></p>
          <p class="muted">Or a language-model server of its own (any OpenAI-compatible address, such as Ollama's). Given an
            address, nothing is downloaded here.</p>
          <label for="llm-url">Its address, up to /v1</label>
          <input id="llm-url" type="text" spellcheck="false" placeholder="http://127.0.0.1:11434/v1">
          <p class="problem" id="llm-url-problem" role="alert"></p>
          <label for="llm-model">Model to ask for there <small class="muted">(empty for its default)</small></label>
          <input id="llm-model" type="text" spellcheck="false">
          <p class="problem" id="llm-model-problem" role="alert"></p>
          <label for="llm-key">Its API key <small class="muted">(empty for none)</small></label>
          <input id="llm-key" type="password" autocomplete="off" spellcheck="false">
          <p class="problem" id="llm-key-problem" role="alert"></p>
        </details>
      </fieldset>
    </div>

    <div class="step" data-step="4" data-title="Models" hidden>
      <fieldset>
        <legend>Models</legend>
        <p class="muted">Downloaded on the first start, and switched on or off later in Settings. Whole pages need the text
          detector, the cleaner and the bubble detector.</p>
        <div id="models"></div>
      </fieldset>
      <fieldset>
        <legend>Sound effects</legend>
        <label for="sfx">How many to clean off a page</label>
        <select id="sfx"></select>
        <p class="muted" id="sfx-hint"></p>
        <p class="problem" id="sfx-problem" role="alert"></p>
      </fieldset>
    </div>

    <div class="step" data-step="5" data-title="Review" hidden>
      <fieldset>
        <legend>Review</legend>
        <dl class="review" id="review"></dl>
        <p class="muted">Keys are kept sealed in the database and never shown again in full.</p>
      </fieldset>
    </div>

    <p class="problem" id="form-problem" role="alert"></p>
    <div class="nav">
      <button type="button" class="back" id="back">Back</button>
      <button type="submit" id="submit">Next</button>
    </div>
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

  /** The steps, as the page has them. */
  var STEPS = Array.prototype.slice.call(document.querySelectorAll(".step"));
  var current = 1;
  /** The furthest step reached: the ones before it can be gone back to from the row on top. */
  var reached = 1;

  /** A radio list of choices, each with its hint. */
  function radios(container, name, choices, selected, onChange) {
    choices.forEach(function (choice) {
      var label = document.createElement("label");
      label.className = "choice";
      var input = document.createElement("input");
      input.type = "radio";
      input.name = name;
      input.value = choice.value;
      input.checked = choice.value === selected;
      if (onChange) input.addEventListener("change", onChange);
      var text = document.createElement("span");
      text.textContent = choice.label;
      var hint = document.createElement("small");
      hint.textContent = choice.hint;
      text.appendChild(hint);
      label.appendChild(input);
      label.appendChild(text);
      container.appendChild(label);
    });
  }
  function options(select, choices, selected, hintId) {
    choices.forEach(function (choice) {
      var option = document.createElement("option");
      option.value = choice.value;
      option.textContent = choice.label;
      option.selected = choice.value === selected;
      select.appendChild(option);
    });
    var hint = function () {
      var value = select.value;
      var choice = choices.filter(function (c) { return c.value === value; })[0];
      say(hintId, choice ? choice.hint : "");
    };
    select.addEventListener("change", hint);
    hint();
  }
  function picked(name) {
    var input = document.querySelector("input[name=" + name + "]:checked");
    return input ? input.value : "";
  }

  /** The lists and listeners, made once: they don't depend on the session. */
  var built = false;
  function build() {
    if (built) return;
    built = true;
    $("reachable").addEventListener("change", function () {
      show("reach-warning", !$("reachable").checked && !localPage());
    });
    radios($("ocrs"), "ocr", info.ocrs, info.defaults.ocr);
    radios($("translators"), "translator", info.translators, info.translators[0].value, translatorChanged);
    options($("llm-local"), info.llmModels, info.defaults.llmLocalModel, "llm-local-hint");
    options($("sfx"), info.sfxLevels, info.defaults.sfxLevel, "sfx-hint");
    info.models.forEach(function (model) {
      var label = document.createElement("label");
      label.className = "choice";
      var input = document.createElement("input");
      input.type = "checkbox";
      input.name = "model";
      input.value = model.part;
      input.checked = model.on;
      var text = document.createElement("span");
      text.textContent = model.label;
      var hint = document.createElement("small");
      hint.textContent = model.hint;
      text.appendChild(hint);
      label.appendChild(input);
      label.appendChild(text);
      $("models").appendChild(label);
    });
    $("sugoi-url").value = info.defaults.sugoiUrl;
    $("reachable").checked = !localPage();
    STEPS.forEach(function (step, index) {
      var item = document.createElement("li");
      var button = document.createElement("button");
      button.type = "button";
      button.id = "step-tab-" + (index + 1);
      var num = document.createElement("span");
      num.className = "num";
      num.textContent = String(index + 1);
      var name = document.createElement("span");
      name.className = "name";
      name.textContent = step.getAttribute("data-title");
      button.setAttribute("aria-label", "Step " + (index + 1) + ": " + step.getAttribute("data-title"));
      button.appendChild(num);
      button.appendChild(name);
      button.addEventListener("click", function () { if (index + 1 <= reached) go(index + 1); });
      item.appendChild(button);
      $("steps").appendChild(item);
    });
    $("back").addEventListener("click", function () { if (current > 1) go(current - 1); });
    // A problem said beside a field goes once the field is changed
    $("setup-form").addEventListener("input", function (event) {
      var next = event.target && event.target.nextElementSibling;
      while (next && !(next.classList && next.classList.contains("problem")) && next.tagName !== "LABEL" && next.tagName !== "INPUT") next = next.nextElementSibling;
      if (next && next.classList && next.classList.contains("problem")) next.textContent = "";
    });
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
    show("listen-set", info.asks.port || info.asks.reachable || fixed);
    translatorChanged();
    go(current);
  }

  /** Shows a step, marks the row on top, and puts the focus on its first field. */
  function go(step) {
    current = step;
    if (step > reached) reached = step;
    STEPS.forEach(function (panel, index) { panel.hidden = index + 1 !== step; });
    STEPS.forEach(function (panel, index) {
      var button = $("step-tab-" + (index + 1));
      if (index + 1 === step) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
      button.className = index + 1 < reached && index + 1 !== step ? "done" : "";
      button.disabled = index + 1 > reached;
    });
    $("back").hidden = step === 1;
    $("submit").textContent = step === STEPS.length ? "Save and start the server" : "Next";
    if (step === STEPS.length) fillReview();
    var first = STEPS[step - 1].querySelector("input:not([type=hidden]):not([disabled]), select, textarea");
    var visible = first;
    // The first field that shows: one in a hidden block is skipped
    Array.prototype.slice.call(STEPS[step - 1].querySelectorAll("input, select")).some(function (field) {
      if (field.offsetParent !== null) { visible = field; return true; }
      return false;
    });
    if (step === STEPS.length) visible = $("submit");
    if (visible && visible.focus) visible.focus();
  }

  function translatorChanged() {
    var chosen = picked("translator");
    [["deepl", "deepl-block", "deepl-need"], ["sugoi", "sugoi-block", "sugoi-need"], ["llm", "llm-block", "llm-need"]].forEach(function (part) {
      var needed = chosen === part[0];
      // The one the translator needs opens; the others stay folded, there to fill in or leave
      if (needed) $(part[1]).open = true;
      say(part[2], needed ? (part[0] === "llm" ? "— the model it runs" : "— needed for this translator") : "— optional");
    });
  }

  var CONTROL = /[\u0000-\u001f\u007f]/;
  function addressProblem(value, example) {
    if (CONTROL.test(value)) return "An address is one line, with no tabs — try something like " + example;
    try {
      var protocol = new URL(value).protocol;
      if (protocol === "http:" || protocol === "https:") return "";
    } catch (e) { /* said below */ }
    return "That isn't an http(s) address — try something like " + example;
  }
  function lineProblem(value, what) {
    return CONTROL.test(value) ? what + " is letters, digits and punctuation, on one line." : "";
  }

  /** Which step asks each answer, and where its problem is said. */
  var problemFields = {
    username: "username-problem", password: "password-problem", port: "port-problem",
    ocr: "ocr-problem", translator: "translator-problem",
    deeplKey: "deepl-problem", sugoiUrl: "sugoi-problem", llmUrl: "llm-url-problem", llmModel: "llm-model-problem",
    llmKey: "llm-key-problem", llmLocalModel: "llm-local-problem", sfxLevel: "sfx-problem",
  };
  var problemBlocks = { deeplKey: "deepl-block", sugoiUrl: "sugoi-block", llmUrl: "llm-block", llmModel: "llm-block", llmKey: "llm-block", llmLocalModel: "llm-block" };
  function clearProblems() {
    Object.keys(problemFields).forEach(function (name) { say(problemFields[name], ""); });
    say("again-problem", "");
    say("form-problem", "");
  }

  /** Checks one step's own answers, as the server will; says what is wrong beside each. */
  function stepProblems(step) {
    var problems = {};
    if (step === 1) {
      var name = $("username").value.trim();
      if (!/^[A-Za-z0-9._\-]{2,40}$/.test(name)) problems.username = "Two to forty letters, digits, dots, dashes or underscores.";
      if ($("password").value.length < 8) problems.password = "Eight characters or more.";
      else if ($("password").value !== $("password-again").value) problems.again = "These two don't match.";
      if (info.asks.port) {
        var port = Number($("port").value);
        if (!$("port").value.trim() || !(port >= 1 && port <= 65535 && Math.floor(port) === port)) problems.port = "A port is a whole number between 1 and 65535.";
      }
    }
    if (step === 2 && !picked("ocr")) problems.ocr = "Choose one of the OCR readers offered.";
    if (step === 3) {
      var chosen = picked("translator");
      if (!chosen) problems.translator = "Choose one of the translators offered.";
      var key = $("deepl-key").value.trim();
      if (chosen === "deepl" && !key) problems.deeplKey = "A key is needed to use DeepL.";
      else if (key && lineProblem(key, "A DeepL key")) problems.deeplKey = lineProblem(key, "A DeepL key");
      var sugoi = $("sugoi-url").value.trim();
      if (chosen === "sugoi" && !sugoi) problems.sugoiUrl = "An address is needed to use Sugoi — try something like " + info.defaults.sugoiUrl;
      // The address offered as an example isn't an answer unless Sugoi is chosen: left as it is, it is left out
      else if (sugoi && (chosen === "sugoi" || sugoi !== info.defaults.sugoiUrl) && addressProblem(sugoi, info.defaults.sugoiUrl)) problems.sugoiUrl = addressProblem(sugoi, info.defaults.sugoiUrl);
      var llmUrl = $("llm-url").value.trim();
      if (llmUrl && addressProblem(llmUrl, "http://127.0.0.1:11434/v1")) problems.llmUrl = addressProblem(llmUrl, "http://127.0.0.1:11434/v1");
      if (lineProblem($("llm-model").value, "A model name")) problems.llmModel = lineProblem($("llm-model").value, "A model name");
      if (lineProblem($("llm-key").value, "An API key")) problems.llmKey = lineProblem($("llm-key").value, "An API key");
    }
    return problems;
  }

  /** Says the problems where they belong, opening a folded block that holds one; answers the first one's place. */
  function sayProblems(problems) {
    var first = null;
    Object.keys(problems).forEach(function (name) {
      var id = name === "again" ? "again-problem" : problemFields[name] || "form-problem";
      say(id, problems[name]);
      if (problemBlocks[name]) $(problemBlocks[name]).open = true;
      first = first || id;
    });
    return first;
  }

  function answers() {
    var models = {};
    Array.prototype.slice.call(document.querySelectorAll("input[name=model]")).forEach(function (box) { models[box.value] = box.checked; });
    var chosen = picked("translator");
    var sugoi = $("sugoi-url").value.trim();
    var body = {
      admin: { username: $("username").value.trim(), password: $("password").value },
      ocr: picked("ocr"),
      translator: chosen,
      deeplKey: $("deepl-key").value,
      // The example address is only an answer when Sugoi is what was chosen
      sugoiUrl: chosen === "sugoi" || sugoi !== info.defaults.sugoiUrl ? sugoi : "",
      llmUrl: $("llm-url").value,
      llmModel: $("llm-model").value,
      llmKey: $("llm-key").value,
      llmLocalModel: $("llm-local").value,
      models: models,
      sfxLevel: $("sfx").value,
    };
    if (info.asks.port) body.port = $("port").value;
    if (info.asks.reachable) body.reachable = $("reachable").checked;
    return body;
  }

  function labelOf(choices, value) {
    var found = choices.filter(function (c) { return c.value === value; })[0];
    return found ? found.label : value;
  }

  /** The review: every answer, a key shown only as set or not. */
  function fillReview() {
    var body = answers();
    var rows = [["Admin account", body.admin.username]];
    if (info.asks.port) rows.push(["Port", body.port]);
    if (info.asks.reachable) rows.push(["Reachable from", body.reachable ? "other devices on the network" : "this machine only"]);
    rows.push(["OCR reader", labelOf(info.ocrs, body.ocr)]);
    rows.push(["Translator", labelOf(info.translators, body.translator)]);
    if (body.deeplKey.trim()) rows.push(["DeepL key", "•••••••• (hidden)"]);
    if (body.sugoiUrl) rows.push(["Sugoi", body.sugoiUrl]);
    if (body.llmUrl.trim()) {
      rows.push(["Language model", body.llmUrl.trim() + (body.llmModel.trim() ? ", " + body.llmModel.trim() : "")]);
      if (body.llmKey.trim()) rows.push(["Its API key", "•••••••• (hidden)"]);
    } else if (body.translator === "llm") rows.push(["Language model", labelOf(info.llmModels, body.llmLocalModel) + ", on this machine"]);
    rows.push(["Models", info.models.filter(function (m) { return body.models[m.part]; }).map(function (m) { return m.label; }).join(", ") || "none"]);
    rows.push(["Sound effects", labelOf(info.sfxLevels, body.sfxLevel)]);
    var list = $("review");
    list.textContent = "";
    rows.forEach(function (row) {
      var term = document.createElement("dt");
      term.textContent = row[0];
      var value = document.createElement("dd");
      value.textContent = row[1];
      list.appendChild(term);
      list.appendChild(value);
    });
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

  // Enter in any field, and the button, go to the next step; on the last they save
  $("setup-form").addEventListener("submit", function (event) {
    event.preventDefault();
    clearProblems();
    if (current < STEPS.length) {
      var first = sayProblems(stepProblems(current));
      if (first) { var field = $(first); if (field && field.scrollIntoView) field.scrollIntoView({ block: "center" }); return; }
      go(current + 1);
      return;
    }
    // Each step again: one gone back to from the row on top and changed (a password, say) wasn't checked on the way
    for (var step = 1; step < STEPS.length; step++) {
      var problems = stepProblems(step);
      if (Object.keys(problems).length > 0) {
        go(step);
        var place = $(sayProblems(problems));
        if (place && place.scrollIntoView) place.scrollIntoView({ block: "center" });
        return;
      }
    }
    var button = $("submit");
    button.disabled = true;
    post("/api/setup", answers(), key).then(function (res) {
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
        // Back to the earliest step with something wrong, said there
        var steps = Object.keys(problems).map(function (name) { return info.steps[name] || STEPS.length; });
        if (steps.length > 0) go(Math.min.apply(null, steps));
        var first = sayProblems(problems);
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
