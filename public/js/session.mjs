const authState = {
  auth: null,
  browserContext: null,
  startupMode: "loading",
  authMode: "required",
  accountDirectory: []
};

const pageRequests = new AbortController();

function reloadAfterAuthChange(broadcast = true) {
  if (pageRequests.signal.aborted) return;
  pageRequests.abort();
  authState.auth = null;
  authState.accountDirectory = [];
  window.dispatchEvent(new Event("kbn:session-ended"));
  if (broadcast) {
    try {
      window.localStorage.setItem("kbn.auth-change", `${Date.now()}-${Math.random()}`);
    } catch {
      // Storage may be disabled; this tab still discards all protected state.
    }
  }
  document.body.replaceChildren();
  window.location.reload();
}

function currentUserHasPermission(permission) {
  return Boolean(authState.auth && !authState.auth.mustChangePassword && (authState.auth.isOwner || authState.auth.permissions?.includes(permission)));
}

function identityLabel(id) {
  const account = (authState.accountDirectory || []).find((a) => a.id === id);
  if (!account) return /^u_[a-f0-9-]{36}$/.test(String(id)) ? "Former account" : String(id || "Unknown account");
  const name = account.username;
  return name + (account.deletedAt ? " (deleted account)" : "");
}

function canRetryMutation(url, method) {
  const pathname = url.split("?")[0];
  if (["POST", "DELETE"].includes(method) && pathname === "/api/admin/solution/draft") return true;
  if (method === "PUT") return /^\/api\/admin\/solution(?:\/flags)?$/.test(pathname);
  if (method !== "POST") return false;
  if (pathname === "/api/admin/drafts/reassign") return true;
  if (/^\/api\/admin\/reviews\/submissions\/[^/]+\/(approve|reject|withdraw)$/.test(pathname)) return true;
  return /^\/api\/(?:admin\/(?:rename|move-question|delete|trash\/restore|history\/rollback)|management\/(?:users\/(?:update|reset-password|delete)|roles(?:\/delete|\/?)|flags\/(?:update|delete)?)|(?:auth|user)\/change-password)$/.test(pathname);
}

async function apiRequest(url, { responseType, ...options } = {}) {
  const headers = options.body instanceof FormData
    ? { ...options.headers }
    : { "Content-Type": "application/json", ...options.headers };
  if (authState.browserContext) headers["X-KBN-Browser-Context"] = authState.browserContext;
  const retry = canRetryMutation(url, options.method);
  if (retry && !headers["Idempotency-Key"]) {
    const random = crypto.getRandomValues(new Uint8Array(16));
    headers["Idempotency-Key"] = Date.now() + "." + Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  const signal = options.signal
    ? AbortSignal.any([options.signal, pageRequests.signal])
    : pageRequests.signal;
  const interrupted = { ok: false, aborted: true };
  const lostResponse = {
    ok: false,
    message: options.method && options.method !== "GET"
      ? "The response was lost. Check the current state before trying again."
      : "Could not reach the service. Check your connection and try again."
  };
  if (signal.aborted) return interrupted;
  const send = () => fetch(url, { credentials: "same-origin", cache: "no-store", ...options, signal, headers });
  let response;
  try {
    response = await send();
  } catch {
    if (signal.aborted) return interrupted;
    if (!retry) return lostResponse;
    try {
      response = await send();
    } catch {
      return signal.aborted ? interrupted : lostResponse;
    }
  }

  let data;
  try {
    if (responseType === "zip" && response.ok && response.headers.get("Content-Type") === "application/zip") {
      const blob = await response.blob();
      return signal.aborted ? interrupted : { ok: true, blob };
    }
    data = await response.json();
  } catch {
    data = null;
  }
  if (signal.aborted) return interrupted;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    data = { ok: false, message: response.status === 503
      ? "The service is temporarily unavailable. Try again when it is available."
      : "The server returned an unreadable response. Check the current state before trying again." };
  }
  if (!response.ok) data.ok = false;

  data._status = response.status;
  if (response.status === 401 && (
    response.headers?.get("X-KBN-Context-Changed") === "1" ||
    (authState.auth && url !== "/api/auth/login")
  )) {
    reloadAfterAuthChange();
    return interrupted;
  }
  return data;
}

function sessionStreamUrl(path) {
  // EventSource cannot set headers. This marker is neither a credential nor
  // a substitute for the authenticated session cookie.
  const query = new URLSearchParams({ context: authState.browserContext || "anonymous" });
  return path + "?" + query;
}

function apiFormRequest(url, formData) {
  return apiRequest(url, { method: "POST", body: formData });
}

function bindAuthEvents() {
  let checking = false;
  async function checkSession() {
    // A solution preview can still be visible while its opener is hidden.
    if (!authState.browserContext || checking) return;
    checking = true;
    try {
      await apiRequest("/api/auth/me");
    } finally {
      checking = false;
    }
  }
  const timer = window.setInterval(checkSession, 30000);
  window.addEventListener("kbn:session-ended", () => window.clearInterval(timer), { once: true });
  window.addEventListener("focus", checkSession);
  window.addEventListener("online", checkSession);
  document.addEventListener("visibilitychange", checkSession);
  window.addEventListener("storage", (event) => {
    if (event.key === "kbn.auth-change") reloadAfterAuthChange(false);
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) reloadAfterAuthChange(false);
  });
}

export {
  apiFormRequest,
  apiRequest,
  authState,
  bindAuthEvents,
  currentUserHasPermission,
  identityLabel,
  reloadAfterAuthChange,
  sessionStreamUrl
};
