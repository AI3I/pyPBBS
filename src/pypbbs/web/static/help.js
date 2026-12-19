// (?) help indicators, as in the pyCluster System Operator Console.
// Any field whose label, control or form row has a title gets a small "?" after its label;
// hovering, focusing or clicking it shows the help text in a popup.
(function () {
  const pop = document.createElement("div");
  pop.id = "controlHelp";
  pop.hidden = true;
  pop.setAttribute("role", "tooltip");
  document.body.appendChild(pop);
  let active = null;

  function hide() {
    pop.hidden = true;
    if (active) active.removeAttribute("aria-describedby");
    active = null;
  }

  function show(indicator) {
    hide();
    active = indicator;
    indicator.setAttribute("aria-describedby", "controlHelp");
    pop.textContent = indicator.dataset.help;
    pop.hidden = false;
    const r = indicator.getBoundingClientRect();
    pop.style.left = Math.max(12, Math.min(r.left, window.innerWidth - pop.offsetWidth - 12)) + "px";
    pop.style.top = Math.max(12, Math.min(r.bottom + 8, window.innerHeight - pop.offsetHeight - 12)) + "px";
  }

  function labelFor(control) {
    if (control.matches("label")) return control;
    if (control.labels && control.labels[0]) return control.labels[0];
    const row = control.closest(".form-row, .field");
    return row ? row.querySelector("label") : null;
  }

  function addIndicators() {
    document.querySelectorAll("label[title], input[title], select[title], textarea[title], .form-row[title], .field[title]").forEach((control) => {
      if (control.closest("#view-login, #login, .gate")) return;
      const host = control.matches(".form-row, .field") ? control.querySelector("label") : labelFor(control);
      if (!host || host.querySelector(".help-indicator")) return;
      const tip = control.getAttribute("title") || host.getAttribute("title");
      if (!tip) return;
      const indicator = document.createElement("span");
      indicator.className = "help-indicator";
      indicator.textContent = "?";
      indicator.dataset.help = tip;
      indicator.setAttribute("aria-label", tip);
      indicator.tabIndex = 0;
      indicator.setAttribute("role", "button");
      indicator.addEventListener("mouseenter", () => show(indicator));
      indicator.addEventListener("mouseleave", hide);
      indicator.addEventListener("focus", () => show(indicator));
      indicator.addEventListener("blur", hide);
      indicator.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); show(indicator); });
      indicator.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); show(indicator); }
      });
      host.appendChild(indicator);
      // The (?) now carries the help; drop the duplicate native tooltips around it.
      [control, host, control.closest(".form-row, .field")].forEach((n) => n && n.removeAttribute("title"));
    });
  }

  window.addHelpIndicators = addIndicators;
  addIndicators();
  new MutationObserver(addIndicators).observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ["title"]});
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
  document.addEventListener("click", (e) => { if (!e.target.closest(".help-indicator")) hide(); });
  window.addEventListener("resize", hide);
  document.addEventListener("scroll", hide, true);
})();
