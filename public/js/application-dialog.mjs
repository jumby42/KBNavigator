const styles = {
  info: { icon: "bi-info-circle", color: "text-info-emphasis", action: "btn-primary" },
  warning: { icon: "bi-exclamation-triangle", color: "text-warning-emphasis", action: "btn-primary" },
  danger: { icon: "bi-exclamation-octagon", color: "text-danger-emphasis", action: "btn-danger" }
};

let activeDialog = null;

export function guardModalChanges(element, modal, { hasChanges, isPending }) {
  let discarding = false;
  let reviewing = false;
  element.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.target.closest("dialog")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    modal.hide();
  }, true);
  element.addEventListener("hide.bs.modal", async (event) => {
    if (discarding) return;
    if (isPending() || reviewing) {
      event.preventDefault();
      return;
    }
    if (!hasChanges()) return;
    event.preventDefault();
    reviewing = true;
    try {
      if (await showApplicationDialog({
        title: "Discard unsaved changes?",
        message: "Your edits will be lost if you close this form.",
        confirmLabel: "Discard changes",
        cancelLabel: "Keep editing",
        tone: "warning",
        trigger: element.contains(document.activeElement) ? document.activeElement : element
      })) {
        discarding = true;
        modal.hide();
      }
    } finally {
      discarding = false;
      reviewing = false;
    }
  });
}

// Resolves to true for a confirmation, the entered text for a form, or null on dismissal.
export function showApplicationDialog({
  title, message = "", sections = [], confirmLabel, cancelLabel = "Cancel", tone = "info",
  field, trigger = document.activeElement, replacementTrigger, onAccept
}) {
  if (activeDialog) return Promise.resolve(null);

  const dialog = document.createElement("dialog");
  dialog.className = "kbn-application-dialog text-body bg-body border rounded shadow";
  dialog.setAttribute("aria-labelledby", "applicationDialogTitle");
  dialog.innerHTML = `<form class="kbn-application-dialog-form">
    <header class="d-flex align-items-start gap-2 border-bottom px-3 py-3">
      <i aria-hidden="true"></i>
      <h2 class="h5 mb-0" id="applicationDialogTitle"></h2>
    </header>
    <div class="kbn-application-dialog-body vstack gap-3 px-3 py-3"></div>
    <footer class="d-flex flex-wrap justify-content-end gap-2 border-top px-3 py-3">
      <button type="button" class="btn btn-outline-secondary" data-dialog-cancel></button>
      <button type="submit" class="btn" data-dialog-submit></button>
    </footer>
  </form>`;

  const appearance = styles[tone] || styles.info;
  dialog.querySelector("i").className = `bi ${appearance.icon} ${appearance.color}`;
  const heading = dialog.querySelector("h2");
  heading.textContent = title;
  const body = dialog.querySelector(".kbn-application-dialog-body");
  if (message) {
    const description = document.createElement("p");
    description.id = "applicationDialogDescription";
    description.className = "mb-0";
    description.textContent = message;
    dialog.setAttribute("aria-describedby", description.id);
    body.append(description);
  }
  for (const { heading, description, items = [] } of sections) {
    const section = document.createElement("section");
    const label = document.createElement("h3");
    label.className = "h6 mb-2";
    label.textContent = heading;
    section.append(label);
    if (description) {
      const paragraph = document.createElement("p");
      paragraph.className = "mb-0";
      paragraph.textContent = description;
      section.append(paragraph);
    }
    if (items.length) {
      const list = document.createElement("ul");
      list.className = "mb-0";
      for (const text of items) {
        const item = document.createElement("li");
        item.textContent = text;
        list.append(item);
      }
      section.append(list);
    }
    body.append(section);
  }

  const form = dialog.querySelector("form");
  let input;
  let fieldError;
  if (field) {
    form.noValidate = true;
    const label = document.createElement("label");
    label.className = "form-label mb-0";
    label.htmlFor = "applicationDialogInput";
    label.textContent = field.label;
    input = document.createElement(field.multiline ? "textarea" : "input");
    input.id = label.htmlFor;
    input.className = "form-control";
    input.value = field.value ?? "";
    input.required = Boolean(field.required);
    fieldError = document.createElement("div");
    fieldError.className = "small text-danger-emphasis";
    fieldError.id = "applicationDialogInputError";
    fieldError.setAttribute("role", "status");
    input.setAttribute("aria-describedby", fieldError.id);
    const wrapper = document.createElement("div");
    wrapper.className = "vstack gap-2";
    wrapper.append(label, input, fieldError);
    body.append(wrapper);
  }
  const cancel = dialog.querySelector("[data-dialog-cancel]");
  cancel.textContent = cancelLabel;
  cancel.hidden = !cancelLabel;
  cancel.addEventListener("click", () => dialog.close());
  const submit = dialog.querySelector("[data-dialog-submit]");
  submit.classList.add(appearance.action);
  submit.textContent = confirmLabel;

  const structured = sections.length > 0;
  if (structured) heading.tabIndex = -1;
  (input || (structured ? heading : cancelLabel ? cancel : submit)).autofocus = true;
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") event.stopPropagation();
  });

  return new Promise((resolve) => {
    let value = null;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!dialog.open || submit.disabled) return;
      if (input?.required && !input.value.trim()) {
        input.setAttribute("aria-invalid", "true");
        fieldError.textContent = "Enter " + field.label.toLowerCase() + ".";
        input.focus();
        return;
      }
      submit.disabled = true;
      value = input ? input.value : true;
      // A download uses the confirm click directly so browser popup rules still apply.
      try {
        onAccept?.();
      } finally {
        dialog.close();
      }
    });
    input?.addEventListener("input", () => {
      input.removeAttribute("aria-invalid");
      fieldError.textContent = "";
    });
    dialog.addEventListener("close", () => {
      activeDialog = null;
      dialog.remove();
      const focusTarget = trigger?.isConnected ? trigger : replacementTrigger?.();
      focusTarget?.focus();
      resolve(value);
    }, { once: true });
    // Keep focus within an already-open Bootstrap dialog when it owns the action.
    const parent = trigger?.closest(".modal.show") || document.body;
    parent.append(dialog);
    activeDialog = dialog;
    dialog.showModal();
  });
}
