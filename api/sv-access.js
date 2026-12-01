const crypto = require("node:crypto");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://ouujfsxhymgftbdlkeiu.supabase.co";
const PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || "sb_publishable_tSxNnbGgeSL1I7Fw0ASWbQ_K3zI9VqQ";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const CODE_RE = /^\d{4}$/;
const attempts = new Map();

function json(res, status, body) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.status(status).send(JSON.stringify(body));
}
function serviceHeaders(prefer) {
  return { apikey: SERVICE_KEY, ...(!SERVICE_KEY.startsWith("sb_secret_") ? { Authorization: `Bearer ${SERVICE_KEY}` } : {}), "Content-Type": "application/json", ...(prefer ? { Prefer: prefer } : {}) };
}
async function db(path, method = "GET", body = null, prefer = "") {
  const response = await fetch(`${SUPABASE_URL}${path}`, { method, headers: serviceHeaders(prefer), body: body ? JSON.stringify(body) : undefined });
  const raw = await response.text(); const payload = raw ? JSON.parse(raw) : null;
  if (!response.ok) throw new Error(payload?.message || payload?.msg || `데이터베이스 요청 실패 (${response.status})`);
  return payload;
}
async function authAdmin(path, body) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, { method: "POST", headers: serviceHeaders(), body: JSON.stringify(body) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || payload.msg || "SV 계정을 준비하지 못했습니다.");
  return payload;
}
async function requireDesigner(req) {
  const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!bearer) throw Object.assign(new Error("관리자 로그인이 필요합니다."), { status: 401 });
  const auth = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${bearer}` } });
  const user = await auth.json().catch(() => null);
  if (!auth.ok || !user?.id) throw Object.assign(new Error("로그인 정보를 확인할 수 없습니다."), { status: 401 });
  const profiles = await db(`/rest/v1/profiles?select=user_id,display_name,role&user_id=eq.${encodeURIComponent(user.id)}&limit=1`);
  if (profiles?.[0]?.role !== "designer") throw Object.assign(new Error("관리자만 SV 입장 코드를 관리할 수 있습니다."), { status: 403 });
  return profiles[0];
}
function normalizedCode(value) { return String(value || "").trim().toUpperCase(); }
function checkLoginRate(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now(); const item = attempts.get(ip) || { start: now, count: 0 };
  if (now - item.start > 15 * 60 * 1000) { item.start = now; item.count = 0; }
  item.count += 1; attempts.set(ip, item);
  return item.count <= 12;
}
async function identityForName(name) {
  const profiles = await db(`/rest/v1/profiles?select=user_id,display_name&role=eq.sv&display_name=eq.${encodeURIComponent(name)}&limit=3`);
  if (profiles.length === 1) return profiles[0].user_id;
  if (profiles.length > 1) throw new Error("같은 SV 이름의 계정이 여러 개입니다. 관리자에게 계정 정리를 요청해주세요.");
  const id = crypto.randomUUID(); const email = `sv-${id}@sv.designflow.invalid`;
  const created = await authAdmin("admin/users", { email, email_confirm: true, user_metadata: { design_flow_sv: true } });
  const userId = created.user?.id || created.id;
  if (!userId) throw new Error("SV 인증 계정을 생성하지 못했습니다.");
  try { await db("/rest/v1/profiles", "POST", { user_id: userId, display_name: name, role: "sv" }, "return=minimal"); }
  catch (error) { await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE", headers: serviceHeaders() }).catch(() => {}); throw error; }
  return userId;
}
async function issueSession(codeRow) {
  const account = await db(`/auth/v1/admin/users/${encodeURIComponent(codeRow.auth_user_id)}`);
  const user = account?.user || account;
  if (!user?.email) throw new Error("연결된 SV 인증 계정을 확인할 수 없습니다.");
  const link = await authAdmin("admin/generate_link", { type: "magiclink", email: user.email });
  const tokenHash = link.properties?.hashed_token || link.hashed_token;
  if (!tokenHash) throw new Error("SV 입장 세션을 발급하지 못했습니다.");
  const response = await fetch(`${SUPABASE_URL}/auth/v1/verify`, { method: "POST", headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ token_hash: tokenHash, type: "magiclink" }) });
  const session = await response.json().catch(() => ({}));
  if (!response.ok || !session.access_token || !session.refresh_token) throw new Error(session.message || "SV 입장 세션을 만들지 못했습니다.");
  return { ...session, sv_access: { id: codeRow.id, sv_name: codeRow.sv_name, brand_name: codeRow.brand_name } };
}

module.exports = async function handler(req, res) {
  if (!SERVICE_KEY) return json(res, 503, { error: "SV 입장 코드 API에 SUPABASE_SERVICE_ROLE_KEY 설정이 필요합니다." });
  if (req.method !== "POST") return json(res, 405, { error: "지원하지 않는 요청입니다." });
  try {
    const action = req.body?.action;
    if (action === "login") {
      const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
      const ipHash = crypto.createHmac("sha256", SERVICE_KEY).update(ip).digest("hex");
      const allowed = await db("/rest/v1/rpc/sv_access_code_attempt_allowed", "POST", { p_ip_hash: ipHash });
      if (allowed !== true || !checkLoginRate(req)) return json(res, 429, { error: "시도 횟수가 많습니다. 잠시 후 다시 입력해주세요." });
      const code = normalizedCode(req.body?.access_code);
      if (!CODE_RE.test(code)) return json(res, 401, { error: "등록된 코드를 찾을 수 없습니다. 관리자에게 확인해 주세요." });
      const rows = await db(`/rest/v1/sv_access_codes?select=id,sv_name,brand_name,access_code,auth_user_id,is_active&access_code=eq.${encodeURIComponent(code)}&is_active=eq.true&limit=1`);
      if (!rows?.[0]) return json(res, 401, { error: "등록된 코드를 찾을 수 없습니다. 관리자에게 확인해 주세요." });
      const session = await issueSession(rows[0]);
      return json(res, 200, session);
    }
    if (action === "session") {
      const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const auth = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${bearer}` } });
      const user = await auth.json().catch(() => null);
      if (!auth.ok || !user?.id) return json(res, 401, { error: "SV 세션이 만료되었습니다." });
      const rows = await db(`/rest/v1/sv_access_codes?select=id,sv_name,brand_name&auth_user_id=eq.${encodeURIComponent(user.id)}&is_active=eq.true&limit=1`);
      if (!rows?.[0]) return json(res, 403, { error: "SV 입장 코드가 비활성화되었습니다." });
      return json(res, 200, { sv_access: rows[0] });
    }
    const profile = await requireDesigner(req);
    if (action === "list") return json(res, 200, await db("/rest/v1/sv_access_codes?select=id,sv_name,brand_name,access_code,auth_user_id,is_active,created_at&order=created_at.desc"));
    if (action === "save") {
      const id = String(req.body?.id || "");
      const svName = String(req.body?.sv_name || "").trim().slice(0, 120);
      const brandName = String(req.body?.brand_name || "").trim().slice(0, 120);
      const code = normalizedCode(req.body?.access_code);
      if (!svName || !brandName || !CODE_RE.test(code)) return json(res, 400, { error: "SV명, 담당 브랜드와 4자리 숫자 코드를 입력해주세요." });
      const duplicate = await db(`/rest/v1/sv_access_codes?select=id&access_code=eq.${encodeURIComponent(code)}${id ? `&id=neq.${encodeURIComponent(id)}` : ""}&limit=1`);
      if (duplicate.length) return json(res, 409, { error: "이미 사용 중인 입장 코드입니다." });
      let authUserId;
      if (id) {
        const current = (await db(`/rest/v1/sv_access_codes?select=id,auth_user_id,sv_name&id=eq.${encodeURIComponent(id)}&limit=1`))[0];
        if (!current) return json(res, 404, { error: "SV 코드를 찾을 수 없습니다." });
        authUserId = current.auth_user_id;
        if (current.sv_name !== svName) await db(`/rest/v1/profiles?user_id=eq.${encodeURIComponent(authUserId)}`, "PATCH", { display_name: svName }, "return=minimal");
        const rows = await db(`/rest/v1/sv_access_codes?id=eq.${encodeURIComponent(id)}`, "PATCH", { sv_name: svName, brand_name: brandName, access_code: code }, "return=representation");
        return json(res, 200, rows?.[0]);
      }
      authUserId = await identityForName(svName);
      const rows = await db("/rest/v1/sv_access_codes", "POST", { sv_name: svName, brand_name: brandName, access_code: code, auth_user_id: authUserId, is_active: true }, "return=representation");
      return json(res, 200, rows?.[0]);
    }
    if (action === "toggle" || action === "delete") {
      const id = String(req.body?.id || "");
      if (!id) return json(res, 400, { error: "코드 ID가 필요합니다." });
      if (action === "delete") { await db(`/rest/v1/sv_access_codes?id=eq.${encodeURIComponent(id)}`, "DELETE", null, "return=minimal"); return json(res, 200, { ok: true }); }
      const active = req.body?.is_active === true;
      const rows = await db(`/rest/v1/sv_access_codes?id=eq.${encodeURIComponent(id)}`, "PATCH", { is_active: active }, "return=representation");
      return json(res, 200, rows?.[0] || { ok: true });
    }
    return json(res, 400, { error: "요청 작업을 확인할 수 없습니다." });
  } catch (error) {
    const message = error.message || "SV 코드 요청 처리 중 문제가 발생했습니다.";
    const migrationMissing = /sv_access_codes|sv_access_code_attempt_allowed/i.test(message) && /does not exist|not found|could not find|schema cache|PGRST/i.test(message);
    return json(res, migrationMissing ? 503 : (error.status || 500), { error: migrationMissing ? "Supabase에 SV 입장 코드 마이그레이션을 먼저 적용해주세요: supabase/migrations/20261201_sv_access_codes.sql" : message });
  }
};
