import { showApplicationDialog } from "./application-dialog.mjs";
import { apiRequest } from "./session.mjs";
import { buildButton, escapeHtml, formatDateTime } from "./ui.mjs";

const NEW_PATH = "?new-path";
const SKIP = "?skip";
const state = { list: [], selected: new Set(), search: "", sort: "newest", request: 0 };

function post(endpoint, body) {
  return apiRequest("/api/admin/" + endpoint, { method: "POST", body: JSON.stringify(body) });
}

export async function reviewDeletion(paths, trigger) {
  const plans = [];
  for (const path of paths) {
    const plan = await post("delete-plan", { path });
    if (!plan.ok) throw new Error(plan.message || "Could not check what will be deleted.");
    plans.push(plan);
  }
  const solutions = [...new Set(plans.flatMap((plan) => plan.solutions))];
  const questions = [...new Set(plans.flatMap((plan) => plan.questions))];
  const nodes = [...new Set(plans.flatMap((plan) => plan.removedNodes))];
  if (trigger && !trigger.isConnected) return null;
  const multipleBranches = paths.length !== 1;
  const confirmed = await showApplicationDialog({
    title: multipleBranches ? "Delete selected branches?" : "Delete branch?",
    message: "Review what will be removed from the knowledge tree.",
    sections: [
      {
        heading: `Tree nodes permanently removed (${nodes.length})`,
        items: nodes,
      },
      {
        heading: `Items recoverable from Trash (${solutions.length + questions.length})`,
        items: [...solutions, ...questions],
        description: "These items retain their drafts, submissions, revision history and attachments."
      }
    ],
    tone: "danger",
    confirmLabel: multipleBranches ? "Delete selected branches" : "Delete branch",
    trigger
  });
  return confirmed && (!trigger || trigger.isConnected) ? plans : null;
}

function createDialog(title, trigger, contents) {
  const dialog = document.createElement("dialog");
  dialog.className = "kbn-trash-dialog bg-body text-body border rounded shadow";
  dialog.setAttribute("aria-labelledby", "trashDialogTitle");
  dialog.innerHTML = `<h2 id="trashDialogTitle" class="h5">${escapeHtml(title)}</h2>
    <div class="kbn-trash-dialog-body vstack gap-3">${contents}</div>
    <div class="kbn-trash-dialog-actions d-flex flex-wrap justify-content-end gap-2 mt-3"></div>`;
  const actions = dialog.querySelector(".kbn-trash-dialog-actions");
  actions.append(buildButton("Close", "btn-outline-secondary", () => dialog.close()));
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") event.stopPropagation();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    (trigger.isConnected ? trigger : document.querySelector('input[aria-label="Search Trash"]'))?.focus();
  });
  document.getElementById("adminOverlay").append(dialog);
  dialog.showModal();
  return { dialog, actions, body: dialog.querySelector(".kbn-trash-dialog-body") };
}

async function previewEntry(entry, trigger) {
  const { dialog, body } = createDialog(entry.name, trigger, '<p role="status">Loading solution preview…</p>');
  try {
    const result = await apiRequest("/api/admin/trash/preview?id=" + encodeURIComponent(entry.id));
    if (!dialog.open) return;
    if (result.ok) body.innerHTML = result.html || '<p class="text-body-secondary">This solution is empty.</p>';
    else body.textContent = result.message || "Could not load the solution preview.";
  } catch {
    if (dialog.open) body.textContent = "Could not load the solution preview.";
  }
}

function destinationGroups(root) {
  function choices(node) {
    if (node.type !== "node") return [];
    const children = node.children || [];
    return children.length ? children.flatMap(choices) : [node.path];
  }
  return (root?.children || []).map((topic) => ({ name: topic.label, choices: choices(topic) }))
    .filter((group) => group.choices.length);
}

function restoreFields(entry, index, groups, canSkip, invalidatePlan) {
  const fieldset = document.createElement("fieldset");
  fieldset.className = "border rounded p-2";
  const fieldId = "trash-destination-" + index;
  fieldset.innerHTML = `<legend class="float-none w-auto fs-6 mb-0 px-1">${escapeHtml(entry.name)}</legend>
    <p class="small text-body-secondary mb-2">Original location: ${escapeHtml(entry.originalPath)}</p>
    <label for="${fieldId}" class="form-label">Destination</label>
    <select id="${fieldId}" class="form-select">
      <option value="" selected disabled hidden>Choose a destination</option>
    </select>
    <div data-new-path class="mt-3" hidden>
      <div data-questions class="vstack gap-3"></div>
    </div>
    <div data-answer class="mt-3" hidden>
      <label for="${fieldId}-answer" class="form-label">New answer name</label>
      <input id="${fieldId}-answer" class="form-control" maxlength="255" type="text">
      <label class="form-check mt-2">
        <input type="checkbox" class="form-check-input" data-auto-rename>
        Choose an available name if the destination is taken
      </label>
    </div>
    <div class="small mt-2" data-restore-status role="status"></div>`;
  const select = fieldset.querySelector("select");
  const pathFields = fieldset.querySelector("[data-new-path]");
  const questionList = fieldset.querySelector("[data-questions]");
  const answer = fieldset.querySelector("input");
  const autoRename = fieldset.querySelector("[data-auto-rename]");
  answer.value = entry.name;
  select.append(new Option("Build a new path", NEW_PATH));
  for (const group of groups) {
    const section = document.createElement("optgroup");
    section.label = group.name;
    for (const questionPath of group.choices) {
      section.append(new Option(questionPath.split("/").join(" / "), questionPath));
    }
    select.append(section);
  }
  if (canSkip) select.append(new Option("Skip this solution", SKIP));

  const steps = [];
  let nextId = 0;
  const addStep = (focus = true) => {
    const id = fieldId + "-question-" + nextId++;
    const step = document.createElement("fieldset");
    step.className = "border-start ps-2";
    const isTopic = !steps.length;
    step.innerHTML = `<legend class="fs-6 mb-1">${isTopic ? "New topic" : "Follow-up question"}</legend>
      <label for="${id}-name" class="form-label">${isTopic ? "Topic name" : "Answer leading to this question"}</label>
      <input id="${id}-name" class="form-control mb-2" type="text" maxlength="255">
      <label for="${id}-text" class="form-label">Question text</label>
      <textarea id="${id}-text" rows="2" class="form-control"></textarea>`;
    const name = step.querySelector("input");
    const text = step.querySelector("textarea");
    const fields = { name, text };
    if (!isTopic) {
      step.append(buildButton("Remove follow-up question", "btn-outline-secondary btn-sm mt-2", () => {
        const index = steps.indexOf(fields);
        steps.splice(index, 1);
        step.remove();
        (steps[index]?.name || add).focus();
        invalidatePlan();
      }));
    }
    steps.push(fields);
    questionList.append(step);
    if (focus) {
      name.focus();
      invalidatePlan();
    }
  };
  const add = buildButton("Add follow-up question", "btn-outline-secondary btn-sm mt-2", addStep);
  pathFields.append(add);
  addStep(false);
  if (!groups.length) select.value = NEW_PATH;

  function showChoice() {
    pathFields.hidden = select.value !== NEW_PATH;
    fieldset.querySelector("[data-answer]").hidden = !select.value || select.value === SKIP;
  }
  showChoice();
  select.addEventListener("change", () => {
    showChoice();
    invalidatePlan();
  });
  fieldset.addEventListener("input", invalidatePlan);

  return {
    id: entry.id, name: entry.name, fieldset, message: fieldset.querySelector("[data-restore-status]"),
    selection() {
      let destination;
      if (select.value === NEW_PATH) {
        destination = {
          kind: "new-path", answerName: answer.value, autoRename: autoRename.checked,
          questions: steps.map(({ name, text }) => ({ name: name.value, text: text.value }))
        };
      } else if (select.value && select.value !== SKIP) {
        destination = { kind: "existing-question", answerName: answer.value, path: select.value, autoRename: autoRename.checked };
      }
      return { id: entry.id, destination, skip: select.value === SKIP };
    }
  };
}

function restoreEntries(entries, root, trigger, afterChange) {
  const groups = destinationGroups(root());
  const { dialog, actions, body } = createDialog("Restore items from Trash", trigger,
    '<p class="mb-0">Add the solution as a new answer to a question without answers, or build a new path.</p>');
  dialog.classList.add("kbn-trash-restore");
  const fields = entries.map((entry, index) => restoreFields(entry, index, groups, entries.length > 1, invalidatePlan));
  body.append(...fields.map(({ fieldset }) => fieldset));
  const status = document.createElement("p");
  status.className = "small mb-0";
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  const outcomes = document.createElement("ul");
  outcomes.className = "mb-0 ps-3";
  outcomes.hidden = true;
  body.append(status, outcomes);
  const readSelections = () => fields.map((field) => field.selection());
  const close = actions.querySelector("button");
  close.textContent = "Cancel";
  dialog.addEventListener("cancel", (event) => {
    if (close.disabled) event.preventDefault();
  });
  let plan;
  let submitting = false;
  const edit = buildButton("Edit destinations", "btn-outline-secondary", () => {
    invalidatePlan();
    fields[0].fieldset.querySelector("select").focus();
  });
  edit.hidden = true;
  const confirm = buildButton("Restore ready items", "btn-primary", async () => {
    if (!plan || submitting) return;
    submitting = true;
    close.disabled = edit.disabled = confirm.disabled = true;
    for (const { fieldset } of fields) fieldset.disabled = true;
    try {
      const result = await post("trash/restore-bulk", { entries: readSelections(), planVersion: plan });
      if (!dialog.open) return;
      if (!Array.isArray(result.results)) throw new Error(result.message || "Could not restore the selected solutions.");
      showOutcomes(result.results, true);
      status.textContent = summarize(result.results, "restored");
      const restoredPaths = result.results.filter(({ status }) => status === "restored")
        .map(({ destination }) => destination);
      const restored = restoredPaths.length > 0;
      confirm.hidden = true;
      edit.hidden = restored || !result.ok;
      edit.disabled = false;
      if (!edit.hidden) {
        for (const { fieldset } of fields) fieldset.disabled = false;
      }
      close.textContent = "Close";
      if (restored) {
        const revealRestoredAnswer = await afterChange(restoredPaths);
        if (revealRestoredAnswer) dialog.addEventListener("close", revealRestoredAnswer, { once: true });
      }
      close.disabled = false;
      status.focus();
    } catch (error) {
      invalidatePlan();
      status.textContent = error.message;
      close.disabled = false;
      for (const { fieldset } of fields) fieldset.disabled = false;
      status.focus();
    } finally {
      submitting = false;
    }
  });
  const review = buildButton("Review restoration", "btn-outline-primary", async () => {
    if (submitting) return;
    submitting = true;
    confirm.hidden = true;
    review.disabled = true;
    status.textContent = "Checking destinations…";
    try {
      const choices = readSelections();
      const result = await post("trash/restore-plan", { entries: choices });
      if (!dialog.open || JSON.stringify(choices) !== JSON.stringify(readSelections())) return;
      if (!result.ok) throw new Error(result.message || "Could not check destinations.");
      const hasReady = result.results.some(({ status }) => status === "ready");
      if (hasReady) {
        plan = result.planVersion;
        for (const { fieldset } of fields) fieldset.hidden = true;
        showOutcomes(result.results);
        status.textContent = "Review where each item will be restored.";
        review.hidden = true;
        edit.hidden = edit.disabled = confirm.hidden = confirm.disabled = false;
      } else {
        status.textContent = "Choose at least one eligible destination.";
        for (const row of result.results) fields.find(({ id }) => row.id === id).message.textContent = row.message;
      }
      status.focus();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submitting = false;
      review.disabled = false;
    }
  });
  function showOutcomes(rows, complete = false) {
    outcomes.replaceChildren(...rows.map((row) => {
      const item = document.createElement("li");
      const name = document.createElement("strong");
      const detail = document.createElement("div");
      name.textContent = fields.find(({ id }) => row.id === id).name;
      const path = row.destination?.split("/").join(" / ");
      detail.textContent = row.status === "ready" ? ["Restore to " + path, row.message].filter(Boolean).join(". ") :
        row.status === "restored" ? "Restored to " + path : row.message;
      item.append(name, detail);
      return item;
    }));
    outcomes.hidden = false;
    if (complete) body.scrollTop = 0;
  }

  function invalidatePlan() {
    plan = null;
    confirm.hidden = edit.hidden = outcomes.hidden = true;
    review.hidden = false;
    close.textContent = "Cancel";
    status.textContent = "";
    for (const { fieldset, message } of fields) {
      fieldset.hidden = false;
      message.textContent = "";
    }
  }
  confirm.hidden = true;
  actions.append(review, edit, confirm);
  fields[0].fieldset.querySelector("select").focus();
}

function summarize(results, completed) {
  const count = (status) => results.filter((row) => row.status === status).length;
  return count(completed) + " " + completed + " · " + count("failed") + " failed · " + count("skipped") + " skipped" +
    (count("uncertain") ? " · " + count("uncertain") + " uncertain" : "");
}

async function purgeEntries(entries, afterChange, status, trigger) {
  if (state.purging) return;
  state.purging = true;
  try {
    const ids = entries.map(({ id }) => id);
    const plan = await post("trash/purge-plan", { ids });
    if (!plan.ok) throw new Error(plan.message || "Could not review this selection.");
    if (!trigger.isConnected || !await showApplicationDialog({
      title: "Permanently delete selected items?",
      message: "This removes the selected items and their drafts, submissions, revision history and owned attachments from the application. They cannot be recovered from Trash.",
      sections: [{ heading: `Items being permanently deleted (${plan.entries.length})`,
        items: plan.entries.map(({ name, originalPath }) => name + " (" + originalPath + ")") }],
      tone: "danger",
      confirmLabel: "Delete permanently",
      trigger
    })) return;
    const result = await post("trash/purge-bulk", { ids, confirm: true, planVersion: plan.planVersion });
    if (!Array.isArray(result.results)) throw new Error(result.message || "Permanent deletion failed.");
    if (result.ok) await afterChange();
    const issues = result.results.filter((row) => row.status !== "purged" || row.attachmentCleanupPending)
      .map((row) => (entries.find(({ id }) => row.id === id)?.name || "Solution") + " · " +
        (row.attachmentCleanupPending ? "Attachment cleanup will retry." : row.message));
    status.textContent = [summarize(result.results, "purged"), ...issues].join(" — ");
  } catch (error) {
    status.textContent = error.message;
  } finally {
    state.purging = false;
  }
}

export async function renderSolutionTrash(container, root, reloadTree) {
  const request = ++state.request;
  container.innerHTML = '<div class="vstack gap-3">' +
    '<div class="d-flex flex-wrap gap-2"><input class="form-control flex-grow-1 w-auto" type="search" placeholder="Search Trash" aria-label="Search Trash">' +
    '<select class="form-select w-auto" aria-label="Sort Trash"><option value="newest">Newest first</option><option value="oldest">Oldest first</option>' +
    '<option value="name">Solution name</option><option value="path">Original location</option></select></div>' +
    '<div class="d-flex flex-wrap gap-2" data-trash-actions></div><p class="small mb-0" role="status">Loading Trash…</p>' +
    '<div class="vstack gap-2" data-trash-list></div></div>';
  const search = container.querySelector("input");
  const sort = container.querySelector("select");
  const status = container.querySelector('[role="status"]');
  const actions = container.querySelector("[data-trash-actions]");
  const list = container.querySelector("[data-trash-list]");
  search.value = state.search;
  sort.value = state.sort;
  let loading = false;

  const refresh = async (changed = true) => {
    if (loading) return;
    loading = true;
    try {
      const result = await post("trash/list");
      if (request !== state.request || !container.contains(list)) return;
      if (!result.ok) throw new Error(result.message || "Could not load Trash.");
      state.list = result.entries;
      const live = new Set(state.list.filter(({ canManage }) => canManage).map(({ id }) => id));
      state.selected = new Set([...state.selected].filter((id) => live.has(id)));
      renderRows();
      if (changed) await reloadTree([]);
    } catch (error) {
      status.textContent = error.message || "Could not load Trash.";
      actions.replaceChildren(buildButton("Retry", "btn-outline-secondary", () => refresh(false)));
    } finally {
      loading = false;
    }
  };
  const refreshAfterRestore = async (restoredPaths) => {
    // The tree refresh must finish even if an integrity update replaced this Trash list.
    const [revealAnswer] = await Promise.all([reloadTree(restoredPaths), refresh(false)]);
    return revealAnswer;
  };
  const renderActions = () => {
    const selected = state.list.filter(({ id }) => state.selected.has(id));
    actions.replaceChildren();
    if (!selected.length) return;
    const add = (label, style, handle) => {
      const button = buildButton(label, style, () => handle(button));
      actions.append(button);
    };
    add("Restore selected (" + selected.length + ")", "btn-outline-primary btn-sm",
      (button) => restoreEntries(selected, root, button, refreshAfterRestore));
    add("Delete selected permanently", "btn-outline-danger btn-sm", (button) => purgeEntries(selected, refresh, status, button));
    actions.append(buildButton("Clear selection", "btn-outline-secondary btn-sm", () => {
      state.selected.clear();
      renderRows();
      search.focus();
    }));
  };
  function renderRows() {
    const query = state.search.trim().toLocaleLowerCase();
    const rows = state.list.filter((item) => [item.name, item.originalPath, item.deletedByLabel]
      .some((value) => value?.toLocaleLowerCase().includes(query)));
    const compare = (a, b, field) => (a[field] || "").localeCompare(b[field] || "");
    rows.sort((a, b) => state.sort === "name" ? compare(a, b, "name") : state.sort === "path" ? compare(a, b, "originalPath") :
      state.sort === "oldest" ? compare(a, b, "deletedAt") : compare(b, a, "deletedAt"));
    list.replaceChildren();
    status.textContent = rows.length ? "" : state.list.length ? "No items in Trash match your search." : "Trash is empty.";
    for (const entry of rows) {
      const row = document.createElement("article");
      row.className = "kbn-trash-row border rounded p-3";
      const actor = entry.deletedByLabel;
      const date = entry.deletedAt ? formatDateTime(entry.deletedAt) : "Unknown date";
      row.innerHTML = `${entry.canManage ? `<input type="checkbox" class="form-check-input mt-1" aria-label="Select ${escapeHtml(entry.originalPath)}">` : '<span aria-hidden="true"></span>'}
        <div class="min-w-0 text-break"><h3 class="h6 mb-1">${escapeHtml(entry.name)}</h3>
        <div class="small">${escapeHtml(entry.originalPath)}${entry.kind === "question" ? " (Question)" : ""}</div>
        <div class="small text-body-secondary">${escapeHtml(actor)} · ${escapeHtml(date)}</div></div>
        <div class="d-flex flex-wrap gap-2" data-trash-row-actions></div>`;
      const checkbox = row.querySelector("input");
      if (checkbox) {
        checkbox.checked = state.selected.has(entry.id);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) state.selected.add(entry.id);
          else state.selected.delete(entry.id);
          renderActions();
        });
      }
      const rowActions = row.querySelector("[data-trash-row-actions]");
      const preview = buildButton("Preview", "btn-outline-secondary btn-sm", () => previewEntry(entry, preview));
      const restore = buildButton("Restore", "btn-outline-primary btn-sm", () => restoreEntries([entry], root, restore, refreshAfterRestore));
      if (entry.kind !== "question") rowActions.append(preview);
      if (entry.canManage) rowActions.append(restore, buildButton("Delete permanently", "btn-outline-danger btn-sm",
        (event) => purgeEntries([entry], refresh, status, event.currentTarget)));
      list.append(row);
    }
    renderActions();
  }
  search.addEventListener("input", () => { state.search = search.value; renderRows(); });
  sort.addEventListener("change", () => { state.sort = sort.value; renderRows(); });
  await refresh(false);
}
