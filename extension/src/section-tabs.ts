/**
 * The options page's sections as tabs: one panel at a time, so a section is never below the fold.
 *
 * The markup carries the first state (the first tab selected, every other panel `hidden="until-found"`), so nothing
 * shows all at once before this runs. Selection follows focus, as a radio group does: arrowing to a tab shows its panel.
 * Chrome's `focusgroup` moves focus between the tabs with the arrow keys; a Chrome without it gets the same from the
 * roving tabindex here. A hidden panel stays findable with find-in-page, which selects its tab when it finds something.
 */

/** Whether this Chrome has `focusgroup`, which does the arrow keys and Tab stop by itself. */
const nativeFocusgroup = Object.hasOwn(HTMLElement.prototype, "focusGroup");

/** Makes the tabs of one tablist switch their panels. */
export function setUpSectionTabs(tablist: HTMLElement): void {
  const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panelOf = (tab: HTMLButtonElement): HTMLElement | null =>
    document.querySelector<HTMLElement>(`[role="tabpanel"][aria-labelledby="${CSS.escape(tab.id)}"]`);

  function select(chosen: HTMLButtonElement): void {
    for (const tab of tabs) {
      const on = tab === chosen;
      tab.setAttribute("aria-selected", String(on));
      // Entering the group lands on the chosen tab, not the last one focused (find-in-page selects without focus)
      tab.toggleAttribute("focusgroupstart", on);
      if (!nativeFocusgroup) tab.tabIndex = on ? 0 : -1;
      const panel = panelOf(tab);
      if (!panel) continue;
      if (on) panel.removeAttribute("hidden");
      else panel.setAttribute("hidden", "until-found");
    }
  }

  // Selection follows focus; a click focuses the tab too, so this covers both
  tablist.addEventListener("focusin", (event) => {
    const tab = (event.target as Element).closest<HTMLButtonElement>('[role="tab"]');
    if (tab && tabs.includes(tab)) select(tab);
  });
  tablist.addEventListener("click", (event) => {
    const tab = (event.target as Element).closest<HTMLButtonElement>('[role="tab"]');
    if (tab && tabs.includes(tab)) select(tab);
  });

  // Find-in-page found something in a hidden panel: its tab becomes the chosen one
  for (const tab of tabs) panelOf(tab)?.addEventListener("beforematch", () => select(tab));

  if (!nativeFocusgroup) {
    tablist.addEventListener("keydown", (event) => {
      const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
      if (at < 0) return;
      const next =
        event.key === "ArrowRight" ? (at + 1) % tabs.length
        : event.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length
        : event.key === "Home" ? 0
        : event.key === "End" ? tabs.length - 1
        : -1;
      if (next < 0) return;
      event.preventDefault();
      tabs[next]!.focus();
    });
  }

  select(tabs.find((tab) => tab.getAttribute("aria-selected") === "true") ?? tabs[0]!);
}
