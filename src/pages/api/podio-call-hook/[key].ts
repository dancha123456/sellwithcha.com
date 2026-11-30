import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { podioApi } from "../../../lib/podio";
import { commsEnv, handleNewCommunication } from "../../../lib/podioCalls";

// Podio webhook for the "Communications NEW" app (item.create). When smrtPhone
// logs an incoming call from a new number, a Seller Lead is created for the caller.
// The secret (PODIO_HOOK_SECRET) is part of the path, /api/podio-call-hook/<secret>,
// because Podio drops the query string when it calls a hook URL.
//
// Admin actions (same path):
//   ?action=register      -> creates the Podio hook pointing here, removes old ones,
//                            asks Podio to verify it and reports the status
//   ?action=run&item_id=N -> processes one Communications item now and returns the result

export const prerender = false;

const HOOK_BASE = "/api/podio-call-hook";

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function keyOk(given: string): boolean {
  const expected = import.meta.env.PODIO_HOOK_SECRET;
  if (!expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const mask = (s: string) => s.replace(new RegExp(`${HOOK_BASE}/[^?&\\s"]+`, "g"), `${HOOK_BASE}/***`);

type Hook = { hook_id: number; url: string; type: string; status: string };

// Last hook.verify failure, shown by ?action=register when the hook stays inactive
// (only visible if the same server instance handles both requests).
let lastVerifyError = "";

export const POST: APIRoute = async ({ request, params }) => {
  const url = new URL(request.url);
  const ok = keyOk(String(params.key ?? ""));
  // No secrets logged: only whether the key matched.
  console.log(
    "podio-call-hook request",
    JSON.stringify({
      keyOk: ok,
      action: url.searchParams.get("action"),
      contentType: request.headers.get("content-type"),
      userAgent: request.headers.get("user-agent"),
    }),
  );
  if (!ok) return json(401, { error: "Invalid key." });
  const env = commsEnv();
  if (!env) return json(503, { error: "Podio Communications app not configured." });

  const action = url.searchParams.get("action");

  if (action === "register") {
    // Public address, not the request's own origin: inside Vercel that can be an
    // internal host, which Podio rejects ("hook.url.private").
    const site = (import.meta.env.SITE_URL || "https://www.sellwithcha.com").replace(/\/+$/, "");
    const hookUrl = `${site}${HOOK_BASE}/${encodeURIComponent(String(params.key))}`;
    let step = "list hooks";
    try {
      const listHooks = () => podioApi<Hook[]>(env, "GET", `/hook/app/${env.appId}/`);
      const all = await listHooks();

      // Remove earlier versions of this hook (old URL format or old secret).
      step = "remove old hooks";
      const removed: number[] = [];
      for (const h of all) {
        if (h.url !== hookUrl && h.url.startsWith(`${site}${HOOK_BASE}`)) {
          await podioApi(env, "DELETE", `/hook/${h.hook_id}`);
          removed.push(h.hook_id);
        }
      }

      let hook = all.find((h) => h.url === hookUrl && h.type === "item.create");
      const existed = !!hook;
      if (!hook) {
        step = "create hook";
        const made = await podioApi<{ hook_id: number }>(env, "POST", `/hook/app/${env.appId}/`, {
          url: hookUrl,
          type: "item.create",
        });
        hook = { hook_id: made.hook_id, url: hookUrl, type: "item.create", status: "inactive" };
      }
      if (hook.status !== "active") {
        // Podio only sends hook.verify when asked; the hook.verify branch below
        // then validates the code, which makes the hook active.
        step = "request verification";
        await podioApi(env, "POST", `/hook/${hook.hook_id}/verify/request`);
        await new Promise((r) => setTimeout(r, 4000));
        step = "re-check status";
        hook = (await listHooks()).find((h) => h.hook_id === hook!.hook_id) ?? hook;
      }
      return json(200, {
        ok: true,
        hook_id: hook.hook_id,
        status: hook.status,
        existed,
        removed,
        ...(hook.status !== "active" && lastVerifyError ? { verify_error: lastVerifyError } : {}),
      });
    } catch (err) {
      // Podio error text only (no tokens), so the cause is visible to whoever ran this.
      return json(500, { error: `${step}: ${mask(String(err))}` });
    }
  }

  if (action === "run") {
    const id = Number(url.searchParams.get("item_id"));
    if (!Number.isInteger(id) || id <= 0) return json(400, { error: "item_id required." });
    try {
      return json(200, { ok: true, result: await handleNewCommunication(id, 0) });
    } catch (err) {
      return json(500, { error: String(err) });
    }
  }

  // Podio sends hooks as a form post.
  const form = await request.formData().catch(() => null);
  const type = String(form?.get("type") ?? "");
  console.log("podio-call-hook event", JSON.stringify({ type, parsed: !!form }));

  if (type === "hook.verify") {
    const hookId = Number(form?.get("hook_id"));
    const code = String(form?.get("code") ?? "");
    try {
      await podioApi(env, "POST", `/hook/${hookId}/verify/validate`, { code });
      lastVerifyError = "";
      return json(200, { ok: true });
    } catch (err) {
      lastVerifyError = String(err).slice(0, 400);
      console.error("Podio hook verify failed:", err);
      return json(500, { error: "Verify failed." });
    }
  }

  if (type === "item.create") {
    const itemId = Number(form?.get("item_id"));
    if (Number.isInteger(itemId) && itemId > 0) {
      waitUntil(
        handleNewCommunication(itemId)
          .then((r) => {
            if (r.action !== "skipped") console.log("New caller hook:", itemId, JSON.stringify(r));
          })
          .catch((err) => console.error("New caller hook failed for item", itemId, err)),
      );
    }
    return json(200, { ok: true });
  }

  return json(200, { ok: true, ignored: type || "(no type)" });
};
