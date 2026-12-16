// Aura Solutions – Xero connection (office users only).
// Holds the Xero tokens server-side; the browser never sees them.
// Secrets needed (Supabase → Edge Functions → Secrets): XERO_CLIENT_ID, XERO_CLIENT_SECRET
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CLIENT_ID = Deno.env.get("XERO_CLIENT_ID") || "CB78FE23415F4FE4A593617287A93E4E";
const CLIENT_SECRET = Deno.env.get("XERO_CLIENT_SECRET") || "";
const REDIRECT = `${SUPABASE_URL}/functions/v1/xero-callback`;
const SCOPES = "openid profile email offline_access accounting.invoices accounting.payments accounting.contacts accounting.settings accounting.attachments";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

async function officeUser(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await admin.auth.getUser(token);
  const uid = data?.user?.id;
  if (!uid) return null;
  const { data: p } = await admin.from("profiles").select("id,full_name,role,active").eq("id", uid).maybeSingle();
  if (!p || p.active === false || p.role !== "admin") return null;
  return p;
}

async function connection() {
  const { data } = await admin.from("xero_connection").select("*").eq("id", 1).maybeSingle();
  if (!data?.refresh_token) throw new Error("Xero is not connected yet.");
  if (data.expires_at && new Date(data.expires_at).getTime() > Date.now() + 60_000) return data;
  const r = await fetch("https://identity.xero.com/connect/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa(`${CLIENT_ID}:${CLIENT_SECRET}`) },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: data.refresh_token }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error("Xero sign-in has expired – please reconnect Xero. (" + (t.error || r.status) + ")");
  const upd = { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: new Date(Date.now() + (t.expires_in || 1800) * 1000).toISOString(), updated_at: new Date().toISOString() };
  await admin.from("xero_connection").update(upd).eq("id", 1);
  return { ...data, ...upd };
}

async function xero(path: string, init: RequestInit = {}) {
  const c = await connection();
  const r = await fetch("https://api.xero.com/api.xro/2.0/" + path, {
    ...init,
    headers: { Authorization: "Bearer " + c.access_token, "Xero-tenant-id": c.tenant_id, Accept: "application/json", ...(init.headers || {}) },
  });
  const text = await r.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!r.ok) {
    const v = body?.Elements?.[0]?.ValidationErrors?.map((e: any) => e.Message).join("; ") || body?.Message || body?.Detail || text || r.status;
    throw new Error("Xero: " + v);
  }
  return body;
}

function cardLabel(n: any) { const t = String(n || ""); return /capital|on tap/i.test(t) ? "Capital on Tap" : /hsbc/i.test(t) ? "HSBC" : (t || "card"); }
const q = (s: string) => String(s || "").replace(/"/g, '\\"');

const normName = (n: string) => String(n || "").toLowerCase().replace(/&/g, " and ").replace(/\b(limited|ltd|plc|llp|uk|the|co|company)\b/g, " ").replace(/[^a-z0-9]+/g, "");
const joinAddress = (a: any) => [a.AddressLine1, a.AddressLine2, a.AddressLine3, a.AddressLine4, a.City, a.Region].filter(Boolean).join(", ");
// Xero payment terms <-> the app's wording ("30 days EOM", "14 days", "Due on receipt")
function termsFromXero(t: any): string | null {
  if (!t || !t.Type) return null;
  const d = Number(t.Day || 0);
  if (t.Type === "DAYSAFTERBILLDATE") return d === 0 ? "Due on receipt" : `${d} days`;
  if (t.Type === "DAYSAFTERBILLMONTH") return `${d} days EOM`;
  if (t.Type === "OFFOLLOWINGMONTH" && d >= 28) return "30 days EOM";
  return null;
}
function termsToXero(s: string | null): any {
  const t = String(s || "").trim(); if (!t) return null;
  if (/receipt/i.test(t)) return { Day: 0, Type: "DAYSAFTERBILLDATE" };
  const n = parseInt((t.match(/(\d+)/) || [])[1], 10); if (isNaN(n)) return null;
  if (/eom|end of month/i.test(t)) return { Day: n, Type: "DAYSAFTERBILLMONTH" };
  return { Day: n, Type: "DAYSAFTERBILLDATE" };
}
function dueDate(terms: string | null, d: Date) {
  const t = String(terms || "30 days EOM");
  if (/eom|end of month/i.test(t)) return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).toISOString().slice(0, 10);
  if (/receipt/i.test(t)) return d.toISOString().slice(0, 10);
  const n = parseInt((t.match(/(\d+)/) || [])[1], 10);
  return new Date(d.getTime() + (isNaN(n) ? 30 : n) * 864e5).toISOString().slice(0, 10);
}

// one Xero line: account, VAT and tracking (e.g. Service: Waste removal) can be set per line
const lineItem = (defAcc: string, defTax: string) => (l: any) => l.note ? { Description: String(l.description).slice(0, 4000) } : ({
  Description: String(l.description).slice(0, 4000), Quantity: Number(l.quantity) || 1, UnitAmount: Number(l.unit_amount),
  AccountCode: l.account_code || defAcc || undefined, TaxType: l.tax_type || defTax || undefined,
  Tracking: (l.tracking || []).filter((t: any) => t && t.name && t.option).map((t: any) => ({ Name: t.name, Option: t.option })),
});

function xeroAddress(c: any): any | null {
  if (!(c.address_line1 || c.town || c.address || c.postcode)) return null;
  if (c.address_line1 || c.town) return { AddressType: "POBOX", AddressLine1: c.address_line1 || "", AddressLine2: c.address_line2 || "", City: c.town || "", Region: c.county || "", PostalCode: c.postcode || "", Country: "United Kingdom" };
  const parts = String(c.address || "").split(/\s*,\s*/).filter(Boolean);
  const lines = parts.length > 4 ? [...parts.slice(0, 3), parts.slice(3).join(", ")] : parts;
  return { AddressType: "POBOX", AddressLine1: lines[0] || "", AddressLine2: lines[1] || "", AddressLine3: lines[2] || "", AddressLine4: lines[3] || "", PostalCode: c.postcode || "" };
}
async function ensureContact(table: "customers" | "suppliers", id: string) {
  const { data: c } = await admin.from(table).select("*").eq("id", id).maybeSingle();
  if (!c) throw new Error("Contact not found.");
  if (c.xero_contact_id) return c.xero_contact_id as string;
  const name = c.company_name || c.name;
  const found = await xero(`Contacts?where=${encodeURIComponent(`Name=="${q(name)}"`)}`);
  let cid = found?.Contacts?.[0]?.ContactID;
  if (!cid) {
    const created = await xero("Contacts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Contacts: [{ Name: name, EmailAddress: c.invoice_email || c.accounts_email || c.email || undefined, Phones: c.phone ? [{ PhoneType: "DEFAULT", PhoneNumber: c.phone }] : undefined, Addresses: xeroAddress(c) ? [xeroAddress(c)] : undefined, TaxNumber: c.vat_number || undefined }] }),
    });
    cid = created?.Contacts?.[0]?.ContactID;
  }
  if (!cid) throw new Error("Could not find or create the contact in Xero.");
  await admin.from(table).update({ xero_contact_id: cid }).eq("id", id);
  return cid as string;
}

async function resolveInvoice(kind: string, id: string) {
  // which Xero invoice, which customer and which table records it – for jobs, part invoices, hire periods and one-off sales
  let xid: string | null = null, customerId: string | null = null, table = "", key = "", sentCols: [string, string] = ["sent_at", "sent_to"];
  if (kind === "job") {
    const { data: f } = await admin.from("job_finance").select("xero_invoice_id").eq("job_id", id).maybeSingle();
    const { data: j } = await admin.from("jobs").select("customer_id").eq("id", id).maybeSingle();
    xid = f?.xero_invoice_id || null; customerId = j?.customer_id || null; table = "job_finance"; key = "job_id"; sentCols = ["invoice_sent_at", "invoice_sent_to"];
  } else if (kind === "part") {
    const { data: p } = await admin.from("job_invoices").select("xero_invoice_id,job_id").eq("id", id).maybeSingle();
    const { data: j } = p ? await admin.from("jobs").select("customer_id").eq("id", p.job_id).maybeSingle() : { data: null };
    xid = p?.xero_invoice_id || null; customerId = j?.customer_id || null; table = "job_invoices"; key = "id";
  } else if (kind === "hire") {
    const { data: hi } = await admin.from("hire_invoices").select("xero_invoice_id,hire_id").eq("id", id).maybeSingle();
    const { data: h } = hi ? await admin.from("hires").select("customer_id").eq("id", hi.hire_id).maybeSingle() : { data: null };
    xid = hi?.xero_invoice_id || null; customerId = h?.customer_id || null; table = "hire_invoices"; key = "id";
  } else if (kind === "sale") {
    const { data: si } = await admin.from("sales_invoices").select("xero_invoice_id,customer_id").eq("id", id).maybeSingle();
    xid = si?.xero_invoice_id || null; customerId = si?.customer_id || null; table = "sales_invoices"; key = "id";
  } else if (kind === "contract") {
    const { data: ci } = await admin.from("contract_invoices").select("xero_invoice_id,contract_id").eq("id", id).maybeSingle();
    const { data: c } = ci ? await admin.from("contracts").select("customer_id").eq("id", ci.contract_id).maybeSingle() : { data: null };
    xid = ci?.xero_invoice_id || null; customerId = c?.customer_id || null; table = "contract_invoices"; key = "id";
  }
  return { xid, customerId, table, key, sentCols };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await officeUser(req);
    if (!user) return json({ error: "Only admin accounts can use finance and the Xero link." }, 403);
    const body = await req.json().catch(() => ({}));
    const action = body.action;

    if (action === "connect") {
      if (!CLIENT_ID || !CLIENT_SECRET) return json({ error: "The Xero app keys haven't been added to Supabase yet (XERO_CLIENT_ID and XERO_CLIENT_SECRET)." }, 400);
      const state = crypto.randomUUID().replace(/-/g, "");
      await admin.from("xero_oauth_state").insert({ state, user_id: user.id, user_name: user.full_name });
      const url = "https://login.xero.com/identity/connect/authorize?" + new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: SCOPES, state });
      return json({ url });
    }

    if (action === "disconnect") {
      await admin.from("xero_connection").update({ access_token: null, refresh_token: null, expires_at: null, tenant_id: null, tenant_name: null }).eq("id", 1);
      return json({ ok: true });
    }

    if (action === "options") {
      const [acc, tax, themes, trk] = await Promise.all([xero("Accounts"), xero("TaxRates"), xero("BrandingThemes"), xero("TrackingCategories?includeArchived=false")]);
      return json({
        accounts: (acc?.Accounts || []).filter((a: any) => a.Status === "ACTIVE" && ["REVENUE", "SALES", "OTHERINCOME"].includes(a.Type)).map((a: any) => ({ code: a.Code, name: a.Name })),
        bankAccounts: (acc?.Accounts || []).filter((a: any) => a.Status === "ACTIVE" && a.Type === "BANK").map((a: any) => ({ id: a.AccountID, code: a.Code || null, name: a.Name, type: a.BankAccountType || null })),
        expenseAccounts: (acc?.Accounts || []).filter((a: any) => a.Status === "ACTIVE" && ["DIRECTCOSTS", "EXPENSE", "OVERHEADS"].includes(a.Type)).map((a: any) => ({ code: a.Code, name: a.Name, type: a.Type })),
        taxRates: (tax?.TaxRates || []).filter((t: any) => t.Status === "ACTIVE").map((t: any) => ({ type: t.TaxType, name: t.Name, rate: t.EffectiveRate, sales: t.CanApplyToRevenue, purchases: t.CanApplyToExpenses })),
        themes: (themes?.BrandingThemes || []).map((t: any) => ({ id: t.BrandingThemeID, name: t.Name })),
        tracking: (trk?.TrackingCategories || []).filter((c: any) => c.Status === "ACTIVE").map((c: any) => ({ id: c.TrackingCategoryID, name: c.Name, options: (c.Options || []).filter((o: any) => o.Status === "ACTIVE").map((o: any) => ({ id: o.TrackingOptionID, name: o.Name })) })),
      });
    }

    if (action === "save_settings") {
      const { data } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const settings = { ...(data?.settings || {}), ...(body.settings || {}) };
      await admin.from("xero_connection").upsert({ id: 1, settings, updated_at: new Date().toISOString() });
      return json({ ok: true, settings });
    }

    if (action === "create_invoice") {
      const { data: job } = await admin.from("jobs").select("id,job_number,reference,customer_po,customer_id").eq("id", body.job_id).maybeSingle();
      if (!job) return json({ error: "Job not found." }, 404);
      const { data: fin0 } = await admin.from("job_finance").select("xero_invoice_id").eq("job_id", job.id).maybeSingle();
      if (fin0?.xero_invoice_id) return json({ error: "This job already has a Xero invoice." }, 400);
      if (!job.customer_id) return json({ error: "The job has no customer." }, 400);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      if (!s.sales_account_code || !s.sales_tax_type) return json({ error: "Choose the Xero sales account and VAT rate in the Xero settings first." }, 400);
      // lines with no price are allowed when they list what a bundled price includes
      const lines = (body.lines || []).filter((l: any) => l.description && (Number(l.unit_amount) !== 0 || l.included));
      if (!lines.some((l: any) => Number(l.unit_amount) !== 0)) return json({ error: "Add at least one invoice line with a price." }, 400);
      const contactId = await ensureContact("customers", job.customer_id);
      const { data: cust } = await admin.from("customers").select("payment_terms").eq("id", job.customer_id).maybeSingle();
      // dated the last visit (or the job date) – sent by the app; today if none given
      const today = /^\d{4}-\d{2}-\d{2}$/.test(String(body.invoice_date || "")) && String(body.invoice_date) <= new Date().toISOString().slice(0, 10) ? new Date(String(body.invoice_date) + "T12:00:00Z") : new Date();
      const inv = await xero("Invoices", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Invoices: [{
          Type: "ACCREC", Contact: { ContactID: contactId }, Date: today.toISOString().slice(0, 10), DueDate: dueDate(cust?.payment_terms ?? null, today),
          LineAmountTypes: "Exclusive", Status: "DRAFT", Reference: (String(body.reference || "").trim() || [job.customer_po || job.reference, job.job_number ? "Job " + job.job_number : ""].filter(Boolean).join(" · ")).slice(0, 255) || undefined,
          BrandingThemeID: s.branding_theme_id || undefined,
          LineItems: lines.map(lineItem(s.sales_account_code, s.sales_tax_type)),
        }] }),
      });
      const x = inv?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the invoice.");
      const now = new Date().toISOString();
      await admin.from("jobs").update({ invoiced_at: now, invoiced_by_name: user.full_name }).eq("id", job.id);
      await admin.from("job_finance").upsert({ job_id: job.id, xero_invoice_id: x.InvoiceID, invoice_number: x.InvoiceNumber || null, xero_invoice_status: x.Status, xero_invoice_total: x.Total, invoice_net_amount: x.SubTotal, xero_synced_at: now, updated_at: now }, { onConflict: "job_id" });
      return json({ ok: true, invoice: { id: x.InvoiceID, number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total } });
    }

    if (action === "create_hire_invoice") {
      // one billing period of a hire: rental (pro rata), delivery / set-up, visits and fuel – the period goes on the reference
      const { data: h } = await admin.from("hires").select("id,hire_number,customer_id,reference,customer_po,title").eq("id", body.hire_id).maybeSingle();
      if (!h) return json({ error: "Hire not found." }, 404);
      const ps = String(body.period_start || ""), pe = String(body.period_end || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ps) || !/^\d{4}-\d{2}-\d{2}$/.test(pe) || pe < ps) return json({ error: "The billing period isn't valid." }, 400);
      const { data: clash } = await admin.from("hire_invoices").select("id,period_start,period_end").eq("hire_id", h.id).not("xero_invoice_id", "is", null).lte("period_start", pe).gte("period_end", ps);
      if (clash?.length) return json({ error: "Part of this period has already been invoiced." }, 400);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      if (!s.sales_account_code || !s.sales_tax_type) return json({ error: "Choose the Xero sales account and VAT rate in the Xero settings first." }, 400);
      // a description-only heading line (site, period, ongoing / final) is allowed alongside the priced lines
      const lines = (body.lines || []).filter((l: any) => l.description && (Number(l.unit_amount) !== 0 || l.note));
      if (!lines.some((l: any) => !l.note)) return json({ error: "Add at least one invoice line with a price." }, 400);
      const contactId = await ensureContact("customers", h.customer_id);
      const { data: cust } = await admin.from("customers").select("payment_terms").eq("id", h.customer_id).maybeSingle();
      const fmt = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
      const today = new Date();
      const ref = (String(body.reference || "").trim() || [h.customer_po || h.reference, "Hire " + h.hire_number, fmt(ps) + " – " + fmt(pe)].filter(Boolean).join(" · ")).slice(0, 255);
      const inv = await xero("Invoices", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Invoices: [{
          Type: "ACCREC", Contact: { ContactID: contactId }, Date: today.toISOString().slice(0, 10), DueDate: dueDate(cust?.payment_terms ?? null, today),
          LineAmountTypes: "Exclusive", Status: "DRAFT", Reference: ref, BrandingThemeID: s.branding_theme_id || undefined,
          LineItems: lines.map(lineItem(s.sales_account_code, s.sales_tax_type)),
        }] }),
      });
      const x = inv?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the invoice.");
      const { data: hi, error: he } = await admin.from("hire_invoices").insert({ hire_id: h.id, period_start: ps, period_end: pe, lines: body.store_lines || lines, net_total: x.SubTotal, cost_total: body.cost_total ?? null, xero_invoice_id: x.InvoiceID, invoice_number: x.InvoiceNumber || null, status: x.Status, created_by_name: user.full_name }).select("id").single();
      if (he) throw new Error(he.message);
      const chargeIds = (body.charge_ids || []).filter(Boolean);
      if (chargeIds.length) await admin.from("hire_charges").update({ invoice_id: hi.id }).in("id", chargeIds).eq("hire_id", h.id);
      const { data: hh } = await admin.from("hires").select("billed_to").eq("id", h.id).maybeSingle();
      if (!hh?.billed_to || hh.billed_to < pe) await admin.from("hires").update({ billed_to: pe, updated_at: new Date().toISOString() }).eq("id", h.id);
      return json({ ok: true, hire_invoice_id: hi.id, invoice: { id: x.InvoiceID, number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total } });
    }

    if (action === "update_hire_invoice") {
      // change a hire invoice that's still a draft in Xero – same invoice number, lines replaced
      const { data: hi } = await admin.from("hire_invoices").select("id,hire_id,xero_invoice_id").eq("id", body.hire_invoice_id).maybeSingle();
      if (!hi?.xero_invoice_id) return json({ error: "No Xero invoice for this hire period." }, 400);
      const cur = (await xero(`Invoices/${hi.xero_invoice_id}`))?.Invoices?.[0];
      if (!cur) throw new Error("Invoice not found in Xero.");
      if (!["DRAFT", "SUBMITTED"].includes(cur.Status)) return json({ error: "This invoice has already been approved in Xero, so it can't be changed from here – credit or void it in Xero instead." }, 400);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      const lines = (body.lines || []).filter((l: any) => l.description && (Number(l.unit_amount) !== 0 || l.note));
      if (!lines.some((l: any) => !l.note)) return json({ error: "Add at least one invoice line with a price." }, 400);
      const ref = String(body.reference || "").trim().slice(0, 255);
      const r = await xero("Invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{ InvoiceID: hi.xero_invoice_id, Reference: ref || cur.Reference || undefined, LineItems: lines.map(lineItem(s.sales_account_code, s.sales_tax_type)) }] }) });
      const x = r?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the invoice.");
      await admin.from("hire_invoices").update({ lines: body.store_lines || lines, net_total: x.SubTotal, cost_total: body.cost_total ?? null, status: x.Status, invoice_number: x.InvoiceNumber || null }).eq("id", hi.id);
      await admin.from("hire_charges").update({ invoice_id: null }).eq("invoice_id", hi.id);
      const chargeIds = (body.charge_ids || []).filter(Boolean);
      if (chargeIds.length) await admin.from("hire_charges").update({ invoice_id: hi.id }).in("id", chargeIds).eq("hire_id", hi.hire_id);
      return json({ ok: true, hire_invoice_id: hi.id, invoice: { id: x.InvoiceID, number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total } });
    }

    if (action === "attach_hire") {
      const { data: hi } = await admin.from("hire_invoices").select("xero_invoice_id").eq("id", body.hire_invoice_id).maybeSingle();
      if (!hi?.xero_invoice_id) return json({ error: "No Xero invoice for this hire period." }, 400);
      const bytes = Uint8Array.from(atob(body.base64 || ""), (ch) => ch.charCodeAt(0));
      const name = String(body.filename || "Hire statement.pdf").replace(/[^A-Za-z0-9 ._-]+/g, "-");
      await xero(`Invoices/${hi.xero_invoice_id}/Attachments/${encodeURIComponent(name)}?IncludeOnline=true`, { method: "PUT", headers: { "Content-Type": body.content_type || "application/pdf" }, body: bytes });
      return json({ ok: true });
    }

    if (action === "create_contract_invoice") {
      // one month of a contract's fixed fee, in arrears – dated on the billing day
      const { data: c } = await admin.from("contracts").select("id,customer_id,title,reference,customer_po").eq("id", body.contract_id).maybeSingle();
      if (!c) return json({ error: "Contract not found." }, 404);
      const ps = String(body.period_start || ""), pe = String(body.period_end || ""), idt = String(body.invoice_date || "");
      if (![ps, pe, idt].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) || pe < ps) return json({ error: "The billing period isn't valid." }, 400);
      const { data: clash } = await admin.from("contract_invoices").select("id").eq("contract_id", c.id).eq("invoice_date", idt).not("xero_invoice_id", "is", null);
      if (clash?.length) return json({ error: "This month has already been invoiced." }, 400);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      if (!s.sales_account_code || !s.sales_tax_type) return json({ error: "Choose the Xero sales account and VAT rate in the Xero settings first." }, 400);
      const lines = (body.lines || []).filter((l: any) => l.description && Number(l.unit_amount) !== 0);
      if (!lines.length) return json({ error: "Add at least one invoice line with a price." }, 400);
      const contactId = await ensureContact("customers", c.customer_id);
      const { data: cust } = await admin.from("customers").select("payment_terms").eq("id", c.customer_id).maybeSingle();
      const today = idt <= new Date().toISOString().slice(0, 10) ? new Date(idt + "T12:00:00Z") : new Date();
      const ref = (String(body.reference || "").trim() || c.customer_po || c.reference || c.title || "").slice(0, 255) || undefined;
      const inv = await xero("Invoices", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Invoices: [{
          Type: "ACCREC", Contact: { ContactID: contactId }, Date: today.toISOString().slice(0, 10), DueDate: dueDate(cust?.payment_terms ?? null, today),
          LineAmountTypes: "Exclusive", Status: "DRAFT", Reference: ref, BrandingThemeID: s.branding_theme_id || undefined,
          LineItems: lines.map(lineItem(s.sales_account_code, s.sales_tax_type)),
        }] }),
      });
      const x = inv?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the invoice.");
      const { data: ci, error: ce } = await admin.from("contract_invoices").insert({ contract_id: c.id, period_start: ps, period_end: pe, invoice_date: idt, lines, net_total: x.SubTotal, xero_invoice_id: x.InvoiceID, invoice_number: x.InvoiceNumber || null, status: x.Status, created_by_name: user.full_name }).select("id").single();
      if (ce) throw new Error(ce.message);
      return json({ ok: true, contract_invoice_id: ci.id, invoice: { id: x.InvoiceID, number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total } });
    }

    if (action === "sync_contract_invoice") {
      const { data: ci } = await admin.from("contract_invoices").select("id,xero_invoice_id").eq("id", body.contract_invoice_id).maybeSingle();
      if (!ci?.xero_invoice_id) return json({ error: "No Xero invoice for this month." }, 400);
      const x = (await xero(`Invoices/${ci.xero_invoice_id}`))?.Invoices?.[0];
      if (!x) throw new Error("Invoice not found in Xero.");
      if (x.Status === "VOIDED" || x.Status === "DELETED") { await admin.from("contract_invoices").delete().eq("id", ci.id); return json({ ok: true, removed: true, status: x.Status }); }
      await admin.from("contract_invoices").update({ invoice_number: x.InvoiceNumber || null, status: x.Status, net_total: x.SubTotal }).eq("id", ci.id);
      return json({ ok: true, invoice: { number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total } });
    }

    if (action === "delete_draft_invoice") {
      // 3 Dec 2026: delete a sales invoice that is still a DRAFT in Xero (never one that's approved, sent or paid)
      const id = String(body.invoice_id || "");
      if (!id) return json({ error: "No invoice given." }, 400);
      const x = (await xero(`Invoices/${id}`))?.Invoices?.[0];
      if (!x) return json({ error: "Invoice not found in Xero." }, 404);
      if (x.Type !== "ACCREC") return json({ error: "That isn't a sales invoice." }, 400);
      if (x.Status !== "DRAFT" && x.Status !== "SUBMITTED") return json({ error: `${x.InvoiceNumber} is ${x.Status} in Xero – only drafts can be deleted from the app.` }, 400);
      await xero("Invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{ InvoiceID: id, Status: "DELETED" }] }) });
      return json({ ok: true, number: x.InvoiceNumber });
    }

    if (action === "sync_hire_invoice") {
      const { data: hi } = await admin.from("hire_invoices").select("id,hire_id,period_start,period_end,xero_invoice_id").eq("id", body.hire_invoice_id).maybeSingle();
      if (!hi?.xero_invoice_id) return json({ error: "No Xero invoice for this hire period." }, 400);
      const x = (await xero(`Invoices/${hi.xero_invoice_id}`))?.Invoices?.[0];
      if (!x) throw new Error("Invoice not found in Xero.");
      if (x.Status === "VOIDED" || x.Status === "DELETED") {
        // voided in Xero: free the period and its charges so it can be invoiced again
        await admin.from("hire_charges").update({ invoice_id: null }).eq("invoice_id", hi.id);
        await admin.from("hire_invoices").delete().eq("id", hi.id);
        const { data: last } = await admin.from("hire_invoices").select("period_end").eq("hire_id", hi.hire_id).not("xero_invoice_id", "is", null).order("period_end", { ascending: false }).limit(1);
        await admin.from("hires").update({ billed_to: last?.[0]?.period_end || null }).eq("id", hi.hire_id);
        return json({ ok: true, removed: true, status: x.Status });
      }
      await admin.from("hire_invoices").update({ invoice_number: x.InvoiceNumber || null, status: x.Status, net_total: x.SubTotal }).eq("id", hi.id);
      return json({ ok: true, invoice: { number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total, amount_due: x.AmountDue, amount_paid: x.AmountPaid } });
    }

    if (action === "attach") {
      const { data: job } = await admin.from("job_finance").select("xero_invoice_id").eq("job_id", body.job_id).maybeSingle();
      if (!job?.xero_invoice_id) return json({ error: "No Xero invoice on this job." }, 400);
      const bytes = Uint8Array.from(atob(body.base64 || ""), (ch) => ch.charCodeAt(0));
      const name = String(body.filename || "document.pdf").replace(/[^A-Za-z0-9 ._-]+/g, "-");
      await xero(`Invoices/${job.xero_invoice_id}/Attachments/${encodeURIComponent(name)}?IncludeOnline=true`, { method: "PUT", headers: { "Content-Type": body.content_type || "application/pdf" }, body: bytes });
      return json({ ok: true });
    }

    if (action === "sync_invoice") {
      const { data: job } = await admin.from("job_finance").select("job_id,xero_invoice_id").eq("job_id", body.job_id).maybeSingle();
      if (!job?.xero_invoice_id) return json({ error: "No Xero invoice on this job." }, 400);
      const r = await xero(`Invoices/${job.xero_invoice_id}`);
      const x = r?.Invoices?.[0];
      if (!x) throw new Error("Invoice not found in Xero.");
      const upd: any = { invoice_number: x.InvoiceNumber || null, xero_invoice_status: x.Status, xero_invoice_total: x.Total, invoice_net_amount: x.SubTotal, xero_synced_at: new Date().toISOString() };
      if (x.Status === "VOIDED" || x.Status === "DELETED") {
        upd.xero_invoice_id = null; upd.invoice_number = null; upd.invoice_net_amount = null; upd.invoice_lines = null;
        await admin.from("jobs").update({ invoiced_at: null, invoiced_by_name: null }).eq("id", job.job_id);
      }
      await admin.from("job_finance").update({ ...upd, updated_at: new Date().toISOString() }).eq("job_id", job.job_id);
      return json({ ok: true, invoice: { number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total, amount_due: x.AmountDue, amount_paid: x.AmountPaid } });
    }

    if (action === "push_po") {
      const { data: po } = await admin.from("purchase_orders").select("*").eq("id", body.po_id).maybeSingle();
      if (!po) return json({ error: "PO not found." }, 404);
      if (!po.supplier_id) return json({ error: "The PO has no supplier." }, 400);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      const contactId = await ensureContact("suppliers", po.supplier_id);
      let ref = "";
      if (po.job_id) { const { data: j } = await admin.from("jobs").select("job_number").eq("id", po.job_id).maybeSingle(); ref = j?.job_number || ""; }
      const lines = (po.lines || []).filter((l: any) => l.description).map((l: any) => ({ description: l.description + (l.unit ? " (" + l.unit + ")" : ""), quantity: l.qty, unit_amount: l.unit_price, account_code: l.account_code, tax_type: l.tax_type, tracking: l.tracking }));
      if (!lines.length) return json({ error: "The PO has no lines." }, 400);
      const payload: any = {
        PurchaseOrderNumber: po.po_number, Contact: { ContactID: contactId }, Date: po.order_date, DeliveryDate: po.required_date || undefined,
        Reference: ref || (po.job_id ? "" : "Overhead"), LineAmountTypes: "Exclusive", Status: po.status === "cancelled" ? "DELETED" : po.status === "draft" ? "DRAFT" : "AUTHORISED",
        DeliveryInstructions: po.notes ? String(po.notes).slice(0, 500) : undefined,
        LineItems: lines.map(lineItem(s.cost_account_code || "325", s.purchase_tax_type || "INPUT2")),
      };
      if (po.xero_po_id) payload.PurchaseOrderID = po.xero_po_id;
      const r = await xero("PurchaseOrders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ PurchaseOrders: [payload] }) });
      const x = r?.PurchaseOrders?.[0];
      if (!x?.PurchaseOrderID) throw new Error("Xero didn't return the purchase order.");
      await admin.from("purchase_orders").update({ xero_po_id: x.PurchaseOrderID }).eq("id", po.id);
      return json({ ok: true, xero_po_id: x.PurchaseOrderID, status: x.Status });
    }

    if (action === "sync_po") {
      // Bills made from a Xero PO carry the PO number as their reference
      const { data: po } = await admin.from("purchase_orders").select("id,po_number,supplier_id,xero_po_id").eq("id", body.po_id).maybeSingle();
      if (!po) return json({ error: "PO not found." }, 404);
      const where = encodeURIComponent(`Type=="ACCPAY" AND Reference=="${q(po.po_number)}" AND Status!="DELETED" AND Status!="VOIDED"`);
      const r = await xero(`Invoices?where=${where}`);
      const bills = (r?.Invoices || []);
      let poStatus = null;
      if (po.xero_po_id) { try { const p = await xero(`PurchaseOrders/${po.xero_po_id}`); poStatus = p?.PurchaseOrders?.[0]?.Status || null; } catch (_) { /* ignore */ } }
      if (bills.length) {
        const amt = Math.round(bills.reduce((a: number, b: any) => a + Number(b.SubTotal || 0), 0) * 100) / 100;
        const b0 = bills[0];
        const d = String(b0.DateString || b0.Date || "").slice(0, 10);
        await admin.from("purchase_orders").update({ supplier_invoice_amount: amt, supplier_invoice_number: bills.map((b: any) => b.InvoiceNumber).filter(Boolean).join(", ") || null, supplier_invoice_date: /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null, status: "invoiced" }).eq("id", po.id);
      }
      return json({ ok: true, po_status: poStatus, bills: bills.map((b: any) => ({ number: b.InvoiceNumber, subtotal: b.SubTotal, total: b.Total, status: b.Status, due: b.AmountDue })) });
    }

    if (action === "sync_tracking") {
      // Keep a Xero tracking category (default "Resource") in step with the app's resource list
      const catName = String(body.name || "Resource").slice(0, 100);
      const { data: res } = await admin.from("finance_categories").select("id,name,active,xero_tracking_option_id").eq("kind", "resource").order("sort");
      const all = await xero("TrackingCategories?includeArchived=true");
      let cat = (all?.TrackingCategories || []).find((c: any) => c.Name === catName);
      if (!cat) {
        const made = await xero("TrackingCategories", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Name: catName }) });
        cat = made?.TrackingCategories?.[0];
        if (!cat?.TrackingCategoryID) throw new Error("Xero didn't create the tracking category.");
        cat.Options = [];
      } else if (cat.Status === "ARCHIVED") {
        await xero(`TrackingCategories/${cat.TrackingCategoryID}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Name: catName, Status: "ACTIVE" }) });
      }
      const opts: any[] = cat.Options || [];
      const report: string[] = [];
      for (const r of res || []) {
        const name = String(r.name).slice(0, 100);
        let o = opts.find((x: any) => x.TrackingOptionID === r.xero_tracking_option_id) || opts.find((x: any) => x.Name === name);
        if (r.active === false) {
          if (o && o.Status !== "ARCHIVED") {
            try { await xero(`TrackingCategories/${cat.TrackingCategoryID}/Options/${o.TrackingOptionID}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Name: o.Name, Status: "ARCHIVED" }) }); report.push("archived " + o.Name); }
            catch (e) { report.push("could not archive " + o.Name + ": " + (e as Error).message); }
          }
          continue;
        }
        if (!o) {
          const made = await xero(`TrackingCategories/${cat.TrackingCategoryID}/Options`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Name: name }) });
          o = made?.Options?.[0];
          report.push("added " + name);
        } else if (o.Name !== name || o.Status === "ARCHIVED") {
          const upd = await xero(`TrackingCategories/${cat.TrackingCategoryID}/Options/${o.TrackingOptionID}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Name: name, Status: "ACTIVE" }) });
          report.push((o.Name !== name ? "renamed " + o.Name + " to " : "re-activated ") + name);
          o = upd?.Options?.[0] || o;
        }
        if (o?.TrackingOptionID && o.TrackingOptionID !== r.xero_tracking_option_id) await admin.from("finance_categories").update({ xero_tracking_option_id: o.TrackingOptionID, xero_tracking_option: name }).eq("id", r.id);
        else await admin.from("finance_categories").update({ xero_tracking_option: name }).eq("id", r.id);
      }
      const { data: c } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      await admin.from("xero_connection").update({ settings: { ...(c?.settings || {}), tracking_category_name: catName, tracking_category_id: cat.TrackingCategoryID } }).eq("id", 1);
      return json({ ok: true, category: catName, changes: report });
    }

    if (action === "create_adhoc_invoice") {
      // a one-off invoice with no job (e.g. an equipment sale) – created as a DRAFT in Xero
      const { data: si } = await admin.from("sales_invoices").select("*").eq("id", body.sales_invoice_id).maybeSingle();
      if (!si) return json({ error: "Invoice not found." }, 404);
      if (si.xero_invoice_id) return json({ error: "This invoice is already in Xero." }, 400);
      if (!si.customer_id) return json({ error: "Choose the customer first." }, 400);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      if (!s.sales_account_code || !s.sales_tax_type) return json({ error: "Choose the Xero sales account and VAT rate in the Xero settings first." }, 400);
      const lines = (si.lines || []).filter((l: any) => l.description && Number(l.unit_amount) !== 0);
      if (!lines.length) return json({ error: "Add at least one line with a price." }, 400);
      const contactId = await ensureContact("customers", si.customer_id);
      const { data: cust } = await admin.from("customers").select("payment_terms").eq("id", si.customer_id).maybeSingle();
      const d = new Date((si.invoice_date || new Date().toISOString().slice(0, 10)) + "T12:00:00Z");
      const inv = await xero("Invoices", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Invoices: [{
          Type: "ACCREC", Contact: { ContactID: contactId }, Date: d.toISOString().slice(0, 10), DueDate: dueDate(cust?.payment_terms ?? null, d),
          LineAmountTypes: "Exclusive", Status: "DRAFT", Reference: (si.reference || "").slice(0, 255) || undefined, BrandingThemeID: s.branding_theme_id || undefined,
          LineItems: lines.map(lineItem(s.sales_account_code, s.sales_tax_type)),
        }] }),
      });
      const x = inv?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the invoice.");
      await admin.from("sales_invoices").update({ xero_invoice_id: x.InvoiceID, invoice_number: x.InvoiceNumber || null, status: x.Status, net_total: x.SubTotal, updated_at: new Date().toISOString() }).eq("id", si.id);
      return json({ ok: true, invoice: { id: x.InvoiceID, number: x.InvoiceNumber, status: x.Status, subtotal: x.SubTotal, total: x.Total } });
    }

    if (action === "create_bill") {
      // a supplier bill or receipt checked and allocated in the app -> an approved bill in Xero, with the PDF / photo and a note
      const { data: b } = await admin.from("bills").select("*").eq("id", body.bill_id).maybeSingle();
      if (!b) return json({ error: "Bill not found." }, 404);
      if (b.xero_bill_id) return json({ error: "This one is already in Xero." }, 400);
      const { data: lines0 } = await admin.from("bill_lines").select("*,jobs(job_number),hires(hire_number),contracts(title)").eq("bill_id", b.id).order("sort");
      const lines = (lines0 || []).filter((l: any) => l.description && Number(l.unit_price) !== 0);
      if (!lines.length) return json({ error: "Add at least one line with an amount." }, 400);
      if (lines.some((l: any) => !l.category_id)) return json({ error: "Pick a category (what it is in the accounts) on every line." }, 400);
      const { data: cats } = await admin.from("finance_categories").select("id,account_code,tax_type,xero_tracking_option,kind");
      const cat: Record<string, any> = {}; (cats || []).forEach((c: any) => cat[c.id] = c);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      const cardAcc = b.paid_by === "company_card" ? (b.paid_account_id || s.card_account_id || null) : null;
      if (b.paid_by === "company_card" && !cardAcc) return json({ error: "Pick which card / bank account it was paid from." }, 400);
      // who the bill is from: the supplier, or the person who paid for it themselves
      let contactId: string;
      if (b.paid_by === "staff" || b.paid_by === "director") {
        const nm = String(b.paid_by_name || "").trim(); if (!nm) return json({ error: "Say who paid for it." }, 400);
        const f = await xero(`Contacts?where=${encodeURIComponent(`Name=="${q(nm)}"`)}`);
        contactId = f?.Contacts?.[0]?.ContactID;
        if (!contactId) { const c = await xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [{ Name: nm }] }) }); contactId = c?.Contacts?.[0]?.ContactID; }
      } else {
        if (!b.supplier_id) return json({ error: "Pick the supplier first." }, 400);
        // 3 Dec 2026: receipts / shop purchases paid on a company card go in against the card contact
        // ("Debit Card" for the HSBC account, "Credit Card" for Capital on Tap) – not a new contact per shop
        const { data: sup } = await admin.from("suppliers").select("kinds").eq("id", b.supplier_id).maybeSingle();
        if (b.paid_by === "company_card" && (b.kind === "receipt" || (sup?.kinds || []).includes("shop"))) {
          const accName = String(b.paid_account_name || "");
          const cardName = (s.card_contacts && cardAcc && s.card_contacts[cardAcc]) || (/capital|on tap|credit/i.test(accName) ? "Credit Card" : "Debit Card");
          const f = await xero(`Contacts?where=${encodeURIComponent(`Name.ToLower()=="${q(cardName.toLowerCase())}"`)}`);
          contactId = f?.Contacts?.[0]?.ContactID;
          if (!contactId) { const c = await xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [{ Name: cardName }] }) }); contactId = c?.Contacts?.[0]?.ContactID; }
          b.__shop = String(b.supplier_name || "").trim();
        } else contactId = await ensureContact("suppliers", b.supplier_id);
      }
      if (!contactId) throw new Error("Couldn't find or create the contact in Xero.");
      // the same supplier invoice number already in Xero = a duplicate
      if (b.invoice_number) {
        const d = await xero(`Invoices?ContactIDs=${contactId}&InvoiceNumbers=${encodeURIComponent(String(b.invoice_number).replace(/,/g, " "))}&Statuses=DRAFT,SUBMITTED,AUTHORISED,PAID&summaryOnly=true`);
        const dup = (d?.Invoices || []).filter((x: any) => x.Type === "ACCPAY" && String(x.InvoiceNumber || "").trim().toLowerCase() === String(b.invoice_number).trim().toLowerCase());
        if (dup.length) return json({ error: `Xero already has invoice ${b.invoice_number} from this supplier (${dup[0].Status.toLowerCase()}). It looks like a duplicate.` }, 400);
      }
      const forWhat = (l: any) => l.jobs?.job_number ? "Job " + l.jobs.job_number : l.hires?.hire_number ? "Hire " + l.hires.hire_number : l.contracts?.title ? "Contract: " + l.contracts.title : "Overhead";
      const refs = [...new Set(lines.map(forWhat))];
      const tcName = s.tracking_category_name || "Resource";
      const items = lines.map((l: any) => {
        const c = cat[l.category_id] || {}, r = l.resource_id ? cat[l.resource_id] : null;
        return { Description: ((b.__shop ? b.__shop + " – " : "") + String(l.description) + " · " + forWhat(l)).slice(0, 4000), Quantity: Number(l.qty) || 1, UnitAmount: Number(l.unit_price), AccountCode: c.account_code || s.cost_account_code || "325", TaxType: l.tax_type || c.tax_type || s.purchase_tax_type || "INPUT2", Tracking: r?.xero_tracking_option ? [{ Name: tcName, Option: r.xero_tracking_option }] : [] };
      });
      const d0 = b.invoice_date || new Date().toISOString().slice(0, 10);
      const due = b.due_date || (b.paid_by === "account" ? dueDate("30 days EOM", new Date(d0 + "T12:00:00Z")) : d0);
      const inv = await xero("Invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{
        Type: "ACCPAY", Contact: { ContactID: contactId }, Date: d0, DueDate: due, InvoiceNumber: b.invoice_number || undefined,
        Reference: ((cardAcc ? "Paid by card – " + cardLabel(b.paid_account_name) + " · " : "") + (b.__shop ? b.__shop + " · " : "") + refs.join(" · ")).slice(0, 255), LineAmountTypes: b.amounts_inc_vat ? "Inclusive" : "Exclusive", Status: "AUTHORISED", LineItems: items }] }) });
      const x = inv?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the bill.");
      const warn: string[] = [];
      if (b.file_path) {
        try {
          const f = await admin.storage.from("bills").download(b.file_path);
          if (f.data) { const bytes = new Uint8Array(await f.data.arrayBuffer()); const nm = String(b.file_name || "bill.pdf").replace(/[^A-Za-z0-9 ._-]+/g, "-");
            await xero(`Invoices/${x.InvoiceID}/Attachments/${encodeURIComponent(nm)}`, { method: "PUT", headers: { "Content-Type": b.file_type || "application/pdf" }, body: bytes }); }
        } catch (e) { warn.push("the file didn't attach: " + (e as Error).message); }
      }
      // 16 Dec 2026: card receipts are left Awaiting Payment – matched to the card line when reconciling (no payment added here)
      const paid = false;
      const how = b.paid_by === "company_card" ? `Paid by card (${cardLabel(b.paid_account_name)}) – left as Awaiting Payment: match it to the card line when reconciling.` : b.paid_by === "staff" ? `Expense claim – repay ${b.paid_by_name}.` : b.paid_by === "director" ? `Paid personally by ${b.paid_by_name} (director) – post the payment to the Director's Loan Account.` : "Pay to the supplier as normal.";
      const note = ["Checked and approved in the Aura app by " + user.full_name + ".", "For: " + refs.join(", ") + ".", how, b.notes ? "Note: " + b.notes : ""].filter(Boolean).join(" ").slice(0, 2400);
      try { await xero(`Invoices/${x.InvoiceID}/History`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ HistoryRecords: [{ Details: note }] }) }); } catch (e) { warn.push("the note didn't save"); }
      await admin.from("bills").update({ status: "in_xero", xero_bill_id: x.InvoiceID, xero_number: x.InvoiceNumber || null, xero_status: paid ? "PAID" : x.Status, sent_to_xero_at: new Date().toISOString(), approved_by_name: user.full_name, net_total: x.SubTotal, vat_total: x.TotalTax, gross_total: x.Total, updated_at: new Date().toISOString() }).eq("id", b.id);
      if (b.po_id) await admin.from("purchase_orders").update({ supplier_invoice_amount: x.SubTotal, supplier_invoice_number: b.invoice_number || null, supplier_invoice_date: d0, status: "invoiced" }).eq("id", b.po_id);
      return json({ ok: true, xero_bill_id: x.InvoiceID, status: paid ? "PAID" : x.Status, paid, total: x.Total, warnings: warn });
    }

    if (action === "unpay_card_bill") {
      // 16 Dec 2026: card receipts already sent in as paid – take the app's payment off so it's Awaiting Payment, to be matched when reconciling
      const { data: b } = await admin.from("bills").select("*").eq("id", body.bill_id).maybeSingle();
      if (!b?.xero_bill_id) return json({ error: "Not in Xero." }, 400);
      if (b.paid_by !== "company_card") return json({ error: "Only for card receipts." }, 400);
      const xi = (await xero(`Invoices/${b.xero_bill_id}`))?.Invoices?.[0];
      if (!xi) return json({ error: "Couldn't find this bill in Xero." }, 400);
      if (xi.Status === "VOIDED" || xi.Status === "DELETED") return json({ error: "Voided / deleted in Xero." }, 400);
      for (const p of (xi.Payments || [])) {
        const pd = (await xero(`Payments/${p.PaymentID}`))?.Payments?.[0];
        if (pd?.IsReconciled) return json({ ok: true, skipped: "already reconciled", status: xi.Status });
      }
      let removed = 0;
      for (const p of (xi.Payments || [])) { await xero(`Payments/${p.PaymentID}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Status: "DELETED" }) }); removed++; }
      const lbl = cardLabel(b.paid_account_name);
      const ref0 = String(xi.Reference || "").replace(/^Paid by card[^·]*·\s*/, "");
      const ref = ("Paid by card – " + lbl + " · " + ref0).slice(0, 255);
      await xero("Invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{ InvoiceID: b.xero_bill_id, Reference: ref }] }) });
      try { await xero(`Invoices/${b.xero_bill_id}/History`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ HistoryRecords: [{ Details: `Paid by card (${lbl}). Payment taken off by the Aura app so it can be matched to the card line when reconciling.` }] }) }); } catch (_) {}
      await admin.from("bills").update({ xero_status: "AUTHORISED", updated_at: new Date().toISOString() }).eq("id", b.id);
      return json({ ok: true, removed, status: "AUTHORISED" });
    }

    if (action === "update_bill") {
      // 3 Dec 2026: change a bill / receipt that's already in Xero (job or hire, category, amounts, wording).
      // The app's own card payment is taken off, the bill updated, then the payment put back at the new total.
      const { data: b } = await admin.from("bills").select("*").eq("id", body.bill_id).maybeSingle();
      if (!b) return json({ error: "Bill not found." }, 404);
      if (!b.xero_bill_id) return json({ error: "This one isn't in Xero yet." }, 400);
      const { data: lines0 } = await admin.from("bill_lines").select("*,jobs(job_number),hires(hire_number),contracts(title)").eq("bill_id", b.id).order("sort");
      const lines = (lines0 || []).filter((l: any) => l.description && Number(l.unit_price) !== 0);
      if (!lines.length) return json({ error: "Add at least one line with an amount." }, 400);
      if (lines.some((l: any) => !l.category_id)) return json({ error: "Pick a category (what it is in the accounts) on every line." }, 400);
      const { data: cats } = await admin.from("finance_categories").select("id,account_code,tax_type,xero_tracking_option,kind");
      const cat: Record<string, any> = {}; (cats || []).forEach((c: any) => cat[c.id] = c);
      const { data: conn } = await admin.from("xero_connection").select("settings").eq("id", 1).maybeSingle();
      const s = conn?.settings || {};
      const cardAcc = b.paid_by === "company_card" ? (b.paid_account_id || s.card_account_id || null) : null;
      if (b.paid_by === "company_card" && !cardAcc) return json({ error: "Pick which card / bank account it was paid from." }, 400);
      // current state in Xero – payments first
      const cur = await xero(`Invoices/${b.xero_bill_id}`);
      const xi = cur?.Invoices?.[0];
      if (!xi) return json({ error: "Couldn't find this bill in Xero – it may have been deleted there." }, 400);
      if (xi.Status === "VOIDED" || xi.Status === "DELETED") return json({ error: "This bill has been voided / deleted in Xero." }, 400);
      const pays = (xi.Payments || []);
      if (pays.length && b.paid_by !== "company_card") return json({ error: "This bill has been paid in Xero. Remove the payment in Xero first, then save your changes again." }, 400);
      for (const p of pays) {
        const pd = await xero(`Payments/${p.PaymentID}`);
        if (pd?.Payments?.[0]?.IsReconciled) return json({ error: "The card payment for this one is already reconciled in Xero, so Xero won't let it change. In Xero, un-reconcile that line on the card account (Bank account → Account Transactions → the line → Options → Unreconcile), then save again." }, 400);
      }
      // who it's from (same rules as when it was sent)
      let contactId: string; let shop = "";
      if (b.paid_by === "staff" || b.paid_by === "director") {
        const nm = String(b.paid_by_name || "").trim(); if (!nm) return json({ error: "Say who paid for it." }, 400);
        const f = await xero(`Contacts?where=${encodeURIComponent(`Name=="${q(nm)}"`)}`);
        contactId = f?.Contacts?.[0]?.ContactID;
        if (!contactId) { const c = await xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [{ Name: nm }] }) }); contactId = c?.Contacts?.[0]?.ContactID; }
      } else {
        if (!b.supplier_id) return json({ error: "Pick the supplier first." }, 400);
        const { data: sup } = await admin.from("suppliers").select("kinds").eq("id", b.supplier_id).maybeSingle();
        if (b.paid_by === "company_card" && (b.kind === "receipt" || (sup?.kinds || []).includes("shop"))) {
          const accName = String(b.paid_account_name || "");
          const cardName = (s.card_contacts && cardAcc && s.card_contacts[cardAcc]) || (/capital|on tap|credit/i.test(accName) ? "Credit Card" : "Debit Card");
          const f = await xero(`Contacts?where=${encodeURIComponent(`Name.ToLower()=="${q(cardName.toLowerCase())}"`)}`);
          contactId = f?.Contacts?.[0]?.ContactID;
          if (!contactId) { const c = await xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [{ Name: cardName }] }) }); contactId = c?.Contacts?.[0]?.ContactID; }
          shop = String(b.supplier_name || "").trim();
        } else contactId = await ensureContact("suppliers", b.supplier_id);
      }
      if (!contactId) throw new Error("Couldn't find or create the contact in Xero.");
      const forWhat = (l: any) => l.jobs?.job_number ? "Job " + l.jobs.job_number : l.hires?.hire_number ? "Hire " + l.hires.hire_number : l.contracts?.title ? "Contract: " + l.contracts.title : "Overhead";
      const refs = [...new Set(lines.map(forWhat))];
      const tcName = s.tracking_category_name || "Resource";
      const items = lines.map((l: any) => {
        const c = cat[l.category_id] || {}, r = l.resource_id ? cat[l.resource_id] : null;
        return { Description: ((shop ? shop + " – " : "") + String(l.description) + " · " + forWhat(l)).slice(0, 4000), Quantity: Number(l.qty) || 1, UnitAmount: Number(l.unit_price), AccountCode: c.account_code || s.cost_account_code || "325", TaxType: l.tax_type || c.tax_type || s.purchase_tax_type || "INPUT2", Tracking: r?.xero_tracking_option ? [{ Name: tcName, Option: r.xero_tracking_option }] : [] };
      });
      const d0 = b.invoice_date || xi.DateString?.slice(0, 10) || new Date().toISOString().slice(0, 10);
      const due = b.due_date || (b.paid_by === "account" ? dueDate("30 days EOM", new Date(d0 + "T12:00:00Z")) : d0);
      // take the app's card payment off, update, put it back
      for (const p of pays) await xero(`Payments/${p.PaymentID}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Status: "DELETED" }) });
      const upd = await xero("Invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{
        InvoiceID: b.xero_bill_id, Type: "ACCPAY", Contact: { ContactID: contactId }, Date: d0, DueDate: due, InvoiceNumber: b.invoice_number || undefined,
        Reference: ((cardAcc ? "Paid by card – " + cardLabel(b.paid_account_name) + " · " : "") + (shop ? shop + " · " : "") + refs.join(" · ")).slice(0, 255), LineAmountTypes: b.amounts_inc_vat ? "Inclusive" : "Exclusive", Status: "AUTHORISED", LineItems: items }] }) });
      const x = upd?.Invoices?.[0];
      if (!x?.InvoiceID) throw new Error("Xero didn't return the updated bill.");
      const warn: string[] = [];
      const paid = false; // 16 Dec 2026: card receipts stay Awaiting Payment – matched when reconciling
      try { await xero(`Invoices/${x.InvoiceID}/History`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ HistoryRecords: [{ Details: ("Changed in the Aura app by " + user.full_name + ". For: " + refs.join(", ") + ".").slice(0, 2400) }] }) }); } catch (_) { warn.push("the note didn't save"); }
      await admin.from("bills").update({ xero_status: paid ? "PAID" : x.Status, net_total: x.SubTotal, vat_total: x.TotalTax, gross_total: x.Total, updated_at: new Date().toISOString() }).eq("id", b.id);
      return json({ ok: true, status: paid ? "PAID" : x.Status, paid, total: x.Total, warnings: warn });
    }

    if (action === "sync_adhoc_invoice") {
      const { data: si } = await admin.from("sales_invoices").select("id,xero_invoice_id").eq("id", body.sales_invoice_id).maybeSingle();
      if (!si?.xero_invoice_id) return json({ error: "Not in Xero yet." }, 400);
      const x = (await xero(`Invoices/${si.xero_invoice_id}`))?.Invoices?.[0];
      if (!x) throw new Error("Invoice not found in Xero.");
      const gone = x.Status === "VOIDED" || x.Status === "DELETED";
      await admin.from("sales_invoices").update(gone ? { xero_invoice_id: null, invoice_number: null, status: "draft", updated_at: new Date().toISOString() } : { invoice_number: x.InvoiceNumber || null, status: x.Status, net_total: x.SubTotal, updated_at: new Date().toISOString() }).eq("id", si.id);
      return json({ ok: true, status: x.Status, number: x.InvoiceNumber, removed: gone });
    }

    if (action === "invoice_for_email") {
      // approve the invoice (if still a draft), and hand back Xero's own PDF and "pay online" link so the app can email it as an attachment
      const r = await resolveInvoice(String(body.kind || "job"), String(body.id || ""));
      if (!r.xid) return json({ error: "This invoice isn't in Xero yet." }, 400);
      let x = (await xero(`Invoices/${r.xid}`))?.Invoices?.[0];
      if (!x) throw new Error("Invoice not found in Xero.");
      if (x.Status === "VOIDED" || x.Status === "DELETED") return json({ error: "This invoice has been voided or deleted in Xero." }, 400);
      if (body.approve !== false && (x.Status === "DRAFT" || x.Status === "SUBMITTED")) {
        const a = await xero(`Invoices/${r.xid}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{ InvoiceID: r.xid, Status: "AUTHORISED" }] }) });
        x = a?.Invoices?.[0] || x;
      }
      const c = await connection();
      const pr = await fetch(`https://api.xero.com/api.xro/2.0/Invoices/${r.xid}`, { headers: { Authorization: "Bearer " + c.access_token, "Xero-tenant-id": c.tenant_id, Accept: "application/pdf" } });
      if (!pr.ok) throw new Error("Xero didn't return the invoice PDF (" + pr.status + ").");
      const bytes = new Uint8Array(await pr.arrayBuffer());
      let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      let online: string | null = null;
      try { online = (await xero(`Invoices/${r.xid}/OnlineInvoice`))?.OnlineInvoices?.[0]?.OnlineInvoiceUrl || null; } catch (_) { online = null; }
      const { data: cu } = r.customerId ? await admin.from("customers").select("company_name,contact_name,invoice_email,accounts_email,email").eq("id", r.customerId).maybeSingle() : { data: null };
      const st = r.table === "job_finance" ? { xero_invoice_status: x.Status, invoice_number: x.InvoiceNumber || null, xero_invoice_total: x.Total, invoice_net_amount: x.SubTotal } : { status: x.Status, invoice_number: x.InvoiceNumber || null };
      await admin.from(r.table).update(st).eq(r.key, String(body.id));
      return json({ ok: true, number: x.InvoiceNumber, status: x.Status, total: x.Total, subtotal: x.SubTotal, due: (x.DueDateString || "").slice(0, 10) || null, reference: x.Reference || null, online_url: online, pdf_base64: btoa(bin), customer: cu || null });
    }

    if (action === "mark_invoice_sent") {
      // after the app has emailed it: tick "sent" in Xero and record when and to whom
      const r = await resolveInvoice(String(body.kind || "job"), String(body.id || ""));
      if (!r.xid) return json({ error: "This invoice isn't in Xero yet." }, 400);
      try { await xero(`Invoices/${r.xid}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{ InvoiceID: r.xid, SentToContact: true }] }) }); } catch (_) { /* recorded in the app either way */ }
      await admin.from(r.table).update({ [r.sentCols[0]]: new Date().toISOString(), [r.sentCols[1]]: String(body.to || "").slice(0, 500) }).eq(r.key, String(body.id));
      return json({ ok: true });
    }

    if (action === "send_invoice") {
      // Approve a draft invoice in Xero and have Xero email it to the customer (with its "view / pay online" link and any attached job card / WTN)
      const kind = String(body.kind || "job"), id = String(body.id || "");
      let xid: string | null = null, customerId: string | null = null, table = "", key = "", sentCols: [string, string] = ["sent_at", "sent_to"];
      if (kind === "job") {
        const { data: f } = await admin.from("job_finance").select("xero_invoice_id").eq("job_id", id).maybeSingle();
        const { data: j } = await admin.from("jobs").select("customer_id").eq("id", id).maybeSingle();
        xid = f?.xero_invoice_id || null; customerId = j?.customer_id || null; table = "job_finance"; key = "job_id"; sentCols = ["invoice_sent_at", "invoice_sent_to"];
      } else if (kind === "part") {
        const { data: p } = await admin.from("job_invoices").select("xero_invoice_id,job_id").eq("id", id).maybeSingle();
        const { data: j } = p ? await admin.from("jobs").select("customer_id").eq("id", p.job_id).maybeSingle() : { data: null };
        xid = p?.xero_invoice_id || null; customerId = j?.customer_id || null; table = "job_invoices"; key = "id";
      } else if (kind === "hire") {
        const { data: hi } = await admin.from("hire_invoices").select("xero_invoice_id,hire_id").eq("id", id).maybeSingle();
        const { data: h } = hi ? await admin.from("hires").select("customer_id").eq("id", hi.hire_id).maybeSingle() : { data: null };
        xid = hi?.xero_invoice_id || null; customerId = h?.customer_id || null; table = "hire_invoices"; key = "id";
      } else if (kind === "sale") {
        const { data: si } = await admin.from("sales_invoices").select("xero_invoice_id,customer_id").eq("id", id).maybeSingle();
        xid = si?.xero_invoice_id || null; customerId = si?.customer_id || null; table = "sales_invoices"; key = "id";
      } else if (kind === "contract") {
        const r0 = await resolveInvoice("contract", id); xid = r0.xid; customerId = r0.customerId; table = r0.table; key = r0.key;
      } else return json({ error: "Unknown invoice type." }, 400);
      if (!xid) return json({ error: "This invoice isn't in Xero yet." }, 400);
      const { data: cu } = customerId ? await admin.from("customers").select("company_name,invoice_email,accounts_email,email").eq("id", customerId).maybeSingle() : { data: null };
      const to = String(body.email || cu?.invoice_email || cu?.accounts_email || cu?.email || "").trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ error: "There's no invoice email for this customer – add one on the customer (Invoice email) first." }, 400);
      let x = (await xero(`Invoices/${xid}`))?.Invoices?.[0];
      if (!x) throw new Error("Invoice not found in Xero.");
      if (x.Status === "VOIDED" || x.Status === "DELETED") return json({ error: "This invoice has been voided or deleted in Xero." }, 400);
      // Xero emails the invoice contact – make sure it has the right address
      const cid = x.Contact?.ContactID;
      let orig: any[] = [];
      if (cid) {
        const c = (await xero(`Contacts/${cid}`))?.Contacts?.[0];
        if (c && String(c.EmailAddress || "").toLowerCase() !== to.toLowerCase() && !body.dry_run) await xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [{ ContactID: cid, EmailAddress: to }] }) });
        orig = c?.ContactPersons || [];
      }
      // copies (CC): Xero emails the contact's main address plus any contact people marked "include in emails" –
      // so the CC people are added for this one email and the contact's people are put back afterwards
      const okE = (e: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
      const cc = [...new Set((Array.isArray(body.cc) ? body.cc : String(body.cc || "").split(/[,;]+/)).map((e: any) => String(e).trim().toLowerCase()).filter((e: string) => okE(e) && e !== to.toLowerCase()))] as string[];
      const keep = (orig || []).map((p: any) => ({ FirstName: p.FirstName || undefined, LastName: p.LastName || undefined, EmailAddress: p.EmailAddress || undefined, IncludeInEmails: !!p.IncludeInEmails }));
      const extra = cc.filter((e) => !keep.some((p: any) => String(p.EmailAddress || "").toLowerCase() === e));
      if (cc.length && !cid) return json({ error: "Couldn't find the Xero contact to add the copies to." }, 400);
      if (keep.length + extra.length > 5) return json({ error: `Xero allows 5 people on a contact – this one already has ${keep.length}, so only ${Math.max(0, 5 - keep.length)} more can be copied in.` }, 400);
      const ccPersons = [...keep.map((p: any) => cc.includes(String(p.EmailAddress || "").toLowerCase()) ? { ...p, IncludeInEmails: true } : p), ...extra.map((e) => ({ FirstName: e.split("@")[0].slice(0, 255), EmailAddress: e, IncludeInEmails: true }))];
      const setPersons = (list: any[]) => xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [{ ContactID: cid, ContactPersons: list }] }) });
      if (body.dry_run) {
        // check the copy-in and put-back on the contact without sending anything
        let during: any = null, after: any = null;
        if (cc.length) { await setPersons(ccPersons); during = (await xero(`Contacts/${cid}`))?.Contacts?.[0]?.ContactPersons || []; await setPersons(keep); after = (await xero(`Contacts/${cid}`))?.Contacts?.[0]?.ContactPersons || []; }
        return json({ ok: true, dry_run: true, to, cc, before: orig, during, after });
      }
      if (x.Status === "DRAFT" || x.Status === "SUBMITTED") {
        const r = await xero(`Invoices/${xid}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Invoices: [{ InvoiceID: xid, Status: "AUTHORISED" }] }) });
        x = r?.Invoices?.[0] || x;
      }
      if (cc.length) await setPersons(ccPersons);
      try { await xero(`Invoices/${xid}/Email`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); }
      finally { if (cc.length) { try { await setPersons(keep); } catch (_) { /* put back failed – reported below */ } } }
      const now = new Date().toISOString();
      const sentTo = [to, ...cc].join(", ");
      const upd: any = { [sentCols[0]]: now, [sentCols[1]]: sentTo };
      if (table === "job_finance") Object.assign(upd, { xero_invoice_status: x.Status, invoice_number: x.InvoiceNumber || null, xero_invoice_total: x.Total, invoice_net_amount: x.SubTotal, xero_synced_at: now });
      else Object.assign(upd, { status: x.Status, invoice_number: x.InvoiceNumber || null });
      await admin.from(table).update(upd).eq(key, id);
      return json({ ok: true, sent_to: sentTo, status: x.Status, number: x.InvoiceNumber, total: x.Total, subtotal: x.SubTotal });
    }

    if (action === "list_sales_invoices") {
      // Sales invoices (not voided/deleted) from a date, with their lines, for turning into jobs in the app
      const since = /^\d{4}-\d{2}-\d{2}$/.test(String(body.since || "")) ? String(body.since) : "2024-01-01";
      const [y, m, d] = since.split("-").map(Number);
      const where = `Type=="ACCREC" AND Date>=DateTime(${y},${m},${d})`;
      const out: any[] = [];
      for (let page = 1; page <= 30; page++) {
        const r = await xero(`Invoices?page=${page}&order=Date%20DESC&Statuses=DRAFT,SUBMITTED,AUTHORISED,PAID&where=${encodeURIComponent(where)}`);
        const list = r?.Invoices || [];
        for (const x of list) out.push({
          id: x.InvoiceID, number: x.InvoiceNumber || null, status: x.Status, reference: x.Reference || null,
          date: (x.DateString || "").slice(0, 10) || null, due: (x.DueDateString || "").slice(0, 10) || null,
          paid_on: x.FullyPaidOnDate ? new Date(Number(String(x.FullyPaidOnDate).replace(/[^0-9-]/g, "").slice(0, 13))).toISOString().slice(0, 10) : null,
          contact_id: x.Contact?.ContactID || null, contact_name: x.Contact?.Name || null,
          subtotal: x.SubTotal, total: x.Total, amount_due: x.AmountDue, amount_paid: x.AmountPaid,
          lines: (x.LineItems || []).map((l: any) => ({ description: l.Description || "", qty: l.Quantity, unit_price: l.UnitAmount, amount: l.LineAmount, account: l.AccountCode || null })),
        });
        if (list.length < 100) break;
      }
      return json({ ok: true, invoices: out });
    }

    if (["list_suppliers", "import_suppliers", "list_customers", "import_customers"].includes(action)) {
      // Bring Xero contacts into the app, matching ones already here so nothing is duplicated
      const cust = action.endsWith("customers"), table = cust ? "customers" : "suppliers", nameCol = cust ? "company_name" : "name";
      const where = cust ? (body.all ? "IsSupplier==false OR IsCustomer==true" : "IsCustomer==true") : (body.all ? "IsCustomer==false OR IsSupplier==true" : "IsSupplier==true");
      const contacts: any[] = [];
      for (let page = 1; page <= 20; page++) {
        const r = await xero(`Contacts?page=${page}&pageSize=200&includeArchived=false&where=${encodeURIComponent(where)}`);
        const list = r?.Contacts || [];
        contacts.push(...list);
        if (list.length < 200) break;
      }
      const cols = cust ? "id,company_name,xero_contact_id,email,phone,contact_name,address,postcode,vat_number,payment_terms,accounts_email" : "id,name,xero_contact_id,email,phone,contact_name,address,postcode,account_ref";
      const { data: mine } = await admin.from(table).select(cols);
      const byXero: Record<string, any> = {}, byName: Record<string, any> = {};
      (mine || []).forEach((m: any) => { if (m.xero_contact_id) byXero[m.xero_contact_id] = m; const k = normName(m[nameCol]); byName[k] = byName[k] || m; });
      const mapped = contacts.filter((c: any) => c.ContactStatus !== "ARCHIVED" && c.Name).map((c: any) => {
        const ph = (c.Phones || []).find((p: any) => p.PhoneType === "DEFAULT" && p.PhoneNumber) || (c.Phones || []).find((p: any) => p.PhoneNumber);
        const ad = (c.Addresses || []).find((a: any) => a.AddressType === "POBOX" && (a.AddressLine1 || a.PostalCode)) || (c.Addresses || []).find((a: any) => a.AddressLine1 || a.PostalCode);
        const common = {
          email: c.EmailAddress || null,
          contact_name: [c.FirstName, c.LastName].filter(Boolean).join(" ") || null,
          phone: ph ? [ph.PhoneAreaCode, ph.PhoneNumber].filter(Boolean).join(" ") : null,
          address: ad ? joinAddress(ad) || null : null,
          postcode: ad?.PostalCode || null, xero_contact_id: c.ContactID,
        };
        const row: any = cust ? { company_name: c.Name, ...common, vat_number: c.TaxNumber || null, payment_terms: termsFromXero(c.PaymentTerms?.Sales) } : { name: c.Name, ...common, account_ref: c.AccountNumber || null };
        const match = byXero[c.ContactID] || byName[normName(c.Name)] || null;
        return { row, match_id: match?.id || null, match_name: match?.[nameCol] || null, status: byXero[c.ContactID] ? "linked" : match ? "same_name" : "new", is_supplier: cust ? !!c.IsCustomer : !!c.IsSupplier };
      }).sort((a: any, b: any) => String(a.row[nameCol]).localeCompare(String(b.row[nameCol])));
      if (action.startsWith("list_")) return json({ ok: true, suppliers: mapped, contacts: mapped });
      const want = new Set((body.ids || []).map(String));
      let added = 0, linked = 0;
      for (const m of mapped) {
        if (!want.has(m.row.xero_contact_id)) continue;
        if (m.match_id) {
          // link to the record already in the app and only fill in details it is missing
          const cur = (mine || []).find((x: any) => x.id === m.match_id) || {};
          const patch: any = { xero_contact_id: m.row.xero_contact_id };
          for (const k of Object.keys(m.row)) if (k !== nameCol && k !== "xero_contact_id" && !cur[k] && m.row[k]) patch[k] = m.row[k];
          await admin.from(table).update(patch).eq("id", m.match_id); linked++;
        } else {
          const ins = await admin.from(table).insert({ ...m.row, active: true, ...(cust ? { account_opened_at: new Date().toISOString() } : {}) });
          if (ins.error) throw new Error(ins.error.message); added++;
        }
      }
      return json({ ok: true, added, linked });
    }

    if (action === "push_contact") {
      // A customer or supplier added or edited in the app is created or updated in Xero
      const table = body.table === "customers" ? "customers" : "suppliers";
      const { data: c } = await admin.from(table).select("*").eq("id", body.id).maybeSingle();
      if (!c) return json({ error: "Contact not found." }, 404);
      const name = String(c.company_name || c.name || "").trim();
      if (!name) return json({ error: "The contact has no name." }, 400);
      let cid = c.xero_contact_id as string | null, existing: any = null;
      if (cid) { try { existing = (await xero(`Contacts/${cid}`))?.Contacts?.[0] || null; } catch (_) { existing = null; } if (!existing || existing.ContactStatus === "ARCHIVED") cid = null; }
      if (!cid) { const f = await xero(`Contacts?where=${encodeURIComponent(`Name=="${q(name)}"`)}`); existing = f?.Contacts?.[0] || null; cid = existing?.ContactID || null; }
      const [first, ...rest] = String(c.contact_name || "").trim().split(/\s+/);
      const out: any = { Name: name };
      if (cid) out.ContactID = cid;
      const email = table === "customers" ? (c.invoice_email || c.accounts_email || c.email) : c.email;
      if (email) out.EmailAddress = email;
      if (first) { out.FirstName = first; out.LastName = rest.join(" ") || undefined; }
      if (c.phone) out.Phones = [{ PhoneType: "DEFAULT", PhoneNumber: c.phone }];
      const ad = xeroAddress(c);
      if (ad) out.Addresses = [ad];
      if (table === "customers") {
        if (c.vat_number) out.TaxNumber = String(c.vat_number).slice(0, 50);
        const pt = termsToXero(c.payment_terms);
        if (pt) out.PaymentTerms = { Sales: pt };
      } else {
        if (c.account_ref) out.AccountNumber = String(c.account_ref).slice(0, 50);
        if (c.vat_number) out.TaxNumber = String(c.vat_number).slice(0, 50);
        const pt = termsToXero(c.payment_terms);
        if (pt) out.PaymentTerms = { Bills: pt };
      }
      const r = await xero("Contacts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Contacts: [out] }) });
      const x = r?.Contacts?.[0];
      if (!x?.ContactID) throw new Error("Xero didn't return the contact.");
      if (x.ContactID !== c.xero_contact_id) await admin.from(table).update({ xero_contact_id: x.ContactID }).eq("id", c.id);
      return json({ ok: true, created: !cid, xero_contact_id: x.ContactID });
    }

    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});
