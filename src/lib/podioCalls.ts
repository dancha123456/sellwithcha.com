// New-caller leads: when smrtPhone logs an incoming call in Podio "Communications NEW"
// and the caller has no Seller Lead and is not a saved Contact, create a Seller Lead
// for them and link the call to it. Fields are found by label at runtime, so a
// renamed external ID in Podio does not break this.

import {
  createSellerLead,
  findLeadByPhone,
  podioApi,
  podioAppEnv,
  podioEnv,
  type PodioEnv,
} from "./podio";

// App IDs are not secret; env vars can override them.
const COMMS_APP_ID = "30205201"; // Communications NEW
const SMRTPHONE_APP_ID = "25889228"; // Smrtphone User (the dialer lines)

export function commsEnv(): PodioEnv | null {
  return podioAppEnv(
    import.meta.env.PODIO_COMMS_APP_ID || COMMS_APP_ID,
    import.meta.env.PODIO_COMMS_APP_TOKEN,
  );
}

function smrtphoneEnv(): PodioEnv | null {
  return podioAppEnv(
    import.meta.env.PODIO_SMRTPHONE_APP_ID || SMRTPHONE_APP_ID,
    import.meta.env.PODIO_SMRTPHONE_APP_TOKEN,
  );
}

// ---- Podio item / app shapes (only what we read) ----------------------------

type FieldValue = { value?: unknown; start?: string };
type ItemField = { field_id: number; external_id: string; label: string; type: string; values: FieldValue[] };
type Item = { item_id: number; title?: string; fields: ItemField[] };
type AppField = {
  field_id: number;
  external_id: string;
  label: string;
  type: string;
  status: string;
  config?: { settings?: { options?: { id: number; text: string; status: string }[] } };
};
type App = { fields: AppField[] };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function field(item: Item, label: string): ItemField | undefined {
  return item.fields.find((f) => norm(f.label) === norm(label));
}

// Plain text of a field's first value (text, phone, category, link, number).
function firstText(f: ItemField | undefined): string {
  const v = f?.values?.[0]?.value;
  if (v === undefined || v === null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (typeof v === "object") {
    const o = v as { text?: string; value?: string; url?: string; title?: string };
    return o.text ?? o.value ?? o.url ?? o.title ?? "";
  }
  return "";
}

function hasValue(f: ItemField | undefined): boolean {
  return (f?.values?.length ?? 0) > 0;
}

export function tenDigits(raw: string): string {
  let d = raw.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d.length === 10 ? d : "";
}

// Caller number for matching: 10 digits for US numbers, otherwise the full
// international digits (8-15, no "+"). "" if it is not a usable number.
export function callerDigits(raw: string): string {
  const us = tenDigits(raw);
  if (us) return us;
  const d = raw.replace(/\D/g, "").replace(/^00/, "");
  return d.length >= 8 && d.length <= 15 ? d : "";
}

function pretty(d: string): string {
  if (d.length !== 10) return `+${d}`;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

function appField(app: App, label: string): AppField | undefined {
  return app.fields.find((f) => f.status === "active" && norm(f.label) === norm(label));
}

// Smrtphone User item for a dialer number (e.g. PPC or Meta line), if any.
async function findLine(digits: string): Promise<{ id: number; name: string } | null> {
  const env = smrtphoneEnv();
  if (!env || !digits) return null;
  const res = await podioApi<{ items: Item[] }>(env, "POST", `/item/app/${env.appId}/filter/`, {
    limit: 100,
  });
  for (const item of res.items ?? []) {
    for (const f of item.fields) {
      if (f.type !== "phone") continue;
      if (f.values.some((v) => tenDigits(String(v.value ?? "")) === digits)) {
        return { id: item.item_id, name: item.title ?? "" };
      }
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// smrtPhone lines whose new callers get a lead. Default: the PPC number only.
// NEW_CALLER_LINES can list more, comma separated (e.g. "6234006767,6266813287").
const DEFAULT_LEAD_LINES = "6234006767";
function leadLines(): string[] {
  return (import.meta.env.NEW_CALLER_LINES || DEFAULT_LEAD_LINES)
    .split(",")
    .map((s: string) => tenDigits(s))
    .filter(Boolean);
}

export type CallResult =
  | { action: "skipped"; reason: string }
  | { action: "linked"; leadId: number }
  | { action: "created"; leadId: number; linked: boolean };

// Handles one new Communications NEW item. Safe to call twice for the same item:
// once the call is linked to a lead it is skipped.
export async function handleNewCommunication(itemId: number, waitMs = 6000): Promise<CallResult> {
  const comms = commsEnv();
  const leads = podioEnv();
  if (!comms || !leads) return { action: "skipped", reason: "Podio not configured" };

  // smrtPhone and Dan's own flows may link the call to a lead right after it is
  // created, so give them a moment before deciding the caller is new.
  if (waitMs > 0) await sleep(waitMs);
  const item = await podioApi<Item>(comms, "GET", `/item/${itemId}`);

  const type = firstText(field(item, "Type"));
  if (norm(type) !== "incomingcall") return { action: "skipped", reason: `type ${type || "(none)"}` };

  // Only the lines Dan wants (default: the PPC number). Calls to the other
  // smrtPhone lines (state numbers etc.) are left alone.
  const lineDigits = tenDigits(firstText(field(item, "smrtPhone Number")));
  if (!leadLines().includes(lineDigits)) {
    return { action: "skipped", reason: `line ${lineDigits || "(none)"} not enabled` };
  }

  if (hasValue(field(item, "Seller Lead"))) return { action: "skipped", reason: "already linked" };
  if (hasValue(field(item, "Contact"))) return { action: "skipped", reason: "saved contact" };

  const caller = callerDigits(firstText(field(item, "Contact Number")));
  if (!caller) return { action: "skipped", reason: "no caller number" };

  // Empty fields are left out of an item, so read the field ID from the app.
  const commsApp = await podioApi<App>(comms, "GET", `/app/${comms.appId}`);
  const sellerLeadField = appField(commsApp, "Seller Lead");
  if (!sellerLeadField) throw new Error('No "Seller Lead" field in Communications app');

  // Caller already has a lead that smrtPhone did not link: just link the call.
  const existing = await findLeadByPhone(leads, caller);
  if (existing !== null) {
    await linkCall(comms, itemId, sellerLeadField.external_id, existing);
    return { action: "linked", leadId: existing };
  }

  const line = await findLine(lineDigits).catch((err) => {
    console.error("Smrtphone line lookup failed:", err);
    return null;
  });
  const status = firstText(field(item, "Inbound Status"));
  const recording = firstText(field(item, "Call Recording"));

  // Seller Lead fields that are set by label: Smrtphone # and Incoming Communication.
  const leadApp = await podioApi<App>(leads, "GET", `/app/${leads.appId}`);
  const extraFields: Record<string, unknown> = {};
  const lineField = appField(leadApp, "Smrtphone #");
  if (line && lineField) extraFields[lineField.external_id] = [line.id];
  const incoming = appField(leadApp, "Incoming Communication");
  const callOption = incoming?.config?.settings?.options?.find(
    (o) => o.status === "active" && norm(o.text) === "incomingcall",
  );
  if (incoming && callOption) extraFields[incoming.external_id] = [callOption.id];

  const lineText = line?.name || (lineDigits ? pretty(lineDigits) : "unknown line");
  const notes =
    `New caller, lead created automatically from an incoming call to ${lineText} ` +
    `on ${new Date().toISOString()}.` +
    (status ? ` Call status: ${status}.` : "") +
    (recording ? ` Recording: ${recording}` : "");

  const base = {
    name: `New caller -- ${pretty(caller)} -- ${lineText}`,
    address: "",
    // US numbers are stored as 10 digits like other leads; others keep their "+".
    phoneDigits: caller.length === 10 ? caller : `+${caller}`,
    notes,
  };
  let created = await createSellerLead(leads, { ...base, extraFields });
  if (!created.ok && Object.keys(extraFields).length > 0) {
    // Never lose the lead over an optional field: retry with the basics only.
    console.error("Create with extra fields failed, retrying without:", created.error);
    created = await createSellerLead(leads, base);
  }
  if (!created.ok || !created.itemId) throw new Error(created.ok ? "No item id returned" : created.error);

  let linked = true;
  try {
    await linkCall(comms, itemId, sellerLeadField.external_id, created.itemId);
  } catch (err) {
    linked = false;
    console.error("Linking call to new lead failed:", err);
  }
  return { action: "created", leadId: created.itemId, linked };
}

async function linkCall(env: PodioEnv, commId: number, externalId: string, leadId: number): Promise<void> {
  await podioApi(env, "PUT", `/item/${commId}`, { fields: { [externalId]: [leadId] } });
}
