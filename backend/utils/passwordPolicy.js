const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 128;

function isSecurePasswordRequest(req) {
  if (String(process.env.NODE_ENV || "development") !== "production") return true;
  if (req.secure) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function validatePassword(password, user = {}) {
  const value = String(password || "");
  const lower = value.toLowerCase();
  const email = String(user.email || "").toLowerCase();
  const emailName = email.split("@")[0] || "";
  const nameParts = String(user.full_name || "")
    .toLowerCase()
    .split(/\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 3);
  const weakTerms = ["password", "qwerty", "welcome", "letmein", "admin", "realwrite"];

  const checks = [
    { ok: value.length >= PASSWORD_MIN_LENGTH, message: `Use at least ${PASSWORD_MIN_LENGTH} characters.` },
    { ok: value.length <= PASSWORD_MAX_LENGTH, message: `Use no more than ${PASSWORD_MAX_LENGTH} characters.` },
    { ok: !/\s/.test(value), message: "Do not use spaces." },
    { ok: /[a-z]/.test(value), message: "Add a lowercase letter." },
    { ok: /[A-Z]/.test(value), message: "Add an uppercase letter." },
    { ok: /\d/.test(value), message: "Add a number." },
    { ok: /[^A-Za-z0-9]/.test(value), message: "Add a symbol." },
    { ok: !emailName || emailName.length < 3 || !lower.includes(emailName), message: "Do not include your email name." },
    { ok: !nameParts.some((part) => lower.includes(part)), message: "Do not include your name." },
    { ok: !weakTerms.some((term) => lower.includes(term)), message: "Avoid common password words." }
  ];

  return checks.filter((check) => !check.ok).map((check) => check.message);
}

module.exports = {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  isSecurePasswordRequest,
  validatePassword
};
