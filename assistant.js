/*
  Ask Claude: chat with Claude about recipes and add the ones you like to the cookbook.

  Keys stay in this browser. The Claude API key and GitHub token are read from the gym tracker's saved settings
  (same site, stefand94.github.io, so the same localStorage), unless you paste your own into the panel's settings.
  The browser calls the Claude API directly with the official SDK (vendor/, bundled from @anthropic-ai/sdk), and
  saves a recipe by committing it to added-recipes.json in the cookbook repo, which app.js loads on every visit.

  Dev only: window.__cookbookClaudeMock = ({ system, messages }) => ({ reply, recipe }) answers instead of the API.
*/
(function () {
  "use strict";

  const MODEL = "claude-opus-5-5";
  const SDK_URL = "./vendor/anthropic-sdk-1.8.0.mjs";
  const REPO = { owner: "stefand94", repo: "stefans-cookbook", branch: "main", path: "added-recipes.json" };
  const GYM_KEY = "gym-tracker:v1";
  const OWN_KEY = "cookbook:claude";

  // ---------- Keys ----------

  const read = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
  const own = () => read(OWN_KEY);
  const gym = () => read(GYM_KEY);

  function setOwn(patch) {
    const next = { ...own(), ...patch };
    for (const k of Object.keys(next)) if (!next[k]) delete next[k];
    try { localStorage.setItem(OWN_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
  }

  function claudeKey() {
    if (own().key) return { value: own().key, from: "cookbook" };
    const g = gym().ai && gym().ai.key;
    return g ? { value: g, from: "gym" } : null;
  }

  function githubToken() {
    if (own().token) return { value: own().token, from: "cookbook" };
    const g = gym().settings && gym().settings.token;
    return g ? { value: g, from: "gym" } : null;
  }

  // ---------- Talking to Claude ----------

  class AskError extends Error {}

  let sdk = null;
  async function client(apiKey) {
    if (!sdk || sdk.key !== apiKey) {
      const { default: Anthropic } = await import(SDK_URL);
      // The key is the user's own, saved on this device; the browser talks to the API directly.
      sdk = { key: apiKey, client: new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1 }) };
    }
    return sdk.client;
  }

  function friendly(e) {
    if (e instanceof AskError) return e;
    const status = e && typeof e.status === "number" ? e.status : null;
    if (status === 401 || status === 403) return new AskError("Claude rejected the API key. Check it in settings (⚙︎).");
    if (status === 429) return new AskError("Too many requests right now. Try again in a minute.");
    if (status >= 500) return new AskError("Claude is busy right now. Try again in a moment.");
    if (status === 400) return new AskError("Claude couldn't take that request: " + (e.message || ""));
    if (!navigator.onLine) return new AskError("You're offline.");
    return new AskError("Couldn't reach Claude" + (e && e.message ? ": " + e.message : "."));
  }

  const sectionIds = () => window.Cookbook.book.sections.map((s) => s.id);

  function schema() {
    const amount = {
      type: "object",
      properties: { qty: { type: "number" }, unit: { type: "string" } },
      required: ["qty", "unit"],
      additionalProperties: false,
    };
    const ingredient = {
      anyOf: [
        {
          type: "object",
          description: "A sub-heading inside the ingredient list (e.g. 'For the dressing'); the rows after it belong to it.",
          properties: { group: { type: "string" } },
          required: ["group"],
          additionalProperties: false,
        },
        {
          type: "object",
          description: "An ingredient with an amount that scales with servings.",
          properties: {
            item: { type: "string", description: "Ingredient and its prep, e.g. 'Garlic, grated'." },
            qty: { type: "number", description: "Amount for the recipe's servings (the lower end if a range)." },
            qtyMax: { type: "number", description: "Upper end, only when the amount is a range." },
            unit: { type: "string", description: "'g', 'ml', a count word ('clove', 'tin', 'onion'), or '' for a plain count." },
            also: { ...amount, description: "Optional count shown after a weight, e.g. 150g (1 onion) is qty 150 g, also 1 onion." },
          },
          required: ["item", "qty", "unit"],
          additionalProperties: false,
        },
        {
          type: "object",
          description: "An ingredient with no measured amount; never scales.",
          properties: { item: { type: "string" }, text: { type: "string", description: "e.g. 'to taste', 'to serve'." } },
          required: ["item", "text"],
          additionalProperties: false,
        },
      ],
    };
    const recipe = {
      type: "object",
      properties: {
        section: { type: "string", enum: sectionIds() },
        id: { type: "string", description: "lowercase-with-dashes, not already used in the cookbook" },
        name: { type: "string" },
        uses: { type: "array", items: { type: "string" }, description: "Optional tags, e.g. ['Sauce', 'Marinade']." },
        servings: { type: "integer" },
        kcal: { type: "integer", description: "Estimated kcal per serving (the lower end if a range)." },
        kcalMax: { type: "integer", description: "Upper end, only when the estimate is a range." },
        kcalNote: { type: "string" },
        blurb: { type: "string" },
        yield: { ...amount, description: "Only for things like sauces: 'Makes about 200ml'." },
        ingredients: { type: "array", items: ingredient },
        method: { type: "array", items: { type: "string" } },
        notes: {
          type: "array",
          items: {
            type: "object",
            properties: { label: { type: "string" }, text: { type: "string" } },
            required: ["label", "text"],
            additionalProperties: false,
          },
        },
        serveWith: {
          type: "object",
          properties: { title: { type: "string" }, items: { type: "array", items: { type: "string" } } },
          required: ["title", "items"],
          additionalProperties: false,
        },
      },
      required: ["section", "id", "name", "servings", "kcal", "ingredients", "method"],
      additionalProperties: false,
    };
    return {
      type: "object",
      properties: {
        reply: { type: "string", description: "What you say to Stefan in the chat. Short; plain text." },
        recipe: { anyOf: [recipe, { type: "null" }] },
      },
      required: ["reply", "recipe"],
      additionalProperties: false,
    };
  }

  // Built once per chat so it stays the same on every turn (cached, and the conversation's prefix never changes).
  function systemPrompt() {
    const book = window.Cookbook.book;
    const list = book.sections.map((s) =>
      `## ${s.name} (section id: ${s.id})\n` +
      (s.recipes.length
        ? s.recipes.map((r) => `- [[${r.id}]] ${r.name}, ~${Array.isArray(r.kcal) ? r.kcal.join("–") : r.kcal} kcal`).join("\n")
        : "(none yet)")
    ).join("\n\n");
    const example = book.sections.flatMap((s) => s.recipes.map((r) => ({ ...r, section: s.id }))).find((r) => r.id === "chicken-shawarma-traybake")
      || book.sections.find((s) => s.recipes.length).recipes[0];
    const { diagram, added, ...exampleData } = example;

    return `You help Stefan find recipes and write them up for his cookbook website, "${book.title}". He chats with you from the site and taps "Add to cookbook" on a recipe he likes, so every recipe you send must be complete and ready to cook from.

How to answer:
- If he asks for ideas or the request is open, reply with 2-4 short ideas (a line each) and set recipe to null. Write the full recipe once he picks one, or straight away if he asked for a specific dish.
- Send one recipe at a time. When he asks for a change, send the whole updated recipe again.
- Keep reply short: a sentence or two about the dish or what you changed. The recipe itself is shown from the recipe field, so don't repeat it in reply.
- Set recipe to null when you are only chatting or answering a question.
- Don't write a recipe that is already in the cookbook (list below) unless he asks for a new version of one.

How his recipes are written:
- Metric only. Use g or ml for amounts; spoons go in ml (1 tbsp = 15 ml, 1 tsp = 5 ml). For whole things use a count word as the unit ("clove", "tin", "sprig") or give the weight with the count in also, e.g. qty 150, unit "g", also 1 "onion". Leave unit as "" for a plain count.
- servings is how many people the amounts are for. kcal is a realistic estimate per serving, worked out from the ingredients; use kcalNote to say what it includes (e.g. "without the rice").
- Ingredient item names include the prep: "Garlic, grated", "Red onion, finely sliced". Use {group} sub-headings when a dish has parts (a marinade, a sauce).
- Method steps are clear, practical sentences with times and temperatures (fan oven °C, air fryer where it helps). No filler, no hedging.
- notes are optional extras: { label: "Tip" | "Make ahead" | "Swap" ..., text }.
- To mention another recipe in the cookbook, write its id in double square brackets: [[nuoc-cham]], or [[nuoc-cham|the dipping sauce]] for your own wording. Only use ids from the list below.
- id: lowercase-with-dashes from the name, and not one already in the list.

Here is one of his recipes, as the data the site uses:
${JSON.stringify(exampleData, null, 1)}

The cookbook today:

${list}`;
  }

  async function ask(system, messages, signal) {
    if (window.__cookbookClaudeMock) {
      await new Promise((r) => setTimeout(r, 400));
      return window.__cookbookClaudeMock({ system, messages });
    }
    const key = claudeKey();
    if (!key) throw new AskError("Add your Claude API key in settings (⚙︎) first.");
    let res;
    try {
      const c = await client(key.value.trim());
      res = await c.beta.messages.create(
        {
          model: MODEL,
          max_tokens: 16000,
          // If a safety check declines, the API re-runs the request on the model Anthropic recommends instead.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          messages,
          output_config: { effort: "medium", format: { type: "json_schema", schema: schema() } },
        },
        { signal }
      );
    } catch (e) {
      throw friendly(e);
    }
    if (res.stop_reason === "refusal") throw new AskError("Claude wouldn't answer that one.");
    if (res.stop_reason === "max_tokens") throw new AskError("The answer came back cut short. Try asking for something simpler.");
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new AskError("Claude sent back something the cookbook couldn't read. Try again.");
    }
  }

  // ---------- Claude's recipe → the cookbook's recipe format ----------

  const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const num = (n) => typeof n === "number" && isFinite(n) && n > 0;

  function uniqueId(id, taken = () => false) {
    const base = slug(id) || "recipe";
    let out = base;
    for (let i = 2; window.Cookbook.hasId(out) || taken(out); i++) out = `${base}-${i}`;
    return out;
  }

  function toCookbook(r) {
    const ingredients = (r.ingredients || []).map((i) => {
      if (i.group) return { group: i.group };
      if (i.text != null || !num(i.qty)) return { item: i.item, text: i.text || "" };
      const out = { item: i.item, qty: num(i.qtyMax) && i.qtyMax > i.qty ? [i.qty, i.qtyMax] : i.qty };
      if (i.unit) out.unit = i.unit.trim();
      if (i.also && num(i.also.qty)) out.also = { qty: i.also.qty, unit: i.also.unit };
      return out;
    });
    const recipe = {
      section: sectionIds().includes(r.section) ? r.section : "mains",
      id: uniqueId(r.id || r.name),
      name: r.name,
      servings: Math.max(1, Math.round(r.servings) || 2),
      kcal: num(r.kcalMax) && r.kcalMax > r.kcal ? [r.kcal, r.kcalMax] : r.kcal,
      ingredients,
      method: (r.method || []).filter(Boolean),
    };
    if (r.uses && r.uses.length) recipe.uses = r.uses;
    if (r.kcalNote) recipe.kcalNote = r.kcalNote;
    if (r.blurb) recipe.blurb = r.blurb;
    if (r.yield && num(r.yield.qty)) recipe.yield = r.yield;
    if (r.notes && r.notes.length) recipe.notes = r.notes;
    if (r.serveWith && r.serveWith.items && r.serveWith.items.length) recipe.serveWith = r.serveWith;
    if (!recipe.name || !recipe.ingredients.length || !recipe.method.length || !num(recipe.servings)) return null;
    return recipe;
  }

  // ---------- Saving to GitHub ----------

  const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
  function b64encode(str) {
    let bin = "";
    for (const byte of new TextEncoder().encode(str)) bin += String.fromCharCode(byte);
    return btoa(bin);
  }

  async function gh(token, path, init = {}) {
    return fetch(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}${path}`, {
      ...init,
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
  }

  function githubProblem(status) {
    if (status === 401) return "GitHub rejected the token. Check it in settings (⚙︎).";
    if (status === 403 || status === 404)
      return `The GitHub token can't write to ${REPO.repo}. Give it Contents: Read and write on that repo, or paste one that can in settings (⚙︎).`;
    return `GitHub error ${status}.`;
  }

  // Read the file, add the recipe, write it back; if someone saved in between, read again and retry once.
  async function saveToRepo(recipe) {
    const token = githubToken();
    if (!token) throw new AskError("Add a GitHub token in settings (⚙︎) so recipes can be saved to the cookbook.");
    for (let attempt = 0; attempt < 2; attempt++) {
      let res = await gh(token.value, `/contents/${REPO.path}?ref=${REPO.branch}`);
      let sha, data = { recipes: [] };
      if (res.ok) {
        const file = await res.json();
        sha = file.sha;
        data = JSON.parse(b64decode(file.content));
      } else if (res.status !== 404) throw new AskError(githubProblem(res.status));
      // Another device may have saved a recipe with this id since the page loaded.
      const saved = { ...recipe, id: uniqueId(recipe.id, (id) => data.recipes.some((r) => r.id === id)) };
      data.recipes.push(saved);
      res = await gh(token.value, `/contents/${REPO.path}`, {
        method: "PUT",
        body: JSON.stringify({
          message: `Add recipe: ${saved.name}\n\nSaved from the cookbook's Ask Claude panel.`,
          content: b64encode(JSON.stringify(data, null, 2) + "\n"),
          branch: REPO.branch,
          ...(sha ? { sha } : {}),
        }),
      });
      if (res.ok) return saved;
      if (!(res.status === 409 || res.status === 422) || attempt) throw new AskError(githubProblem(res.status));
    }
  }

  async function checkToken(token) {
    const res = await gh(token, "");
    if (!res.ok) throw new AskError(res.status === 404 ? `This token can't see ${REPO.repo}.` : githubProblem(res.status));
    const repo = await res.json();
    if (repo.permissions && !repo.permissions.push) throw new AskError("The token can read the repo but not write to it. Give it Contents: Read and write.");
  }

  // ---------- Panel ----------

  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c.nodeType ? c : document.createTextNode(c));
    }
    return node;
  };

  let system = null; // fixed for the length of one chat
  let history = []; // { role, content } as sent to Claude
  let busy = null; // AbortController while waiting

  const log = el("div", { class: "ask-log", "aria-live": "polite" });
  const input = el("textarea", { rows: "2", placeholder: "Ask for a recipe… e.g. a high-protein chicken traybake for 4", "aria-label": "Message to Claude" });
  const sendBtn = el("button", { type: "submit", class: "primary" }, "Send");
  const status = el("p", { class: "ask-status", hidden: true });
  const form = el("form", { class: "ask-compose", onsubmit: (e) => { e.preventDefault(); send(); } }, input, sendBtn);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });

  const settings = el("div", { class: "ask-settings", hidden: true });
  const chat = el("div", { class: "ask-chat" }, log, status, form);

  const settingsBtn = el("button", { type: "button", class: "icon", "aria-label": "Settings", title: "Settings", onclick: () => showSettings(settings.hidden) }, "⚙︎");
  const newBtn = el("button", { type: "button", class: "ghost", onclick: () => reset() }, "New chat");
  const dialog = el("dialog", { class: "ask", "aria-labelledby": "ask-title" },
    el("header", { class: "ask-head" },
      el("h2", { id: "ask-title" }, "Ask Claude"),
      newBtn,
      settingsBtn,
      el("button", { type: "button", class: "icon", "aria-label": "Close", title: "Close", onclick: () => dialog.close() }, "✕")
    ),
    chat,
    settings
  );
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });

  function bubble(who, ...content) {
    const node = el("div", { class: "msg " + who }, ...content);
    log.append(node);
    node.scrollIntoView({ block: "end", behavior: "smooth" });
    return node;
  }

  function greet() {
    const key = claudeKey();
    bubble("claude",
      el("p", {}, "What do you fancy cooking? Ask for a dish, a few ideas, or something that uses what's in the fridge. When a recipe looks right, add it to the cookbook."),
      key ? null : el("p", { class: "warn" }, "No Claude API key found on this device yet. Add one in settings (⚙︎).")
    );
  }

  function reset() {
    if (busy) busy.abort();
    history = [];
    system = null;
    log.replaceChildren();
    greet();
    input.focus();
  }

  function setBusy(on) {
    sendBtn.textContent = on ? "Stop" : "Send";
    sendBtn.type = on ? "button" : "submit";
    sendBtn.onclick = on ? () => busy && busy.abort() : null;
    input.disabled = on;
  }

  async function send() {
    const text = input.value.trim();
    if (!text || busy) return;
    input.value = "";
    if (!system) system = systemPrompt();
    bubble("me", el("p", {}, text));
    history.push({ role: "user", content: text });

    busy = new AbortController();
    setBusy(true);
    const started = Date.now();
    const waiting = bubble("claude pending", el("p", {}, "Claude is writing…"));
    const tick = setInterval(() => {
      waiting.firstChild.textContent = `Claude is writing… ${Math.round((Date.now() - started) / 1000)}s`;
    }, 1000);

    try {
      const answer = await ask(system, history, busy.signal);
      history.push({ role: "assistant", content: JSON.stringify(answer) });
      waiting.remove();
      showAnswer(answer);
    } catch (e) {
      waiting.remove();
      history.pop(); // leave the conversation as it was, so the same question can be asked again
      bubble("claude error", el("p", {}, busy.signal.aborted ? "Stopped." : friendly(e).message));
      input.value = text;
    } finally {
      clearInterval(tick);
      busy = null;
      setBusy(false);
      input.focus();
    }
  }

  function showAnswer(answer) {
    const recipe = answer.recipe ? toCookbook(answer.recipe) : null;
    const node = bubble("claude", ...String(answer.reply || "").split(/\n+/).filter(Boolean).map((p) => el("p", {}, p)));
    if (!recipe) return;

    const preview = window.Cookbook.preview(recipe);
    preview.open = true;
    const select = el("select", { "aria-label": "Section" },
      window.Cookbook.book.sections.map((s) => el("option", { value: s.id, selected: s.id === recipe.section }, s.name)));
    const addBtn = el("button", { type: "button", class: "primary" }, "Add to cookbook");
    const note = el("span", { class: "add-note" });
    addBtn.onclick = async () => {
      addBtn.disabled = select.disabled = true;
      addBtn.textContent = "Saving…";
      note.textContent = "";
      try {
        const saved = await saveToRepo({ ...recipe, section: select.value });
        window.Cookbook.add(saved);
        addBtn.textContent = "Added ✓";
        note.replaceChildren("In the cookbook now. ", el("a", { href: "#" + saved.id, onclick: () => dialog.close() }, "Open it"),
          ". Other devices see it once GitHub Pages has redeployed (a minute or two).");
      } catch (e) {
        addBtn.disabled = select.disabled = false;
        addBtn.textContent = "Add to cookbook";
        note.textContent = (e instanceof AskError ? e : new AskError("Couldn't save: " + e.message)).message;
        note.classList.add("warn");
      }
    };
    node.append(
      el("div", { class: "proposal" }, preview,
        el("div", { class: "proposal-actions" }, el("label", {}, "Goes in ", select), addBtn, note))
    );
    node.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  // ---------- Settings ----------

  function showSettings(on) {
    settings.hidden = !on;
    chat.hidden = on;
    settingsBtn.setAttribute("aria-pressed", String(on));
    if (on) renderSettings();
  }

  function keyField({ label, current, placeholder, onSave, onClear, check, help }) {
    const field = el("input", { type: "password", placeholder, autocomplete: "off", spellcheck: "false" });
    const msg = el("p", { class: "small" });
    const save = el("button", { type: "button", class: "primary", onclick: async () => {
      const v = field.value.trim();
      if (!v) return;
      save.disabled = true;
      msg.className = "small";
      msg.textContent = "Checking…";
      try {
        await check(v);
        onSave(v);
        renderSettings();
      } catch (e) {
        msg.className = "small warn";
        msg.textContent = friendly(e).message;
        save.disabled = false;
      }
    } }, "Save & check");
    const sourceText = !current ? "Not set on this device."
      : current.from === "gym" ? "Using the one saved in your gym tracker."
      : "Using the one saved in the cookbook.";
    return el("section", {},
      el("h3", {}, label),
      el("p", { class: "small" + (current ? " ok" : "") }, (current ? "✓ " : "") + sourceText),
      el("div", { class: "row" }, field, save),
      current && current.from === "cookbook" ? el("button", { type: "button", class: "ghost", onclick: () => { onClear(); renderSettings(); } }, "Remove (go back to the gym tracker's)") : null,
      msg,
      help
    );
  }

  function renderSettings() {
    settings.replaceChildren(
      el("p", {}, "Keys are kept only in this browser on this device. If the gym tracker is open in the same browser, the cookbook uses its keys; paste one here to use a different one."),
      keyField({
        label: "Claude API key",
        current: claudeKey(),
        placeholder: "sk-ant-…",
        check: async (v) => { await (await client(v)).models.retrieve(MODEL); },
        onSave: (v) => setOwn({ key: v }),
        onClear: () => setOwn({ key: "" }),
      }),
      keyField({
        label: "GitHub token",
        current: githubToken(),
        placeholder: "github_pat_…",
        check: checkToken,
        onSave: (v) => setOwn({ token: v }),
        onClear: () => setOwn({ token: "" }),
        help: el("p", { class: "small" },
          `Saving a recipe commits it to ${REPO.path} in ${REPO.owner}/${REPO.repo}. The token needs Contents: Read and write on that repo. `,
          "Easiest: on GitHub, edit the gym tracker's fine-grained token (Settings → Developer settings → Fine-grained tokens) and add ",
          el("b", {}, REPO.repo), " to its repositories."
        ),
      }),
      el("button", { type: "button", onclick: () => showSettings(false) }, "Back to chat")
    );
  }

  // ---------- Boot ----------

  function boot() {
    document.body.append(dialog);
    const open = el("button", { type: "button", class: "ask-open", onclick: () => {
      if (!log.childElementCount) greet();
      dialog.showModal();
      input.focus();
    } }, "Ask Claude");
    document.querySelector(".toolbar").append(open);
  }

  if (window.Cookbook) boot();
  else document.addEventListener("cookbook:ready", boot, { once: true });
})();
