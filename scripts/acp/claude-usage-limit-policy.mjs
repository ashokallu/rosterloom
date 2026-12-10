// Bounded, validated Claude Code usage-limit evidence.
//
// Claude states one explicit notice in two channels: appended to the reply
// before returning a prompt error, and inside the JSON-RPC error envelope's
// own message field. This policy is the reliability gate for both channels.
// Only a complete explicit notice whose fields validate is preserved, the
// displayed notice is constructed from those validated fields, and the
// provider's stated reset survives. A generic remote error carries no notice
// and is never inferred as rate limiting; free-form provider text never
// survives this boundary.
//
// linux-features/acp-task-ui/host-recovery-policy.mjs keeps a feature-local
// mirror of this module for synchronous feature decisions;
// host-recovery-policy.test.mjs fails when the two diverge.

// The core phrase is distinctive; the reset suffix covers the supported
// time-of-day and dated forms plus trailing punctuation. Capture groups hold
// exactly the fields construction is allowed to reuse.
const CLAUDE_USAGE_LIMIT_NOTICE = /You(['’])ve hit your (?:([1-9]\d?)-hour |(daily|weekly|session|usage) )?limit(?: · resets (?:((?:[1-9]|1[0-2])(?::[0-5]\d)?(?:am|pm))(?: \(([A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)\))?|((?:on\s+)?(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\b)|(\d{4}-\d{2}-\d{2}\b)|((?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}\b)|(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b)|(in\s+\d+\s+(?:minute|hour|day)s?\b)))?([.!]?)\s*$/u;

// A timezone-shaped suffix is kept only when it names a zone the platform
// recognizes. Anything else is dropped before construction, never displayed.
function recognizedTimeZone(zone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// Returns the notice constructed from validated fields only: the fixed
// phrase with its bounded window, the provider's stated reset when its form
// validates, and a recognized timezone when one was stated. Trailing
// punctuation is a validated enum and is preserved. An unrecognized timezone
// suffix is dropped from the constructed notice; the validated reset is kept.
export function claudeUsageLimitNotice(output) {
  if (typeof output !== "string") return null;
  const match = output.trimEnd().slice(-120).match(CLAUDE_USAGE_LIMIT_NOTICE);
  if (!match) return null;
  const [, apostrophe, hours, word, time, zone, weekday, isoDate, monthDay,
    numericDate, relative, punctuation] = match;
  const window = hours ? `${hours}-hour ` : word ? `${word} ` : "";
  const reset = time
    ? `resets ${time}${zone && recognizedTimeZone(zone) ? ` (${zone})` : ""}`
    : weekday ? `resets ${weekday}`
    : isoDate ? `resets ${isoDate}`
    : monthDay ? `resets ${monthDay}`
    : numericDate ? `resets ${numericDate}`
    : relative ? `resets ${relative}`
    : null;
  return `You${apostrophe}ve hit your ${window}limit${reset ? ` · ${reset}` : ""}${punctuation ?? ""}`;
}
