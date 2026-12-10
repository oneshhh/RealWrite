const express = require("express");
const { authorizeRoles } = require("../middleware/authorize");
const { getSupabaseAdmin } = require("../utils/supabase");
const { buildArticleUniqueId } = require("../utils/uniqueId");
const { runAiCheck } = require("../services/aiCheck");
const { runPlagiarismCheck } = require("../services/plagiarismCheck");
const { plainText, reviewHash, runEditorialReview } = require("../services/editorialReview");
const { MAX_ARTICLE_CHARS: WRITER_SELF_REVIEW_MAX_CHARS, PROMPT_VERSION: WRITER_SELF_REVIEW_PROMPT_VERSION, runWriterSelfReview, selfReviewHash } = require("../services/writerSelfReview");
const { notifyWriter } = require("../services/writerNotifications");
const { createNotification } = require("../services/notifications");
const { sendWriterNotificationEmail, renderEmailTemplate } = require("../services/emailNotifications");
const { getManagerProjectIds, requireManagerProjectAccess } = require("../utils/projectAccess");

const router = express.Router();
const APP_NAME = process.env.APP_NAME || "Real Write";

function getPublicAppUrl(req) {
  const forwardedHost = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim();
  const host = forwardedHost.toLowerCase();
  if (host && (host.endsWith(".vercel.app") || host.endsWith(".onrender.com"))) {
    return `https://${forwardedHost}`;
  }
  return String(process.env.APP_URL || "").replace(/\/$/, "");
}

async function nextArticleUniqueId(db, projectId) {
  const prefix = `ART-${projectId}-`;
  const { data, error } = await db
    .from("articles")
    .select("unique_id")
    .eq("project_id", projectId)
    .ilike("unique_id", `${prefix}%`);
  if (error) throw error;

  const maxSeq = (data || []).reduce((max, row) => {
    const raw = String(row.unique_id || "");
    if (!raw.startsWith(prefix)) return max;
    const seq = Number(raw.slice(prefix.length));
    return Number.isInteger(seq) && seq > max ? seq : max;
  }, 0);

  return buildArticleUniqueId(projectId, maxSeq + 1);
}

function isUniqueConstraintError(error) {
  const msg = String(error?.message || "");
  return error?.code === "23505" || msg.includes("articles_unique_id_key") || msg.includes("duplicate key value");
}

function monthRange(month) {
  const raw = String(month || "").trim();
  const match = raw.match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) return null;
  const start = new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0));
  const end = new Date(Date.UTC(year, monthIndex + 1, 1, 0, 0, 0));
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

async function ensureProjectAccess(db, projectId, user) {
  const { data: project, error } = await db.from("projects").select("*").eq("id", projectId).single();
  if (error) throw error;
  if (user.role === "manager") {
    await requireManagerProjectAccess(db, projectId, user.id);
  }
  return project;
}

function requestAccessError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function requireArticleAccess(db, articleId, user) {
  const { data: article, error } = await db.from("articles").select("*").eq("id", articleId).single();
  if (error) throw requestAccessError(error.message, 404);
  if (user.role === "writer" && article.writer_id !== user.id) throw requestAccessError("Forbidden", 403);
  if (user.role === "manager") await requireManagerProjectAccess(db, article.project_id, user.id);
  return article;
}

function withoutWriterNotes(article) {
  if (!article || typeof article !== "object") return article;
  const safeArticle = { ...article };
  delete safeArticle.writer_notes;
  delete safeArticle.writer_self_review_runs;
  return safeArticle;
}

function normalizeReviewComment(raw, index) {
  const start = Number(raw?.anchor_start);
  const length = Number(raw?.anchor_length);
  const selectedText = String(raw?.selected_text || "").trim();
  const commentText = String(raw?.comment_text || "").trim();
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 1) {
    throw requestAccessError(`Comment ${index + 1} has an invalid text selection.`);
  }
  if (!selectedText || !commentText) throw requestAccessError(`Comment ${index + 1} is incomplete.`);
  if (selectedText.length > 2000 || commentText.length > 4000) {
    throw requestAccessError(`Comment ${index + 1} is too long.`);
  }
  return {
    anchor_field: "long_description",
    anchor_start: start,
    anchor_length: length,
    selected_text: selectedText,
    prefix_text: String(raw?.prefix_text || "").slice(-120) || null,
    suffix_text: String(raw?.suffix_text || "").slice(0, 120) || null,
    comment_text: commentText,
    display_order: index + 1
  };
}

async function getRequestArticleContext(db, requestId, writerId, projectId) {
  const { data: recipient, error } = await db
    .from("project_request_recipients")
    .select("id,status,submitted_at,fulfilled_at,project_requests(id,project_id,title,status,send_scope,created_by,accepted_by,additional_payment)")
    .eq("request_id", requestId)
    .eq("writer_id", writerId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!recipient?.project_requests) throw requestAccessError("Request not found.", 404);
  if (recipient.project_requests.project_id !== projectId) throw requestAccessError("Request does not belong to this project.");
  if (recipient.status !== "accepted") throw requestAccessError("Accept the request first.");

  const { data: article, error: articleErr } = await db
    .from("articles")
    .select("id,status,title,updated_at")
    .eq("writer_id", writerId)
    .eq("request_id", requestId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (articleErr) throw new Error(articleErr.message);

  return { recipient, request: recipient.project_requests, article };
}

async function getProjectManagerIds(db, projectId, createdBy) {
  const ids = new Set(createdBy ? [createdBy] : []);
  const { data, error } = await db
    .from("project_managers")
    .select("manager_id")
    .eq("project_id", projectId)
    .eq("status", "active");
  if (error && error.code !== "42P01") throw new Error(error.message);
  for (const row of data || []) {
    if (row.manager_id) ids.add(row.manager_id);
  }
  return Array.from(ids);
}

async function attachWriters(db, articles) {
  const rows = Array.isArray(articles) ? articles : [];
  const writerIds = Array.from(new Set(rows.map((article) => article?.writer_id).filter(Boolean)));
  if (!writerIds.length) return rows.map((article) => ({ ...withoutWriterNotes(article), writer: null }));

  const { data: users, error } = await db
    .from("users")
    .select("id,full_name,email,unique_id")
    .in("id", writerIds);
  if (error) throw new Error(error.message);

  const usersById = new Map((users || []).map((user) => [user.id, user]));
  return rows.map((article) => ({
    ...withoutWriterNotes(article),
    writer: usersById.get(article.writer_id) || null
  }));
}

async function notifyRequestManagers(db, { article, request, actor }) {
  const managerIds = await getProjectManagerIds(db, article.project_id, request.created_by);
  if (!managerIds.length) return;
  await Promise.all(
    managerIds
      .filter((userId) => userId && userId !== actor.id)
      .map((userId) =>
        createNotification({
          user_id: userId,
          type: "project_request_submission",
          title: "Request submission received",
          body: `${actor.full_name || "A writer"} submitted "${article.title}" for request "${request.title}".`,
          payload: { article_id: article.id, request_id: request.id, project_id: article.project_id }
        }).catch(() => null)
      )
  );
}

async function notifyProjectManagersByEmail(db, { article, project, actor, submittedAt, appUrl }) {
  const managerIds = await getProjectManagerIds(db, article.project_id, null);
  const recipients = managerIds.filter((id) => id && id !== actor.id);
  if (!recipients.length) return;
  const { data: managers, error } = await db.from("users").select("id,email").in("id", recipients);
  if (error) throw new Error(error.message);
  const dashboardUrl = `${appUrl}/manager/review.html?id=${encodeURIComponent(article.id)}`;
  const details = [["Article", article.title], ["Writer", actor.full_name || "Writer"], ["Project", project.name || project.title || "Project"], ["Submitted", new Date(submittedAt).toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: process.env.APP_TIMEZONE || "UTC" })]];
  const html = renderEmailTemplate({ title: "New article submitted for review", intro: "A writer has submitted an article for your project review.", details, actionUrl: dashboardUrl, actionLabel: "Open dashboard to review it" });
  const emails = (managers || []).map((manager) => manager.email).filter(Boolean);
  if (emails.length) await sendWriterNotificationEmail({ to: emails, subject: `Real Write: ${article.title} submitted for review`, text: `${actor.full_name || "A writer"} submitted “${article.title}” for ${project.name || project.title || "your project"} on ${details[3][1]}. Open the dashboard to review it.`, html, meta: { templateParams: { headline: "New article submitted for review", message: "A writer has submitted an article for your project review.", article_title: article.title, writer_name: actor.full_name || "Writer", project_name: project.name || project.title || "Project", event_date: details[3][1], dashboard_url: dashboardUrl, button_label: "Open dashboard to review it" } } });
}

async function syncRequestArticleProgress(db, { request, writerId, articleId, articleStatus }) {
  const now = new Date().toISOString();
  const patch = { linked_article_id: articleId || null };
  if (articleStatus === "submitted") patch.submitted_at = now;
  if (articleStatus === "approved") patch.fulfilled_at = now;
  const { error } = await db
    .from("project_request_recipients")
    .update(patch)
    .eq("request_id", request.id)
    .eq("writer_id", writerId);
  if (error) throw new Error(error.message);

  if (articleStatus !== "approved") return;
  const { data: recipients, error: recipientsErr } = await db
    .from("project_request_recipients")
    .select("status,fulfilled_at")
    .eq("request_id", request.id);
  if (recipientsErr) throw new Error(recipientsErr.message);
  const accepted = (recipients || []).filter((row) => row.status === "accepted");
  const shouldClose = request.send_scope === "personal" || (accepted.length > 0 && accepted.every((row) => row.fulfilled_at));
  if (!shouldClose) return;
  await db
    .from("project_requests")
    .update({ status: "closed", closed_at: now, updated_at: now })
    .eq("id", request.id);
}

router.get("/", async (req, res) => {
  const db = getSupabaseAdmin();
  const user = req.auth.user;
  const status = req.query.status ? String(req.query.status).trim().toLowerCase() : null;
  const validStatuses = new Set(["draft", "submitted", "approved", "rejected", "rework"]);
  if (status && !validStatuses.has(status)) return res.status(400).json({ error: "Invalid article status" });
  const limitRaw = req.query.limit;
  const offsetRaw = req.query.offset;
  const limit = limitRaw === undefined ? null : Number(limitRaw);
  const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
  const usePaging = Number.isFinite(limit) && limit > 0;
  const rangeFrom = usePaging ? Math.max(0, Number.isFinite(offset) ? offset : 0) : null;
  const rangeTo = usePaging ? rangeFrom + limit - 1 : null;

  if (user.role === "writer") {
    let q = db
      .from("articles")
      .select("*", { count: "exact" })
      .eq("writer_id", user.id);
    if (status) q = q.eq("status", status);
    q = q.order("updated_at", { ascending: false });
    if (usePaging) q = q.range(rangeFrom, rangeTo);
    const { data, error, count } = await q;
    if (error) return res.status(400).json({ error: error.message });
    return res.json({ articles: data, total: count ?? null, limit: usePaging ? limit : null, offset: usePaging ? rangeFrom : null });
  }

  if (user.role === "manager") {
    // manager sees articles in their projects
    let projectIds;
    try {
      projectIds = await getManagerProjectIds(db, user.id);
    } catch (e) {
      return res.status(400).json({ error: e.message || String(e) });
    }
    if (projectIds.length === 0) return res.json({ articles: [] });

    let q = db
      .from("articles")
      .select("*", { count: "exact" })
      .in("project_id", projectIds);
    if (status) q = q.eq("status", status);
    q = q.order("submitted_at", { ascending: false, nullsFirst: false });
    if (usePaging) q = q.range(rangeFrom, rangeTo);
    const { data, error, count } = await q;
    if (error) return res.status(400).json({ error: error.message });
    try {
      const articles = await attachWriters(db, data || []);
      return res.json({ articles, total: count ?? null, limit: usePaging ? limit : null, offset: usePaging ? rangeFrom : null });
    } catch (e) {
      return res.status(400).json({ error: e.message || String(e) });
    }
  }

  // admin
  let q = db.from("articles").select("*", { count: "exact" });
  if (status) q = q.eq("status", status);
  q = q.order("created_at", { ascending: false });
  if (usePaging) q = q.range(rangeFrom, rangeTo);
  const { data, error, count } = await q;
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ articles: (data || []).map(withoutWriterNotes), total: count ?? null, limit: usePaging ? limit : null, offset: usePaging ? rangeFrom : null });
});

router.get("/stats/me", authorizeRoles("writer"), async (req, res) => {
  const db = getSupabaseAdmin();
  const writerId = req.auth.user.id;

  const { data, error } = await db
    .from("articles")
    .select("status")
    .eq("writer_id", writerId);
  if (error) return res.status(400).json({ error: error.message });

  const counts = { approved: 0, rejected: 0, rework: 0, draft: 0, submitted: 0 };
  for (const row of data || []) {
    if (counts[row.status] !== undefined) counts[row.status] += 1;
  }
  return res.json({ counts });
});

router.get("/stats/monthly", authorizeRoles("writer", "manager", "admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  const user = req.auth.user;
  const monthsRaw = req.query.months;
  const months = Math.max(1, Math.min(24, Number.isFinite(Number(monthsRaw)) ? Number(monthsRaw) : 12));

  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1, 0, 0, 0));
  const startIso = start.toISOString();

  const monthKey = (iso) => String(iso || "").slice(0, 7); // YYYY-MM
  const keys = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1, 0, 0, 0));
    keys.push(d.toISOString().slice(0, 7));
  }
  const counts = Object.fromEntries(keys.map((k) => [k, 0]));

  async function applyRows(rows) {
    for (const r of rows || []) {
      const k = monthKey(r.created_at);
      if (counts[k] !== undefined) counts[k] += 1;
    }
  }

  if (user.role === "writer") {
    const { data, error } = await db
      .from("articles")
      .select("id,created_at")
      .eq("writer_id", user.id)
      .gte("created_at", startIso)
      .order("created_at", { ascending: true });
    if (error) return res.status(400).json({ error: error.message });
    await applyRows(data);
    return res.json({ months: keys.map((k) => ({ month: k, count: counts[k] })) });
  }

  if (user.role === "manager") {
    let projectIds;
    try {
      projectIds = await getManagerProjectIds(db, user.id);
    } catch (e) {
      return res.status(400).json({ error: e.message || String(e) });
    }
    if (projectIds.length === 0) return res.json({ months: keys.map((k) => ({ month: k, count: 0 })) });

    const { data, error } = await db
      .from("articles")
      .select("id,created_at")
      .in("project_id", projectIds)
      .gte("created_at", startIso)
      .order("created_at", { ascending: true });
    if (error) return res.status(400).json({ error: error.message });
    await applyRows(data);
    return res.json({ months: keys.map((k) => ({ month: k, count: counts[k] })) });
  }

  // admin
  const { data, error } = await db
    .from("articles")
    .select("id,created_at")
    .gte("created_at", startIso)
    .order("created_at", { ascending: true });
  if (error) return res.status(400).json({ error: error.message });
  await applyRows(data);
  return res.json({ months: keys.map((k) => ({ month: k, count: counts[k] })) });
});

router.get("/project/:projectId/month", authorizeRoles("manager", "admin"), async (req, res) => {
  const { projectId } = req.params;
  const range = monthRange(req.query.month);
  if (!range) return res.status(400).json({ error: "month must be in YYYY-MM format" });

  const db = getSupabaseAdmin();
  let project;
  try {
    project = await ensureProjectAccess(db, projectId, req.auth.user);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message || "Project not found" });
  }

  const { data: monthRows, error } = await db
    .from("articles")
    .select("id,unique_id,project_id,writer_id,title,status,created_at,updated_at,submitted_at,reviewed_at,manager_note")
    .eq("project_id", projectId)
    .gte("submitted_at", range.startIso)
    .lt("submitted_at", range.endIso)
    .order("submitted_at", { ascending: true, nullsFirst: false });
  if (error) return res.status(400).json({ error: error.message });

  const { data: allSubmitted, error: monthsErr } = await db
    .from("articles")
    .select("submitted_at")
    .eq("project_id", projectId)
    .not("submitted_at", "is", null)
    .order("submitted_at", { ascending: false });
  if (monthsErr) return res.status(400).json({ error: monthsErr.message });

  const writerIds = Array.from(new Set((monthRows || []).map((a) => a.writer_id).filter(Boolean)));
  let usersById = new Map();
  if (writerIds.length) {
    const { data: users, error: usersErr } = await db
      .from("users")
      .select("id,full_name,email,unique_id")
      .in("id", writerIds);
    if (usersErr) return res.status(400).json({ error: usersErr.message });
    usersById = new Map((users || []).map((u) => [u.id, u]));
  }

  const stats = { approved: 0, rejected: 0, rework: 0, submitted: 0, total: 0 };
  const writerCounts = new Map();
  const articles = (monthRows || []).map((article) => {
    stats.total += 1;
    if (stats[article.status] !== undefined) stats[article.status] += 1;
    const writerNumber = (writerCounts.get(article.writer_id) || 0) + 1;
    writerCounts.set(article.writer_id, writerNumber);
    return {
      ...article,
      writer: usersById.get(article.writer_id) || null,
      writer_month_number: writerNumber
    };
  });

  const availableMonths = Array.from(
    new Set((allSubmitted || []).map((row) => String(row.submitted_at || "").slice(0, 7)).filter(Boolean))
  ).sort((a, b) => b.localeCompare(a));

  return res.json({ project, month: String(req.query.month), stats, articles, available_months: availableMonths });
});

router.get("/admin/list", authorizeRoles("admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  const limitRaw = req.query.limit;
  const offsetRaw = req.query.offset;
  const limit = limitRaw === undefined ? 10 : Number(limitRaw);
  const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
  const usePaging = Number.isFinite(limit) && limit > 0;
  const rangeFrom = usePaging ? Math.max(0, Number.isFinite(offset) ? offset : 0) : 0;
  const rangeTo = usePaging ? rangeFrom + limit - 1 : null;

  const projectId = req.query.project_id ? String(req.query.project_id) : null;
  const q = String(req.query.q || "").trim();

  const baseSelect = "id,unique_id,project_id,writer_id,title,status,created_at,updated_at,submitted_at,reviewed_at";

  const buildQuery = () => {
    let query = db.from("articles").select(baseSelect, { count: "exact" }).order("created_at", { ascending: false });
    if (projectId) query = query.eq("project_id", projectId);
    return query;
  };

  // Search: do best-effort OR across `title` and `unique_id` (and writer_id) via two queries + union.
  if (q) {
    const [byTitle, byUid] = await Promise.all([
      buildQuery().ilike("title", `%${q}%`),
      buildQuery().ilike("unique_id", `%${q}%`)
    ]);
    const err = byTitle.error || byUid.error;
    if (err) return res.status(400).json({ error: err.message });
    const all = [...(byTitle.data || []), ...(byUid.data || [])];
    const dedup = Array.from(new Map(all.map((a) => [a.id, a])).values()).sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || ""))
    );
    const paged = usePaging ? dedup.slice(rangeFrom, rangeFrom + limit) : dedup;
    return res.json({ articles: paged, total: dedup.length, limit: usePaging ? limit : null, offset: usePaging ? rangeFrom : null });
  }

  let query = buildQuery();
  if (usePaging && rangeTo != null) query = query.range(rangeFrom, rangeTo);
  const { data, error, count } = await query;
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ articles: data, total: count ?? null, limit: usePaging ? limit : null, offset: usePaging ? rangeFrom : null });
});

router.get("/admin/enriched", authorizeRoles("admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  const out = await db
    .from("articles")
    .select("id,unique_id,project_id,writer_id,title,status,created_at,updated_at,submitted_at,reviewed_at", { count: "exact" });
  // We'll delegate filtering/paging to /admin/list to keep this endpoint simple.
  // This route is unused for now but kept for future expansion.
  if (out.error) return res.status(400).json({ error: out.error.message });
  return res.json({ articles: out.data, total: out.count ?? null });
});

router.get("/:id", authorizeRoles("writer", "manager", "admin"), async (req, res) => {
  const { id } = req.params;
  const db = getSupabaseAdmin();
  const user = req.auth.user;

  const { data: article, error: getErr } = await db.from("articles").select("*").eq("id", id).single();
  if (getErr) return res.status(400).json({ error: getErr.message });

  if (user.role === "writer") {
    if (article.writer_id !== user.id) return res.status(403).json({ error: "Forbidden" });
    return res.json({ article });
  }

  if (user.role === "manager") {
    try {
      await requireManagerProjectAccess(db, article.project_id, user.id);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message || "Forbidden" });
    }
    try {
      const [articleWithWriter] = await attachWriters(db, [article]);
      return res.json({ article: articleWithWriter });
    } catch (e) {
      return res.status(400).json({ error: e.message || String(e) });
    }
  }

  // admin
  try {
    const [articleWithWriter] = await attachWriters(db, [article]);
    return res.json({ article: articleWithWriter });
  } catch (e) {
    return res.status(400).json({ error: e.message || String(e) });
  }
});

async function getEditorialReviewInputs(db, article) {
  let brief = "";
  if (article.request_id) {
    const { data, error } = await db.from("project_requests").select("brief").eq("id", article.request_id).maybeSingle();
    if (error) throw new Error(error.message);
    brief = data?.brief || "";
  }
  return { articleText: plainText(article.long_description), brief: plainText(brief) };
}

function isMissingEditorialReviewTable(error) {
  const message = `${error?.message || ""} ${error?.details || ""}`.toLowerCase();
  return message.includes("ai_editorial_reviews") && (
    error?.code === "42P01" ||
    error?.code === "PGRST205" ||
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("schema cache")
  );
}

function respondEditorialReviewError(res, error, action) {
  const code = String(error?.code || "").slice(0, 40);
  const detail = String(error?.message || "Unknown error").slice(0, 240);
  console.error(`[editorial-review] ${action} failed`, { code, detail });

  if (isMissingEditorialReviewTable(error)) {
    return res.status(503).json({
      error: "The AI editorial review table is unavailable. Run backend/db/migrations/20261209_ai_editorial_reviews.sql against the app database. If the table already exists, reload the database API schema cache, then retry."
    });
  }

  const status = Number(error?.status || 500);
  if (status === 429 || status === 502 || status === 503) {
    return res.status(status).json({ error: error.message || "The editorial review service is temporarily unavailable." });
  }
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: error.message || "Could not complete the AI editorial review." });
  }
  return res.status(500).json({ error: "The AI editorial review could not be completed. Check the backend log for its error code." });
}

router.get("/:id/editorial-review", authorizeRoles("manager", "admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  let article;
  try {
    article = await requireArticleAccess(db, req.params.id, req.auth.user);
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message || "Could not load article" });
  }
  try {
    const { articleText, brief } = await getEditorialReviewInputs(db, article);
    const currentHash = reviewHash(articleText, brief, "");
    const { data, error } = await db
      .from("ai_editorial_reviews")
      .select("id,article_revision_hash,model_identifier,prompt_version,rubric_version,overall_score,category_scores,editorial_summary,issues,review_status,error_message,token_usage,created_at,completed_at")
      .eq("article_id", article.id)
      .eq("review_status", "completed")
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) throw error;
    const latest = data?.[0] || null;
    return res.json({ review: latest, outdated: Boolean(latest && latest.article_revision_hash !== currentHash), currentHash });
  } catch (error) {
    return respondEditorialReviewError(res, error, "load");
  }
});

router.post("/:id/editorial-review", authorizeRoles("manager", "admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  let article;
  try {
    article = await requireArticleAccess(db, req.params.id, req.auth.user);
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message || "Could not load article" });
  }
  if (article.status !== "submitted") return res.status(409).json({ error: "AI Editorial Review is available for submitted articles only." });

  let pendingId = null;
  try {
    const { data: project, error: projectError } = await db.from("projects").select("organization_id").eq("id", article.project_id).single();
    if (projectError) throw projectError;
    if (req.auth.user.role === "manager" && project?.organization_id && req.auth.user.organization_id && project.organization_id !== req.auth.user.organization_id) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const { brief } = await getEditorialReviewInputs(db, article);
    const hash = reviewHash(plainText(article.long_description), brief, "");
    const forceRerun = req.body?.rerun === true;

    if (!forceRerun) {
      const { data: cached, error: cachedError } = await db
        .from("ai_editorial_reviews")
        .select("id,article_revision_hash,model_identifier,prompt_version,rubric_version,overall_score,category_scores,editorial_summary,issues,review_status,error_message,token_usage,created_at,completed_at")
        .eq("article_id", article.id)
        .eq("article_revision_hash", hash)
        .eq("model_identifier", String(process.env.WORKERS_AI_MODEL || "@cf/google/gemma-4-26b-a4b-it"))
        .eq("prompt_version", "editorial-review-v1")
        .eq("rubric_version", "editorial-scorecard-v1")
        .eq("review_status", "completed")
        .order("created_at", { ascending: false })
        .limit(1);
      if (cachedError) throw cachedError;
      if (cached?.[0]) return res.json({ review: cached[0], cached: true });
    }

    const dailyLimit = Math.max(1, Number(process.env.EDITORIAL_REVIEW_DAILY_LIMIT || 25));
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const { count: dailyCount, error: limitError } = await db
      .from("ai_editorial_reviews")
      .select("id", { count: "exact", head: true })
      .eq("reviewer_id", req.auth.user.id)
      .gte("created_at", dayStart.toISOString());
    if (limitError) throw limitError;
    if (Number(dailyCount || 0) >= dailyLimit) return res.status(429).json({ error: `Daily AI review limit reached (${dailyLimit}). Try again after 00:00 UTC.` });

    const { data: pending, error: insertError } = await db
      .from("ai_editorial_reviews")
      .insert({
        organization_id: project?.organization_id || null,
        article_id: article.id,
        article_revision_hash: hash,
        reviewer_id: req.auth.user.id,
        model_identifier: String(process.env.WORKERS_AI_MODEL || "@cf/google/gemma-4-26b-a4b-it"),
        prompt_version: "editorial-review-v1",
        rubric_version: "editorial-scorecard-v1",
        review_status: "pending"
      })
      .select("id")
      .single();
    if (insertError) {
      if (insertError.code === "23505") return res.status(409).json({ error: "An editorial review for this article is already running." });
      throw insertError;
    }
    pendingId = pending.id;

    const review = await runEditorialReview({ article, brief });
    const { data: completed, error: saveError } = await db
      .from("ai_editorial_reviews")
      .update({
        overall_score: review.overallScore,
        category_scores: review.scores,
        editorial_summary: review.summary,
        issues: review.issues,
        model_identifier: review.model,
        prompt_version: review.promptVersion,
        rubric_version: review.rubricVersion,
        token_usage: review.tokenUsage,
        review_status: "completed",
        completed_at: new Date().toISOString()
      })
      .eq("id", pendingId)
      .select("id,article_revision_hash,model_identifier,prompt_version,rubric_version,overall_score,category_scores,editorial_summary,issues,review_status,error_message,token_usage,created_at,completed_at")
      .single();
    if (saveError) throw saveError;
    return res.json({ review: completed, cached: false });
  } catch (error) {
    if (pendingId) {
      const { error: updateError } = await db.from("ai_editorial_reviews").update({
        review_status: "failed",
        error_message: String(error.message || "Editorial review failed").slice(0, 500),
        completed_at: new Date().toISOString()
      }).eq("id", pendingId);
      if (updateError) console.error("[editorial-review] failed to persist error state", { code: updateError.code || "", detail: String(updateError.message || "").slice(0, 240) });
    }
    return respondEditorialReviewError(res, error, "run");
  }
});

function respondWriterSelfReviewError(res, error, action, runsUsed = 0) {
  const message = `${error?.message || ""} ${error?.details || ""}`.toLowerCase();
  if (message.includes("ai_writer_self_reviews") && ["42P01", "PGRST205"].includes(error?.code)) {
    return res.status(503).json({ error: "Writer Self-Review is not enabled in the database yet. Apply backend/db/migrations/20261209_writer_self_review_and_manager_ratings.sql." });
  }
  if ((message.includes("reserve_writer_self_review_attempt") || message.includes("writer_self_review_runs")) && ["42883", "PGRST202", "PGRST204", "42703"].includes(error?.code)) {
    return res.status(503).json({ error: "Writer Self-Review database updates are missing. Apply backend/db/migrations/20261209_writer_self_review_and_manager_ratings.sql, then reload the database API schema." });
  }
  const status = Number(error?.status || 500);
  if ([429, 502, 503].includes(status)) {
    const attemptNote = runsUsed ? `Self-Review scan ${runsUsed} of 2 was used. ` : "";
    const nextStep = runsUsed >= 2 ? "Both scans for this article have been used. Submit it to your manager for further review." : "You can keep editing or submit your article.";
    return res.status(status).json({ error: `${attemptNote}${error.message || "The Self-Review service is temporarily unavailable."} ${nextStep}` });
  }
  if (status >= 400 && status < 500) return res.status(status).json({ error: error.message || "Could not complete Self-Review." });
  console.error(`[writer-self-review] ${action} failed`, { code: String(error?.code || "").slice(0, 40), detail: String(error?.message || "Unknown error").slice(0, 240) });
  const attemptNote = runsUsed ? `Self-Review scan ${runsUsed} of 2 was used. ` : "";
  const nextStep = runsUsed >= 2 ? "Both scans have been used. Submit the article to your manager for further review." : "You can continue writing or submit the article.";
  return res.status(500).json({ error: `${attemptNote}Self-Review could not be completed. ${nextStep}` });
}

router.get("/:id/self-review", authorizeRoles("writer", "manager", "admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  let article;
  try {
    article = await requireArticleAccess(db, req.params.id, req.auth.user);
    const currentHash = selfReviewHash(plainText(article.long_description));
    const { data, error } = await db.from("ai_writer_self_reviews")
      .select("id,article_id,writer_id,article_revision_hash,model_identifier,prompt_version,overall_score,category_scores,summary,issues,review_status,created_at,completed_at")
      .eq("article_id", article.id)
      .eq("review_status", "completed")
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) throw error;
    const review = data?.[0] || null;
    const result = { review, outdated: Boolean(review && review.article_revision_hash !== currentHash), currentHash };
    if (req.auth.user.role === "writer") {
      const runsUsed = Number(article.writer_self_review_runs || 0);
      result.attemptsUsed = runsUsed;
      result.remainingScans = Math.max(0, 2 - runsUsed);
    }
    return res.json(result);
  } catch (error) {
    return respondWriterSelfReviewError(res, error, "load");
  }
});

router.post("/:id/self-review", authorizeRoles("writer"), async (req, res) => {
  const db = getSupabaseAdmin();
  let pendingId = null;
  let attemptsUsed = 0;
  try {
    const article = await requireArticleAccess(db, req.params.id, req.auth.user);
    if (!["draft", "rework"].includes(article.status)) return res.status(409).json({ error: "Self-Review is available while the article is a draft or being revised." });
    const articleText = plainText(article.long_description);
    if (!articleText) return res.status(400).json({ error: "Write some article text before running Self-Review." });
    if (articleText.length > WRITER_SELF_REVIEW_MAX_CHARS) return res.status(413).json({ error: `This article is too long for Self-Review (${WRITER_SELF_REVIEW_MAX_CHARS.toLocaleString()} character limit). No text was truncated.` });
    const hash = selfReviewHash(articleText);
    const model = String(process.env.WORKERS_AI_MODEL || "@cf/google/gemma-4-26b-a4b-it").trim();
    const { data: cached, error: cacheError } = await db.from("ai_writer_self_reviews")
      .select("id,article_id,writer_id,article_revision_hash,model_identifier,prompt_version,overall_score,category_scores,summary,issues,review_status,created_at,completed_at")
      .eq("article_id", article.id)
      .eq("article_revision_hash", hash)
      .eq("model_identifier", model)
      .eq("prompt_version", WRITER_SELF_REVIEW_PROMPT_VERSION)
      .eq("review_status", "completed")
      .order("created_at", { ascending: false })
      .limit(1);
    if (cacheError) throw cacheError;
    if (cached?.[0]) {
      const attemptsUsed = Number(article.writer_self_review_runs || 0);
      return res.json({ review: cached[0], cached: true, attemptsUsed, remainingScans: Math.max(0, 2 - attemptsUsed) });
    }

    if (!String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim() || !String(process.env.CLOUDFLARE_API_TOKEN || "").trim()) {
      const error = new Error("Cloudflare Workers AI is not configured. Add CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to the server environment.");
      error.status = 503;
      throw error;
    }

    const { data: project, error: projectError } = await db.from("projects").select("organization_id").eq("id", article.project_id).single();
    if (projectError) throw projectError;
    const { data: reservationRows, error: reserveError } = await db.rpc("reserve_writer_self_review_attempt", {
      p_article_id: article.id,
      p_writer_id: req.auth.user.id,
      p_article_revision_hash: hash,
      p_model_identifier: model,
      p_prompt_version: WRITER_SELF_REVIEW_PROMPT_VERSION,
      p_organization_id: project?.organization_id || null
    });
    if (reserveError) {
      if (reserveError.code === "23505") return res.status(409).json({ error: "Self-Review for this draft is already running." });
      if (["42501", "22023"].includes(reserveError.code)) return res.status(409).json({ error: reserveError.message || "This article is no longer available for Self-Review." });
      throw reserveError;
    }
    const reservation = Array.isArray(reservationRows) ? reservationRows[0] : reservationRows;
    attemptsUsed = Number(reservation?.runs_used || 0);
    if (!reservation?.allowed) {
      return res.status(429).json({ error: "Both Self-Review scans for this article have been used. Submit it to your manager for further review.", attemptsUsed, remainingScans: 0 });
    }
    pendingId = reservation.review_id;

    const review = await runWriterSelfReview(article);
    const { data: completed, error: saveError } = await db.from("ai_writer_self_reviews").update({
      overall_score: review.overallScore,
      category_scores: review.scores,
      summary: review.summary,
      issues: review.issues,
      model_identifier: review.model,
      prompt_version: review.promptVersion,
      token_usage: review.tokenUsage,
      review_status: "completed",
      completed_at: new Date().toISOString()
    }).eq("id", pendingId)
      .select("id,article_id,writer_id,article_revision_hash,model_identifier,prompt_version,overall_score,category_scores,summary,issues,review_status,created_at,completed_at")
      .single();
    if (saveError) throw saveError;
    return res.json({ review: completed, cached: false, attemptsUsed, remainingScans: Math.max(0, 2 - attemptsUsed) });
  } catch (error) {
    if (pendingId) {
      const { error: updateError } = await db.from("ai_writer_self_reviews").update({
        review_status: "failed",
        error_message: String(error.message || "Self-Review failed").slice(0, 500),
        completed_at: new Date().toISOString()
      }).eq("id", pendingId);
      if (updateError) console.error("[writer-self-review] failed to persist error state", { code: updateError.code || "", detail: String(updateError.message || "").slice(0, 240) });
    }
    return respondWriterSelfReviewError(res, error, "run", attemptsUsed);
  }
});

router.patch("/:id/rating", authorizeRoles("manager", "admin"), async (req, res) => {
  const rating = Number(req.body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 10) return res.status(400).json({ error: "Choose a manager rating from 1 to 10." });
  const db = getSupabaseAdmin();
  let article;
  try {
    article = await requireArticleAccess(db, req.params.id, req.auth.user);
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message || "Could not load article." });
  }
  if (article.status === "draft") return res.status(409).json({ error: "A manager rating can be recorded after the article is submitted." });
  const { data, error } = await db.from("articles").update({
    manager_rating: rating,
    manager_rated_by: req.auth.user.id,
    manager_rated_at: new Date().toISOString()
  }).eq("id", article.id).select("*").single();
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ article: withoutWriterNotes(data) });
});

router.get("/:id/review-comments", authorizeRoles("writer", "manager", "admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  try {
    await requireArticleAccess(db, req.params.id, req.auth.user);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message || "Forbidden" });
  }

  let query = db
    .from("article_review_comments")
    .select("*")
    .eq("article_id", req.params.id)
    .order("review_round", { ascending: true })
    .order("display_order", { ascending: true });
  if (req.auth.user.role === "writer") query = query.neq("status", "resolved");
  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ comments: data || [] });
});

router.patch("/:id/review-comments/:commentId", authorizeRoles("writer", "manager", "admin"), async (req, res) => {
  const db = getSupabaseAdmin();
  let article;
  try {
    article = await requireArticleAccess(db, req.params.id, req.auth.user);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message || "Forbidden" });
  }

  const { data: existing, error: getErr } = await db
    .from("article_review_comments")
    .select("*")
    .eq("id", req.params.commentId)
    .eq("article_id", article.id)
    .single();
  if (getErr) return res.status(404).json({ error: "Comment not found." });

  const now = new Date().toISOString();
  const patch = { updated_at: now };
  if (req.auth.user.role === "writer") {
    if (article.writer_id !== req.auth.user.id) return res.status(403).json({ error: "Forbidden" });
    if (article.status !== "rework") return res.status(400).json({ error: "Comments can only be updated during rework." });
    const status = String(req.body?.status || "");
    if (!['open', 'addressed'].includes(status)) return res.status(400).json({ error: "Invalid comment status." });
    patch.status = status;
    patch.writer_addressed_at = status === "addressed" ? now : null;
  } else {
    if (req.body?.comment_text !== undefined) {
      const text = String(req.body.comment_text || "").trim();
      if (!text) return res.status(400).json({ error: "Comment cannot be empty." });
      patch.comment_text = text.slice(0, 4000);
    }
    if (req.body?.status !== undefined) {
      const status = String(req.body.status);
      if (!['open', 'resolved'].includes(status)) return res.status(400).json({ error: "Invalid comment status." });
      patch.status = status;
      patch.resolved_at = status === "resolved" ? now : null;
    }
  }

  const { data, error } = await db
    .from("article_review_comments")
    .update(patch)
    .eq("id", existing.id)
    .select("*")
    .single();
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ comment: data });
});

router.delete("/:id", authorizeRoles("admin"), async (req, res) => {
  const { id } = req.params;
  const db = getSupabaseAdmin();

  // Delete related payment rows first (best-effort) to avoid FK constraints.
  await db.from("payments").delete().eq("article_id", id);

  const { error } = await db.from("articles").delete().eq("id", id);
  if (error) return res.status(400).json({ error: error.message });
  return res.status(204).send();
});

router.post("/", authorizeRoles("writer"), async (req, res) => {
  const { project_id, request_id, title, short_description, long_description, article_type, seo_tags } = req.body || {};
  if (!project_id) return res.status(400).json({ error: "project_id is required" });
  if (!title) return res.status(400).json({ error: "title is required" });

  const db = getSupabaseAdmin();
  // ensure writer is assigned to project
  const { data: assignment, error: aErr } = await db
    .from("project_writers")
    .select("id")
    .eq("project_id", project_id)
    .eq("writer_id", req.auth.user.id)
    .maybeSingle();
  if (aErr) return res.status(400).json({ error: aErr.message });
  if (!assignment) return res.status(403).json({ error: "Writer not assigned to project" });

  let requestContext = null;
  if (request_id) {
    try {
      requestContext = await getRequestArticleContext(db, String(request_id), req.auth.user.id, project_id);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message || String(e) });
    }
    if (requestContext.request.status === "closed" && !requestContext.article) {
      return res.status(400).json({ error: "This request is already closed." });
    }
    if (requestContext.article) {
      return res.status(409).json({ error: "You already created an article for this request." });
    }
  }

  const articlePayload = {
    project_id,
    writer_id: req.auth.user.id,
    request_id: requestContext?.request?.id || null,
    request_title: requestContext?.request?.title || null,
    title,
    short_description: short_description || null,
    long_description: long_description || null,
    article_type: article_type || "other",
    seo_tags: Array.isArray(seo_tags) ? seo_tags : null
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let unique_id;
    try {
      unique_id = await nextArticleUniqueId(db, project_id);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const { data, error } = await db
      .from("articles")
      .insert([{ ...articlePayload, unique_id }])
      .select("*")
      .single();
    if (!error) return res.json({ article: data });
    if (!isUniqueConstraintError(error) || attempt === 2) return res.status(400).json({ error: error.message });
  }

  return res.status(409).json({ error: "Could not generate a unique article id. Please try again." });
});

router.patch("/:id", authorizeRoles("writer"), async (req, res) => {
  const { id } = req.params;
  const { title, short_description, long_description, article_type, seo_tags, writer_notes, review_comment_anchors } = req.body || {};

  const db = getSupabaseAdmin();
  const { data: article, error: getErr } = await db.from("articles").select("*").eq("id", id).single();
  if (getErr) return res.status(400).json({ error: getErr.message });
  if (article.writer_id !== req.auth.user.id) return res.status(403).json({ error: "Forbidden" });
  if (!["draft", "rework"].includes(article.status)) return res.status(400).json({ error: "Cannot edit in this status" });
  if (writer_notes !== undefined && String(writer_notes || "").length > 20000) return res.status(413).json({ error: "Writer notes are limited to 20,000 characters." });

  const patch = {
    title: title ?? article.title,
    short_description: short_description ?? article.short_description,
    long_description: long_description ?? article.long_description,
    article_type: article_type ?? article.article_type,
    writer_notes: writer_notes === undefined ? article.writer_notes : String(writer_notes || ""),
    seo_tags: seo_tags === undefined ? article.seo_tags : Array.isArray(seo_tags) ? seo_tags : null
  };

  const { data, error } = await db.from("articles").update(patch).eq("id", id).select("*").single();
  if (error) {
    if (writer_notes !== undefined && String(error.message || "").includes("writer_notes") && error.code === "PGRST204") {
      console.error("[writer-draft] Supabase API schema cache cannot find public.articles.writer_notes (PGRST204).");
      return res.status(503).json({ error: "The app's Supabase API cannot see public.articles.writer_notes (stale API schema cache or a different Supabase project URL). In the same Supabase project used by this app, run: NOTIFY pgrst, 'reload schema'; then restart/redeploy this app if its SUPABASE_URL was changed." });
    }
    if (writer_notes !== undefined && String(error.message || "").includes("writer_notes") && error.code === "42703") {
      console.error("[writer-draft] Connected database reports public.articles.writer_notes is missing (42703).");
      return res.status(503).json({ error: "The database currently used by this app does not have public.articles.writer_notes (42703). Verify the column in the same Supabase project named by the deployed SUPABASE_URL; the migration may have been run against another database." });
    }
    return res.status(400).json({ error: error.message });
  }

  if (Array.isArray(review_comment_anchors)) {
    const updates = review_comment_anchors.slice(0, 100).map(async (anchor) => {
      const commentId = String(anchor?.id || "");
      const start = Number(anchor?.anchor_start);
      const length = Number(anchor?.anchor_length);
      if (!commentId || !Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 1) return;
      await db
        .from("article_review_comments")
        .update({
          anchor_start: start,
          anchor_length: length,
          selected_text: String(anchor?.selected_text || "").slice(0, 2000),
          prefix_text: String(anchor?.prefix_text || "").slice(-120) || null,
          suffix_text: String(anchor?.suffix_text || "").slice(0, 120) || null,
          updated_at: new Date().toISOString()
        })
        .eq("id", commentId)
        .eq("article_id", id)
        .neq("status", "resolved");
    });
    await Promise.all(updates);
  }
  return res.json({ article: data });
});

router.post("/:id/submit", authorizeRoles("writer"), async (req, res) => {
  const { id } = req.params;
  const db = getSupabaseAdmin();

  const { data: article, error: getErr } = await db.from("articles").select("*").eq("id", id).single();
  if (getErr) return res.status(400).json({ error: getErr.message });
  if (article.writer_id !== req.auth.user.id) return res.status(403).json({ error: "Forbidden" });
  if (article.status === "submitted") {
    return res.json({ article: withoutWriterNotes(article), alreadySubmitted: true, checks_pending: false });
  }
  if (!["draft", "rework"].includes(article.status)) return res.status(400).json({ error: "Cannot submit in this status" });

  const { data: project, error: pErr } = await db.from("projects").select("*").eq("id", article.project_id).single();
  if (pErr) return res.status(400).json({ error: pErr.message });

  const { data: updated, error: upErr } = await db
    .from("articles")
    .update({ status: "submitted", submitted_at: new Date().toISOString(), manager_note: null })
    .eq("id", id)
    .select("*")
    .single();
  if (upErr) return res.status(400).json({ error: upErr.message });

  const actor = req.auth.user;
  const appUrl = getPublicAppUrl(req);
  const checksPending = Boolean(project.ai_check_enabled || project.plagiarism_check_enabled);

  // Submission is complete once the status update succeeds. Screening and
  // notifications run after the response so a slow provider/email service
  // cannot leave the writer's submit action spinning or make a completed
  // submission look like it failed.
  setImmediate(() => {
    void (async () => {
      const checkTasks = [];
      if (project.ai_check_enabled) checkTasks.push(runAiCheck(updated));
      if (project.plagiarism_check_enabled) checkTasks.push(runPlagiarismCheck(updated));
      const checkResults = await Promise.allSettled(checkTasks);
      const patchChecks = {};
      let resultIndex = 0;
      if (project.ai_check_enabled) {
        const result = checkResults[resultIndex++];
        if (result.status === "fulfilled") patchChecks.ai_score = result.value;
        else console.error("Could not run submission AI check:", result.reason?.message || result.reason);
      }
      if (project.plagiarism_check_enabled) {
        const result = checkResults[resultIndex++];
        if (result.status === "fulfilled") patchChecks.plagiarism_score = result.value;
        else console.error("Could not run submission plagiarism check:", result.reason?.message || result.reason);
      }
      if (Object.keys(patchChecks).length) {
        const { error: checkSaveError } = await db.from("articles").update(patchChecks).eq("id", id);
        if (checkSaveError) console.error("Could not save submission screening results:", checkSaveError.message);
      }

      try {
        await notifyProjectManagersByEmail(db, {
          article: updated,
          project,
          actor,
          submittedAt: updated.submitted_at,
          appUrl
        });
      } catch (error) {
        console.error("Could not prepare manager submission email:", error.message);
      }

      if (updated.request_id) {
        try {
          const requestContext = await getRequestArticleContext(db, updated.request_id, updated.writer_id, updated.project_id);
          await syncRequestArticleProgress(db, {
            request: requestContext.request,
            writerId: updated.writer_id,
            articleId: updated.id,
            articleStatus: "submitted"
          });
          await notifyRequestManagers(db, {
            article: updated,
            request: requestContext.request,
            actor
          });
        } catch (error) {
          console.error("Could not update request submission status:", error.message);
        }
      }
    })().catch((error) => console.error("Could not finish submission follow-up work:", error.message || error));
  });

  return res.json({ article: withoutWriterNotes(updated), checks_pending: checksPending });
});

router.post("/:id/review", authorizeRoles("manager", "admin"), async (req, res) => {
  const { id } = req.params;
  const { action, manager_note, comments, rating } = req.body || {};
  if (!["approved", "rejected", "rework"].includes(action)) return res.status(400).json({ error: "Invalid action" });
  const approvalRating = Number(rating);
  if (action === "approved" && (!Number.isInteger(approvalRating) || approvalRating < 1 || approvalRating > 10)) {
    return res.status(400).json({ error: "Choose a manager rating from 1 to 10 before approving." });
  }

  const db = getSupabaseAdmin();
  const { data: article, error: getErr } = await db.from("articles").select("*").eq("id", id).single();
  if (getErr) return res.status(400).json({ error: getErr.message });
  if (article.status !== "submitted") return res.status(400).json({ error: "Only submitted articles can be reviewed" });

  if (req.auth.user.role !== "admin") {
    try {
      await requireManagerProjectAccess(db, article.project_id, req.auth.user.id);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message || "Forbidden" });
    }
  }

  let insertedComments = [];
  let reviewRound = null;
  if (action === "rework") {
    if (comments !== undefined && !Array.isArray(comments)) return res.status(400).json({ error: "Comments must be a list." });
    if ((comments || []).length > 50) return res.status(400).json({ error: "A review can contain up to 50 comments." });
    let normalized;
    try {
      normalized = (comments || []).map(normalizeReviewComment);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }

    if (normalized.length) {
      const { data: lastRound, error: roundErr } = await db
        .from("article_review_comments")
        .select("review_round")
        .eq("article_id", id)
        .order("review_round", { ascending: false })
        .limit(1);
      if (roundErr) return res.status(400).json({ error: roundErr.message });
      reviewRound = Number(lastRound?.[0]?.review_round || 0) + 1;
      const { data: created, error: commentErr } = await db
        .from("article_review_comments")
        .insert(normalized.map((comment) => ({
          ...comment,
          article_id: id,
          manager_id: req.auth.user.id,
          review_round: reviewRound,
          status: "open"
        })))
        .select("*");
      if (commentErr) return res.status(400).json({ error: commentErr.message });
      insertedComments = created || [];
    }
  }

  const reviewedAt = new Date().toISOString();
  const reviewPatch = {
    status: action,
    manager_note: action === "approved" ? null : manager_note || null,
    reviewed_at: reviewedAt
  };
  if (action === "approved") {
    reviewPatch.manager_rating = approvalRating;
    reviewPatch.manager_rated_by = req.auth.user.id;
    reviewPatch.manager_rated_at = reviewedAt;
  }
  const { data: updated, error } = await db
    .from("articles")
    .update(reviewPatch)
    .eq("id", id)
    .select("*")
    .single();
  if (error) {
    if (insertedComments.length) {
      await db.from("article_review_comments").delete().in("id", insertedComments.map((comment) => comment.id));
    }
    return res.status(400).json({ error: error.message });
  }

  const resolvedAt = new Date().toISOString();
  if (action === "rework") {
    let resolveQuery = db
      .from("article_review_comments")
      .update({ status: "resolved", resolved_at: resolvedAt, updated_at: resolvedAt })
      .eq("article_id", id)
      .neq("status", "resolved");
    if (reviewRound !== null) resolveQuery = resolveQuery.neq("review_round", reviewRound);
    await resolveQuery;
  } else if (action !== "rework") {
    await db
      .from("article_review_comments")
      .update({ status: "resolved", resolved_at: resolvedAt, updated_at: resolvedAt })
      .eq("article_id", id)
      .neq("status", "resolved");
  }

  let requestContext = null;
  if (updated.request_id) {
    try {
      requestContext = await getRequestArticleContext(db, updated.request_id, updated.writer_id, updated.project_id);
    } catch (_e) {}
  }

  // If approved, create a pending payment for this article (best-effort)
  if (action === "approved") {
    const { data: assignment } = await db
      .from("project_writers")
      .select("price_per_article")
      .eq("project_id", updated.project_id)
      .eq("writer_id", updated.writer_id)
      .maybeSingle();
    const baseAmount = Number(assignment?.price_per_article ?? 0);
    const extraAmount = Number(requestContext?.request?.additional_payment ?? 0);
    const amount =
      (Number.isFinite(baseAmount) ? baseAmount : 0) +
      (Number.isFinite(extraAmount) && extraAmount > 0 ? extraAmount : 0);
    await db
      .from("payments")
      .upsert(
        [
          {
            writer_id: updated.writer_id,
            project_id: updated.project_id,
            article_id: updated.id,
            request_id: updated.request_id || null,
            request_title: requestContext?.request?.title || updated.request_title || null,
            payment_reason: "article",
            amount,
            status: "pending"
          }
        ],
        { onConflict: "article_id" }
      );
    if (updated.request_id) {
      await db
        .from("payments")
        .delete()
        .eq("writer_id", updated.writer_id)
        .eq("request_id", updated.request_id)
        .eq("payment_reason", "request_bonus")
        .eq("status", "pending")
        .is("article_id", null);
    }
  }

  if (action === "approved" && requestContext) {
    try {
      await syncRequestArticleProgress(db, {
        request: requestContext.request,
        writerId: updated.writer_id,
        articleId: updated.id,
        articleStatus: "approved"
      });
    } catch (_e) {}
  }

  const [{ data: writer, error: writerErr }, { data: reviewedProject }] = await Promise.all([db
    .from("users")
    .select("id,email,full_name")
    .eq("id", updated.writer_id)
    .maybeSingle(), db.from("projects").select("name,title").eq("id", updated.project_id).maybeSingle()]);
  if (writerErr) return res.status(400).json({ error: writerErr.message });

  // Notify writer
  const type =
    action === "approved" ? "article_approved" : action === "rejected" ? "article_rejected" : "article_rework";
  await notifyWriter({
    userId: updated.writer_id,
    email: writer?.email || null,
    type,
    title: `Article ${action}`,
    body:
      action === "approved"
        ? `Your article "${updated.title}" was approved.`
        : `Your article "${updated.title}" was marked as ${action}. ${insertedComments.length ? `${insertedComments.length} inline comment${insertedComments.length === 1 ? "" : "s"} added. ` : ""}${manager_note ? "Note: " + manager_note : ""}`.trim(),
    payload: { article_id: updated.id, project_id: updated.project_id },
    emailSubject: `${APP_NAME}: article ${action === "rework" ? "needs rework" : action}`,
    emailHtml: renderEmailTemplate({
      title: action === "approved" ? "Article approved" : action === "rework" ? "Article needs rework" : "Article rejected",
      intro: action === "approved" ? `Your article “${updated.title}” was approved by ${req.auth.user.full_name || "your project manager"}.` : `Your article “${updated.title}” was marked as ${action} by ${req.auth.user.full_name || "your project manager"}.${manager_note ? ` Note: ${manager_note}` : ""}`,
      details: [["Article", updated.title], ["Project", reviewedProject?.name || reviewedProject?.title || "Your project"], ["Reviewed", new Date(updated.reviewed_at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: process.env.APP_TIMEZONE || "UTC" })]],
      actionUrl: `${getPublicAppUrl(req)}/writer/editor.html?id=${encodeURIComponent(updated.id)}`,
      actionLabel: "Open your dashboard"
    }),
    emailTemplateParams: { headline: action === "approved" ? "Article approved" : action === "rework" ? "Article needs rework" : "Article rejected", message: action === "approved" ? `Your article was approved by ${req.auth.user.full_name || "your project manager"}.` : `Your article was marked as ${action} by ${req.auth.user.full_name || "your project manager"}.${manager_note ? ` Note: ${manager_note}` : ""}`, article_title: updated.title, writer_name: writer?.full_name || "Writer", project_name: reviewedProject?.name || reviewedProject?.title || "Your project", event_date: new Date(updated.reviewed_at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: process.env.APP_TIMEZONE || "UTC" }), dashboard_url: `${getPublicAppUrl(req)}/writer/editor.html?id=${encodeURIComponent(updated.id)}`, button_label: "Open your article" },
    emailText:
      action === "approved"
        ? `Your article "${updated.title}" was approved.`
        : `Your article "${updated.title}" was marked as ${action}.${insertedComments.length ? ` ${insertedComments.length} inline comment${insertedComments.length === 1 ? "" : "s"} added.` : ""}${manager_note ? ` Note: ${manager_note}` : ""}`
  });

  return res.json({ article: withoutWriterNotes(updated), comments: insertedComments });
});

// internal route (optional): re-run checks
router.post("/:id/checks", authorizeRoles("manager", "admin"), async (req, res) => {
  const { id } = req.params;
  const db = getSupabaseAdmin();
  const { data: article, error: getErr } = await db.from("articles").select("*").eq("id", id).single();
  if (getErr) return res.status(400).json({ error: getErr.message });
  const { data: project, error: pErr } = await db.from("projects").select("*").eq("id", article.project_id).single();
  if (pErr) return res.status(400).json({ error: pErr.message });
  if (req.auth.user.role === "manager") {
    try {
      await requireManagerProjectAccess(db, article.project_id, req.auth.user.id);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message || "Forbidden" });
    }
  }

  const patch = {};
  if (project.ai_check_enabled) patch.ai_score = await runAiCheck(article);
  if (project.plagiarism_check_enabled) patch.plagiarism_score = await runPlagiarismCheck(article);
  if (!Object.keys(patch).length) {
    // Nothing to do (checks disabled). Return current article as-is.
    return res.json({ article: withoutWriterNotes(article) });
  }
  const { data: updated, error } = await db.from("articles").update(patch).eq("id", id).select("*").single();
  if (error) return res.status(400).json({ error: error.message });
  return res.json({ article: withoutWriterNotes(updated) });
});

module.exports = router;
