const EMAIL_NOTIFICATIONS_ENABLED = String(process.env.ENABLE_EMAIL_NOTIFICATIONS || "true").toLowerCase() === "true";
const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '\"': "&quot;", "'": "&#39;" })[char]);
}

function renderEmailTemplate({ title, intro, details = [], actionUrl, actionLabel = "Open dashboard", appName = process.env.APP_NAME || "Real Write" }) {
  const safeTitle = escapeHtml(title);
  const safeIntro = escapeHtml(intro);
  const detailRows = details.map(([label, value]) => `<tr><td style="padding:8px 12px;color:#667085;font-weight:600">${escapeHtml(label)}</td><td style="padding:8px 12px;color:#101828">${escapeHtml(value)}</td></tr>`).join("");
  const button = actionUrl ? `<p style="margin:24px 0"><a href="${escapeHtml(actionUrl)}" style="background:#2563eb;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;font-weight:600">${escapeHtml(actionLabel)}</a></p>` : "";
  return `<!doctype html><html><body style="margin:0;background:#f4f6f8;font-family:Arial,sans-serif;color:#101828"><table role="presentation" width="100%"><tr><td align="center" style="padding:32px 16px"><table role="presentation" width="600" style="max-width:600px;background:#fff;border-radius:10px;padding:32px"><tr><td><p style="margin:0 0 8px;color:#2563eb;font-weight:700">${escapeHtml(appName)}</p><h1 style="font-size:22px;margin:0 0 16px">${safeTitle}</h1><p style="line-height:1.6">${safeIntro}</p><table role="presentation" width="100%" style="border-collapse:collapse;background:#f9fafb">${detailRows}</table>${button}<p style="font-size:12px;color:#667085;margin-top:28px">This is an automated notification from ${escapeHtml(appName)}.</p></td></tr></table></td></tr></table></body></html>`;
}

async function sendWriterNotificationEmail({ to, subject, text, html, meta } = {}) {
  const recipients = (Array.isArray(to) ? to : [to]).map((value) => String(value || "").trim()).filter(Boolean);
  const apiKey = process.env.BREVO_API_KEY;
  const fromEmail = process.env.BREVO_FROM_EMAIL;
  const fromName = process.env.BREVO_FROM_NAME || process.env.APP_NAME || "Real Write";
  const templateId = Number(process.env.BREVO_TEMPLATE_ID);
  if (!EMAIL_NOTIFICATIONS_ENABLED || !apiKey || !fromEmail || !recipients.length) {
    return { enabled: false, skipped: true, reason: !EMAIL_NOTIFICATIONS_ENABLED ? "Email notifications are disabled." : !apiKey || !fromEmail ? "Configure BREVO_API_KEY and BREVO_FROM_EMAIL." : "No recipient email address." };
  }
  try {
    const response = await fetch(BREVO_API_URL, {
      method: "POST",
      headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ sender: { name: fromName, email: fromEmail }, to: recipients.map((email) => ({ email })), ...(Number.isInteger(templateId) && templateId > 0 ? { templateId, params: meta?.templateParams || {} } : { subject: subject || "Real Write notification", textContent: text || "", htmlContent: html || undefined }), tags: ["real-write"] })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || result.name || `Brevo returned HTTP ${response.status}`);
    return { enabled: true, skipped: false, id: result.id, meta: meta || null };
  } catch (error) {
    console.error("Brevo notification failed:", error.message);
    return { enabled: true, skipped: true, reason: error.message };
  }
}

module.exports = { EMAIL_NOTIFICATIONS_ENABLED, sendWriterNotificationEmail, renderEmailTemplate };
