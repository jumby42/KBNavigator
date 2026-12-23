import { apiRequest } from "./session.mjs";

export function bindSolutionImageDialog({ getPath, insert, editor }) {
  const byId = (id) => document.getElementById(id);
  const dialog = byId("solutionImageDialog");
  const open = byId("solutionAddImage");
  const button = byId("solutionImageInsert");
  const file = byId("solutionImageInput");
  const upload = byId("solutionImageUploadPanel");
  const library = byId("solutionImageLibraryPanel");
  const search = byId("solutionImageSearch");
  const topic = byId("solutionImageTopic");
  const results = byId("solutionImageResults");
  const retry = byId("solutionImageRetry");
  const status = byId("solutionImageStatus");
  const selection = byId("solutionImageSelection");
  const preview = byId("solutionImagePreview");
  const alt = byId("solutionImageAlt");
  const uploadMode = dialog.querySelector('input[value="upload"]');
  const libraryMode = dialog.querySelector('input[value="library"]');
  let context;
  let selectedRequest;
  let reference;
  let chosenPath;
  let groups;

  function clearSelection() {
    selectedRequest?.abort();
    reference = null;
    chosenPath = null;
    preview.removeAttribute("src");
    alt.value = "";
    selection.hidden = true;
    button.disabled = true;
  }

  function renderLibrary() {
    results.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase();
    for (const group of groups || []) {
      if (topic.value && group.topic !== topic.value) continue;
      const images = group.images.filter(({ filename, article }) =>
        (filename + " " + article).toLocaleLowerCase().includes(query));
      if (!images.length) continue;
      const title = document.createElement("h3");
      title.className = "fs-6";
      title.textContent = group.topic;
      const grid = document.createElement("div");
      grid.className = "kbn-existing-images-grid mb-3";
      for (const { filename, relativePath, article } of images) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "btn btn-outline-secondary kbn-image-choice text-start";
        card.dataset.path = relativePath;
        card.setAttribute("aria-pressed", String(chosenPath === relativePath));
        const image = document.createElement("img");
        image.alt = "";
        image.loading = "lazy";
        image.src = "/api/asset/" + relativePath.split("/").map(encodeURIComponent).join("/");
        const name = document.createElement("span");
        name.className = "d-block text-break";
        name.textContent = filename;
        const location = document.createElement("small");
        location.className = "d-block text-break";
        location.textContent = article;
        card.append(image, name, location);
        grid.append(card);
      }
      results.append(title, grid);
    }
    if (!results.childElementCount) {
      const empty = document.createElement("p");
      empty.className = "text-body-secondary mb-0";
      empty.textContent = groups?.length ? "No images match these filters." : "There are no available images.";
      results.append(empty);
    }
  }

  async function loadLibrary() {
    const current = context;
    if (!current || current.loading || groups) return;
    current.loading = true;
    retry.hidden = true;
    status.textContent = "Loading image library…";
    try {
      const response = await apiRequest("/api/admin/solution/image-library?path=" + encodeURIComponent(current.path), {
        signal: current.abort.signal
      });
      if (!response.ok) throw new Error(response.message);
      if (current !== context || !dialog.open) return;
      groups = response.groups;
      for (const group of groups) topic.add(new Option(group.topic, group.topic));
      renderLibrary();
      if (libraryMode.checked) status.textContent = "";
    } catch (error) {
      if (current !== context || !dialog.open) return;
      if (libraryMode.checked) status.textContent = error.message || "Could not load the image library.";
      retry.hidden = false;
    } finally {
      current.loading = false;
    }
  }

  async function stageImage(body, sourcePath) {
    clearSelection();
    chosenPath = sourcePath;
    for (const card of results.querySelectorAll("button[data-path]")) {
      card.setAttribute("aria-pressed", String(card.dataset.path === chosenPath));
    }
    const current = context;
    const request = new AbortController();
    selectedRequest = request;
    status.textContent = "Preparing image…";
    try {
      const response = await apiRequest("/api/admin/solution/image-stage?path=" + encodeURIComponent(current.path), {
        method: "POST", body, signal: request.signal
      });
      if (!dialog.open || context !== current || request.signal.aborted) return;
      if (!response.ok) {
        if (!sourcePath) file.value = "";
        status.textContent = response.message || "Could not prepare the image.";
        return;
      }
      reference = response.reference;
      preview.src = reference.split("#", 1)[0];
      selection.hidden = false;
      button.disabled = false;
      status.textContent = "Image ready to insert.";
    } catch {
      if (dialog.open && context === current && !request.signal.aborted) {
        if (!sourcePath) file.value = "";
        status.textContent = "Could not prepare the image. Select it again to retry.";
      }
    }
  }

  open.addEventListener("click", () => {
    const path = getPath();
    if (!path || dialog.open) return;
    context = { path, start: editor.selectionStart, end: editor.selectionEnd, abort: new AbortController() };
    dialog.returnValue = "";
    uploadMode.checked = true;
    upload.hidden = false;
    library.hidden = true;
    status.textContent = "";
    dialog.showModal();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") event.stopPropagation();
  });
  dialog.addEventListener("close", () => {
    const previous = context;
    context = null;
    previous?.abort.abort();
    clearSelection();
    groups = null;
    results.replaceChildren();
    topic.length = 1;
    topic.value = search.value = file.value = "";
    if (previous?.path === getPath()) {
      (dialog.returnValue === "inserted" ? editor : open).focus();
    }
  });
  dialog.addEventListener("change", (event) => {
    if (event.target !== uploadMode && event.target !== libraryMode) return;
    clearSelection();
    file.value = "";
    status.textContent = "";
    upload.hidden = libraryMode.checked;
    library.hidden = !libraryMode.checked;
    if (libraryMode.checked) {
      if (groups) renderLibrary();
      else loadLibrary();
    }
  });
  file.addEventListener("change", () => {
    const [image] = file.files;
    if (!image) {
      clearSelection();
      status.textContent = "";
      return;
    }
    const form = new FormData();
    form.append("image", image);
    stageImage(form, null);
  });
  search.addEventListener("input", () => { if (groups) renderLibrary(); });
  topic.addEventListener("change", () => { if (groups) renderLibrary(); });
  retry.addEventListener("click", loadLibrary);
  results.addEventListener("click", (event) => {
    const card = event.target.closest("button[data-path]");
    if (card) stageImage(JSON.stringify({ source: card.dataset.path }), card.dataset.path);
  });
  button.addEventListener("click", () => {
    if (!reference || !context || context.path !== getPath()) return;
    editor.setSelectionRange(context.start, context.end);
    insert(reference, alt.value.trim());
    dialog.close("inserted");
  });
  return () => { if (dialog.open) dialog.close(); };
}
