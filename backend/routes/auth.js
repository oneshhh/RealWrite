const express = require("express");
const { authorizeRoles } = require("../middleware/authorize");
const { getSupabaseAdmin, getSupabasePublic } = require("../utils/supabase");
const { buildUserUniqueId } = require("../utils/uniqueId");
const { setCookie, clearCookie } = require("../utils/httpCookies");
const { isSecurePasswordRequest, validatePassword } = require("../utils/passwordPolicy");

const router = express.Router();

const COOKIE_ACCESS = "rw_at";
const COOKIE_REFRESH = "rw_rt";
const COOKIE_LOGGED_OUT = "rw_logged_out";
const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_MS || 7 * 24 * 60 * 60 * 1000);
const USER_ID_PREFIX_BY_ROLE = { admin: "ADM", manager: "MGR", writer: "WRT" };

function cookieOpts() {
  const secure = String(process.env.NODE_ENV || "development") === "production";
  return { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAgeMs: SESSION_MAX_AGE_MS };
}

function getPublicAppUrl() {
  const configured = String(process.env.APP_URL || "").trim().replace(/\/$/, "");
  if (!configured) {
    throw new Error("Set Admin Settings → Public App URL to the deployed HTTPS URL before sending invite or password-reset emails.");
  }

  let parsed;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error("Public App URL must be a complete HTTPS URL, for example https://your-app.example.com.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || !hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]") {
    throw new Error("Public App URL must use HTTPS and a publicly reachable hostname. Localhost links cannot be opened by invited users.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== "/" && parsed.pathname !== "")) {
    throw new Error("Public App URL must contain only the HTTPS origin, without a path, query, or credentials.");
  }
  return parsed.origin;
}

function passwordSetupUrl(mode) {
  return `${getPublicAppUrl()}/set-password.html?mode=${encodeURIComponent(mode)}`;
}

function setSessionCookies(res, session) {
  const opts = cookieOpts();
  setCookie(res, COOKIE_ACCESS, session.access_token, opts);
  setCookie(res, COOKIE_REFRESH, session.refresh_token, opts);
  clearCookie(res, COOKIE_LOGGED_OUT, opts);
}

async function nextUserUniqueId(db, role) {
  const prefix = USER_ID_PREFIX_BY_ROLE[role];
  const { data, error } = await db
    .from("users")
    .select("unique_id")
    .eq("role", role)
    .ilike("unique_id", `${prefix}-%`);
  if (error) throw error;

  const maxSeq = (data || []).reduce((max, row) => {
    const raw = String(row.unique_id || "");
    if (!raw.startsWith(`${prefix}-`)) return max;
    const seq = Number(raw.slice(prefix.length + 1));
    return Number.isInteger(seq) && seq > max ? seq : max;
  }, 0);

  return buildUserUniqueId(role, maxSeq + 1);
}

function isUniqueConstraintError(error) {
  const msg = String(error?.message || "");
  return error?.code === "23505" || msg.includes("duplicate key value") || msg.includes("users_unique_id_key");
}

function isUserUniqueIdError(error) {
  const msg = String(error?.message || "");
  const details = String(error?.details || "");
  return msg.includes("users_unique_id_key") || details.includes("users_unique_id_key");
}

router.post("/login", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!email || !password) return res.status(400).json({ error: "Email and password are required" });
  if (email.length > 320 || password.length > 1024) return res.status(400).json({ error: "Invalid input" });

  try {
    const sb = getSupabasePublic();
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error || !data?.session?.access_token) return res.status(401).json({ error: "Wrong credentials." });

    const opts = cookieOpts();
    setCookie(res, COOKIE_ACCESS, data.session.access_token, opts);
    setCookie(res, COOKIE_REFRESH, data.session.refresh_token, opts);
    clearCookie(res, COOKIE_LOGGED_OUT, opts);

    return res.json({ ok: true });
  } catch (_e) {
    return res.status(500).json({ error: "Server error" });
  }
});

router.post("/logout", async (_req, res) => {
  const opts = cookieOpts();
  clearCookie(res, COOKIE_ACCESS, opts);
  clearCookie(res, COOKIE_REFRESH, opts);
  // Keep logout authoritative even if an authenticated request that was already
  // in flight responds later with renewed session cookies.
  setCookie(res, COOKIE_LOGGED_OUT, "1", opts);
  return res.json({ ok: true });
});

// Admin invites a new Supabase Auth user and creates the matching app profile.
router.post("/register", authorizeRoles("admin"), async (req, res) => {
  const { full_name, role, avatar_url } = req.body || {};
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email || !full_name || !role) {
    return res.status(400).json({ error: "email, full_name, and role are required" });
  }
  if (!["admin", "manager", "writer"].includes(role)) {
    return res.status(400).json({ error: "Invalid role" });
  }

  const db = getSupabaseAdmin();
  const { data: existing, error: lookupErr } = await db.from("users").select("id").eq("email", email).limit(1);
  if (lookupErr) return res.status(400).json({ error: lookupErr.message });
  if ((existing || []).length) return res.status(409).json({ error: "This email already has a Real Write account." });

  let redirectTo;
  try {
    redirectTo = passwordSetupUrl("invite");
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  const invited = await db.auth.admin.inviteUserByEmail(email, {
    data: { full_name: String(full_name).trim(), role },
    redirectTo
  });
  if (invited.error || !invited.data?.user?.id) {
    return res.status(400).json({ error: invited.error?.message || "Could not create the invited user." });
  }

  const authUserId = invited.data.user.id;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let unique_id;
    try {
      unique_id = await nextUserUniqueId(db, role);
    } catch (e) {
      return res.status(400).json({ error: e.message || "Could not generate user ID" });
    }

    const { data, error } = await db
      .from("users")
      .insert([
        {
          id: authUserId,
          unique_id,
          email,
          full_name,
          role,
          avatar_url: avatar_url || null
        }
      ])
      .select("*")
      .single();

    if (!error) return res.json({ user: data, invited: true });
    if (isUserUniqueIdError(error)) continue;
    if (isUniqueConstraintError(error)) {
      await db.auth.admin.deleteUser(authUserId).catch(() => null);
      return res.status(409).json({ error: "This user or email already has a Real Write account." });
    }
    await db.auth.admin.deleteUser(authUserId).catch(() => null);
    return res.status(400).json({ error: error.message });
  }

  await db.auth.admin.deleteUser(authUserId).catch(() => null);
  return res.status(409).json({ error: "Could not create a unique user ID. Please try again." });
});

router.post("/users/:id/password-reset", authorizeRoles("admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  const { data: user, error: userError } = await db
    .from("users")
    .select("id,email,full_name,is_active")
    .eq("id", req.params.id)
    .maybeSingle();
  if (userError) return res.status(400).json({ error: userError.message });
  if (!user) return res.status(404).json({ error: "User not found." });
  if (!user.is_active) return res.status(400).json({ error: "Activate this account before sending a password reset." });

  let redirectTo;
  try {
    redirectTo = passwordSetupUrl("recovery");
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  const auth = getSupabasePublic();
  const { error } = await auth.auth.resetPasswordForEmail(user.email, { redirectTo });
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ ok: true });
});

router.patch("/users/:id/password", authorizeRoles("admin"), async (req, res) => {
  if (!isSecurePasswordRequest(req)) {
    return res.status(403).json({ error: "Password changes require HTTPS." });
  }

  const currentPassword = String(req.body?.current_password || "");
  const newPassword = String(req.body?.new_password || "");
  const confirmPassword = String(req.body?.confirm_password || "");
  if (!currentPassword || !newPassword || !confirmPassword) {
    return res.status(400).json({ error: "Your password, the temporary password, and confirmation are required." });
  }
  if (newPassword !== confirmPassword) return res.status(400).json({ error: "Temporary passwords do not match." });

  const db = getSupabaseAdmin();
  const { data: target, error: targetError } = await db
    .from("users")
    .select("id,email,full_name,is_active")
    .eq("id", req.params.id)
    .maybeSingle();
  if (targetError) return res.status(400).json({ error: targetError.message });
  if (!target) return res.status(404).json({ error: "User not found." });
  if (!target.is_active) return res.status(400).json({ error: "Activate this account before changing its password." });

  const problems = validatePassword(newPassword, target);
  if (problems.length) return res.status(400).json({ error: problems[0], problems });

  const publicAuth = getSupabasePublic();
  const verified = await publicAuth.auth.signInWithPassword({
    email: req.auth.user.email,
    password: currentPassword
  });
  if (verified.error || verified.data?.user?.id !== req.auth.user.id) {
    return res.status(401).json({ error: "Your administrator password is incorrect." });
  }

  const { error } = await db.auth.admin.updateUserById(target.id, { password: newPassword });
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ ok: true });
});

router.post("/complete-password-setup", async (req, res) => {
  if (!isSecurePasswordRequest(req)) {
    return res.status(403).json({ error: "Password setup requires HTTPS." });
  }

  const accessToken = String(req.body?.access_token || "");
  const refreshToken = String(req.body?.refresh_token || "");
  const newPassword = String(req.body?.new_password || "");
  const confirmPassword = String(req.body?.confirm_password || "");
  if (!accessToken || !refreshToken || !newPassword || !confirmPassword) {
    return res.status(400).json({ error: "This password link is incomplete. Request a new email." });
  }
  if (newPassword !== confirmPassword) return res.status(400).json({ error: "Passwords do not match." });

  const publicAuth = getSupabasePublic();
  const sessionResult = await publicAuth.auth.setSession({
    access_token: accessToken,
    refresh_token: refreshToken
  });
  const authUser = sessionResult.data?.user;
  if (sessionResult.error || !authUser?.id || !authUser.email) {
    return res.status(401).json({ error: "This password link is invalid or expired. Request a new email." });
  }

  const db = getSupabaseAdmin();
  const { data: appUser, error: appUserError } = await db
    .from("users")
    .select("id,email,full_name,role,is_active")
    .eq("id", authUser.id)
    .maybeSingle();
  if (appUserError) return res.status(400).json({ error: appUserError.message });
  if (!appUser) return res.status(403).json({ error: "This account is not registered in Real Write." });
  if (!appUser.is_active) return res.status(403).json({ error: "This Real Write account is inactive." });

  const problems = validatePassword(newPassword, appUser);
  if (problems.length) return res.status(400).json({ error: problems[0], problems });

  const updated = await db.auth.admin.updateUserById(appUser.id, { password: newPassword });
  if (updated.error) return res.status(400).json({ error: updated.error.message });

  const signedIn = await publicAuth.auth.signInWithPassword({ email: appUser.email, password: newPassword });
  if (signedIn.error || !signedIn.data?.session?.access_token) {
    return res.json({ ok: true, redirect: "/login.html?password=updated" });
  }

  setSessionCookies(res, signedIn.data.session);
  return res.json({ ok: true, redirect: `/${appUser.role}/dashboard.html` });
});

router.get("/me", async (req, res) => {
  if (!req.auth?.user) return res.status(401).json({ error: "Unauthorized" });
  return res.json({ user: req.auth.user });
});

module.exports = router;
