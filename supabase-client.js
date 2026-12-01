(function () {
  const config = window.DESIGN_FLOW_SUPABASE || {};
  const baseUrl = String(config.url || "").replace(/\/$/, "");
  const publishableKey = config.publishableKey || "";
  const sessionKey = "design-flow-auth-session-v1";

  function getStoredSession() {
    try { return JSON.parse(localStorage.getItem(sessionKey) || "null"); }
    catch { return null; }
  }

  function storeSession(session) {
    if (session) localStorage.setItem(sessionKey, JSON.stringify(session));
    else localStorage.removeItem(sessionKey);
  }

  async function authRequest(path, body) {
    const response = await fetch(`${baseUrl}/auth/v1/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: publishableKey },
      body: JSON.stringify(body)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.msg || payload.message || payload.error_description || "로그인 요청을 처리하지 못했습니다.");
    return payload;
  }

  async function consumeAuthCallback() {
    const url = new URL(window.location.href);
    const params = new URLSearchParams(url.hash.replace(/^#/, ""));
    const safeQuery = url.searchParams.has("request") ? `?${new URLSearchParams({ request: url.searchParams.get("request") })}` : "";
    if (params.get("error") || url.searchParams.get("error")) {
      const message = params.get("error_description") || url.searchParams.get("error_description") || "이메일 인증을 완료하지 못했습니다.";
      history.replaceState(null, "", `${url.pathname}${safeQuery}`);
      throw new Error(message.replace(/\+/g, " "));
    }
    let session = null;
    const authCode = url.searchParams.get("code");
    if (authCode) {
      const verifier = localStorage.getItem("design-flow-auth-pkce-verifier");
      if (!verifier) throw new Error("이메일 인증 링크를 요청한 모바일 브라우저에서 열어주세요. 링크를 다시 요청할 수 있습니다.");
      session = await authRequest("token?grant_type=pkce", { auth_code: authCode, code_verifier: verifier });
      localStorage.removeItem("design-flow-auth-pkce-verifier");
      session.auth_method = "email_link";
      session.expires_at = Math.floor(Date.now() / 1000) + Number(session.expires_in || 3600);
    } else {
      const accessToken = params.get("access_token") || url.searchParams.get("access_token");
      const refreshToken = params.get("refresh_token") || url.searchParams.get("refresh_token");
      if (!accessToken || !refreshToken) return null;
      const response = await fetch(`${baseUrl}/auth/v1/user`, { headers: { apikey: publishableKey, Authorization: `Bearer ${accessToken}` } });
      const user = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(user.message || "이메일 인증 세션을 확인하지 못했습니다.");
      const expiresIn = Number(params.get("expires_in") || url.searchParams.get("expires_in") || 3600);
      session = { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, expires_at: Math.floor(Date.now() / 1000) + expiresIn, token_type: params.get("token_type") || "bearer", user, auth_method: "email_link" };
    }
    storeSession(session);
    history.replaceState(null, "", `${url.pathname}${safeQuery}`);
    return session;
  }

  async function getSession() {
    let session = getStoredSession();
    if (!session) return null;
    if (session.expires_at && session.expires_at > Math.floor(Date.now() / 1000) + 60) return session;
    if (!session.refresh_token) { storeSession(null); return null; }
    try {
      const next = await authRequest("token?grant_type=refresh_token", { refresh_token: session.refresh_token });
      session = { ...next, auth_method: session.auth_method, expires_at: Math.floor(Date.now() / 1000) + Number(next.expires_in || 3600) };
      storeSession(session);
      return session;
    } catch {
      storeSession(null);
      return null;
    }
  }

  async function api(path, options = {}) {
    if (!baseUrl || !publishableKey) throw new Error("Supabase URL과 Publishable key 설정이 없습니다.");
    const session = options.public ? null : await getSession();
    const headers = {
      apikey: publishableKey,
      ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.prefer ? { Prefer: options.prefer } : {})
    };
    const response = await fetch(`${baseUrl}${path}`, { method: options.method || "GET", headers, body: options.body ? JSON.stringify(options.body) : undefined });
    if (response.status === 204) return null;
    const raw = await response.text();
    const payload = raw ? JSON.parse(raw) : null;
    if (!response.ok) throw new Error(payload?.message || payload?.msg || payload?.hint || `Supabase 요청 실패 (${response.status})`);
    return payload;
  }

  function queryString(values = {}) {
    const params = new URLSearchParams();
    Object.entries(values).forEach(([key, value]) => params.set(key, value));
    return params.toString();
  }

  window.DesignFlowData = {
    ready: Boolean(baseUrl && publishableKey),
    async signIn(email, password) {
      const session = await authRequest("token?grant_type=password", { email, password });
      storeSession({ ...session, auth_method: "password", expires_at: Math.floor(Date.now() / 1000) + Number(session.expires_in || 3600) });
      return session.user;
    },
    async sendEmailLink(email) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const verifier = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      localStorage.setItem("design-flow-auth-pkce-verifier", verifier);
      const redirectTo = `${window.location.origin}${window.location.pathname}`;
      try { await authRequest(`otp?redirect_to=${encodeURIComponent(redirectTo)}`, { email, create_user: false, code_challenge: challenge, code_challenge_method: "s256" }); }
      catch (error) { localStorage.removeItem("design-flow-auth-pkce-verifier"); throw error; }
    },
    async consumeAuthCallback() { return consumeAuthCallback(); },
    async signOut() {
      const session = await getSession();
      try { if (session) await api("/auth/v1/logout", { method: "POST" }); }
      finally { storeSession(null); }
    },
    getSession,
    async getProfile() {
      const session = await getSession();
      if (!session?.user?.id) return null;
      const rows = await api(`/rest/v1/profiles?select=user_id,display_name,role&user_id=eq.${encodeURIComponent(session.user.id)}&limit=1`);
      return rows?.[0] || null;
    },
    async select(table, filters = {}, order = "") {
      const params = { select: filters.select || "*", ...filters };
      delete params.select;
      params.select = filters.select || "*";
      if (order) params.order = order;
      return api(`/rest/v1/${table}?${queryString(params)}`);
    },
    async backend(path, body = null, publicAccess = false) {
      const session = publicAccess ? null : await getSession();
      const response = await fetch(`/api/${path}`, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "요청을 처리하지 못했습니다.");
      return result;
    },
    async uploadFile(file, path, mimeType = file.type || "application/octet-stream") {
      const session = await getSession();
      if (!session?.access_token) throw new Error("파일을 올리려면 직원 로그인이 필요합니다.");
      const encodedPath = path.split("/").map(encodeURIComponent).join("/");
      const response = await fetch(`${baseUrl}/storage/v1/object/design-flow-files/${encodedPath}`, {
        method: "POST",
        headers: { apikey: publishableKey, Authorization: `Bearer ${session.access_token}`, "Content-Type": mimeType, "x-upsert": "false" },
        body: file
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.message || payload.error || "파일 업로드에 실패했습니다.");
    },
    async uploadReviewAttachment(file, token, mimeType) {
      const ticket = await this.backend("design-review", { action: "review_upload_ticket", token, file_name: file.name, mime_type: mimeType, size_bytes: file.size }, true);
      const response = await fetch(ticket.upload_url, { method: "PUT", headers: { "Content-Type": mimeType }, body: file });
      if (!response.ok) { const payload = await response.json().catch(() => ({})); throw new Error(payload.message || "수정 요청 파일 업로드에 실패했습니다."); }
      return { object_path: ticket.object_path, file_name: ticket.file_name, mime_type: ticket.mime_type, size_bytes: ticket.size_bytes };
    },
    async uploadPublicRequestFile(file, requestId, mimeType) {
      const ticket = await this.backend("design-review", { action: "guest_upload", request_id: requestId, file_name: file.name, mime_type: mimeType, size_bytes: file.size }, true);
      const response = await fetch(ticket.upload_url, { method: "PUT", headers: { "Content-Type": mimeType }, body: file });
      if (!response.ok) { const payload = await response.json().catch(() => ({})); throw new Error(payload.message || "파일 업로드에 실패했습니다."); }
      await this.backend("design-review", { action: "guest_register", request_id: requestId, object_path: ticket.object_path, file_name: file.name, mime_type: mimeType, size_bytes: file.size }, true);
      return ticket.object_path;
    },
    async insert(table, value, isPublic = false) {
      return api(`/rest/v1/${table}`, { method: "POST", body: value, prefer: "return=minimal", public: isPublic });
    },
    async update(table, id, value) {
      return api(`/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", body: value, prefer: "return=minimal" });
    },
    async remove(table, id) {
      return api(`/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, { method: "DELETE", prefer: "return=minimal" });
    },
    async rpc(name, args, isPublic = false) {
      return api(`/rest/v1/rpc/${encodeURIComponent(name)}`, { method: "POST", body: args, prefer: "return=representation", public: isPublic });
    }
  };
})();
