// Shared by the repository scan and the transient planning brief filter.
export const SECRET_PATTERNS = [
  ["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["npm token", /\bnpm_[A-Za-z0-9]{20,}\b/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["credential assignment", /\b(api[_-]?key|apikey|secret|token|password|passwd|authorization)\b\s*[:=]\s*["']([^"']{16,})["']/i],
]
