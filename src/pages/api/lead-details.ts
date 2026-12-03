import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import { clean } from "../../lib/leadAlerts";
import { addNote, leadToken, podioEnv, setEmailIfEmpty } from "../../lib/podio";
import { allowedOrigin, json } from "./podio-lead";

// Thank-you page: adds home condition and email to the lead just submitted.

export const prerender = false;

const CONDITIONS = ["Fixer-Upper", "Fair Condition", "Fully Renovated"];

export const POST: APIRoute = async ({ request }) => {
  if (!allowedOrigin(request)) return json(403, { error: "Forbidden." });

  const env = podioEnv();
  if (!env) return json(503, { error: "Podio not configured." });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json(400, { error: "Invalid JSON body." });

  const itemId = Number(body.itemId);
  const given = Buffer.from(String(body.token ?? ""));
  const expected = Buffer.from(Number.isSafeInteger(itemId) ? leadToken(env, itemId) : "");
  if (!expected.length || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return json(403, { error: "Forbidden." });
  }

  const condition = CONDITIONS.find((c) => c === body.condition) ?? "";
  const email = clean(String(body.email ?? ""), 120);
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    return json(400, { error: "Please enter a valid email." });
  }
  if (!condition && !email) return json(400, { error: "Nothing to save." });

  try {
    // The note comes first: it keeps both answers even if the field update fails.
    await addNote(
      env,
      itemId,
      `Seller details from thank-you page. Home condition: ${condition || "(not chosen)"}. Email: ${email || "(none)"}.`,
    );
  } catch (err) {
    console.error("Lead details note failed:", err);
    return json(502, { error: "Could not save." });
  }
  if (email) {
    await setEmailIfEmpty(env, itemId, email).catch((err) => console.error("Lead email field failed:", err));
  }
  return json(200, { ok: true });
};
