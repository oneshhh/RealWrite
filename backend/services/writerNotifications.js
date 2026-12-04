const { createNotification } = require("./notifications");
const { sendWriterNotificationEmail } = require("./emailNotifications");

async function notifyWriter({
  userId,
  email,
  type,
  title,
  body,
  payload,
  emailSubject,
  emailText,
  emailHtml,
  emailTemplateParams = {}
}) {
  const notification = await createNotification({
    user_id: userId,
    type,
    title,
    body,
    payload: payload || null
  });

  try { await sendWriterNotificationEmail({
    to: email || null,
    subject: emailSubject || title,
    text: emailText || body,
    html: emailHtml || null,
    meta: { notification_id: notification?.id || null, user_id: userId, type, payload: payload || null, templateParams: emailTemplateParams }
  }); } catch (error) { console.error("Writer notification email failed:", error.message); }

  return notification;
}

module.exports = {
  notifyWriter
};
