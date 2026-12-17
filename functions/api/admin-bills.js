import { guardAdmin } from "./_admin.js";
// Cash bills (บิลเงินสด) for shops and bars that order wholesale.
//
//   GET  /api/admin-bills                          -> { bills, settings }
//   POST /api/admin-bills { action: "save", bill, isNew }
//   POST /api/admin-bills { action: "delete", no }
//   POST /api/admin-bills { action: "settings", settings }
//
// Every call needs the admin password in x-admin-password.
//
// The shop's bank account lives in KV (settings:bill), never in admin.html:
// that page is a public static file, and a bank account number sitting in
// public HTML next to beer is exactly what alcohol-control officers look for.
//
// KV keys: bill:000003 (zero-padded so list() returns them in order) and
// settings:bill. KV list() is eventually consistent, so the admin page keeps
// its own copy after a save instead of re-listing straight away.

const MAX_ITEMS = 15;

const SETTINGS_FIELDS = {
  shopName: 80, address: 200, phone: 40, taxId: 30,
  bankName: 60, accountNo: 40, accountName: 100,
  titleTh: 40, titleEn: 40
};

const DEFAULT_SETTINGS = {
  shopName: "SRINUAN BREWING", address: "", phone: "", taxId: "",
  bankName: "", accountNo: "", accountName: "",
  titleTh: "บิลเงินสด", titleEn: "CASH BILL"
};

function str(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
}

function num(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Math.round(n * 100) / 100;
}

function billKey(no) {
  return "bill:" + String(no).padStart(6, "0");
}

function cleanBill(raw) {
  if (!raw || typeof raw !== "object") return { error: "invalid_body" };
  const no = parseInt(raw.no, 10);
  if (!Number.isInteger(no) || no < 1 || no > 999999) return { error: "invalid_no" };
  const date = str(raw.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "invalid_date" };

  const c = raw.customer && typeof raw.customer === "object" ? raw.customer : {};
  const customer = { name: str(c.name, 120), phone: str(c.phone, 40), address: str(c.address, 400) };
  if (!customer.name) return { error: "missing_customer" };

  const items = [];
  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    const name = str(it && it.name, 120);
    if (!name) continue;
    const qty = num(it.qty, 0.01, 100000);
    const price = num(it.price, 0, 10000000);
    if (qty == null || price == null) return { error: "invalid_item" };
    items.push({ name, qty, price });
  }
  if (!items.length) return { error: "no_items" };
  if (items.length > MAX_ITEMS) return { error: "too_many_items" };

  const shipping = num(raw.shipping || 0, 0, 10000000);
  const discount = num(raw.discount || 0, 0, 10000000);
  if (shipping == null || discount == null) return { error: "invalid_amount" };

  const subtotal = items.reduce((s, it) => s + Math.round(it.qty * it.price * 100), 0) / 100;
  const total = Math.round((subtotal + shipping - discount) * 100) / 100;
  if (total < 0) return { error: "negative_total" };

  return {
    bill: {
      no, date, customer, items, shipping, discount,
      note: str(raw.note, 300),
      paid: raw.paid === true,
      subtotal, total
    }
  };
}

async function listBills(kv) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: "bill:", cursor });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  const bills = await Promise.all(keys.map((k) => kv.get(k, "json")));
  return bills.filter(Boolean).sort((a, b) => b.no - a.no);
}

async function readSettings(kv) {
  const saved = (await kv.get("settings:bill", "json")) || {};
  return Object.assign({}, DEFAULT_SETTINGS, saved);
}

function authHeader(request) {
  return request.headers.get("x-admin-password") || "";
}

const noStore = { headers: { "Cache-Control": "no-store" } };

export async function onRequestGet({ request, env }) {
  const blocked = await guardAdmin(request, env, authHeader(request));
  if (blocked) return blocked;
  const [bills, settings] = await Promise.all([listBills(env.STOCK_KV), readSettings(env.STOCK_KV)]);
  return Response.json({ bills, settings }, noStore);
}

export async function onRequestPost({ request, env }) {
  const blocked = await guardAdmin(request, env, authHeader(request));
  if (blocked) return blocked;

  const body = await request.json().catch(() => null);
  const action = body && body.action;
  const kv = env.STOCK_KV;

  if (action === "save") {
    const { bill, error } = cleanBill(body.bill);
    if (error) return Response.json({ error }, { status: 400 });
    const key = billKey(bill.no);
    const existing = await kv.get(key, "json");
    if (body.isNew && existing) {
      return Response.json({ error: "number_taken" }, { status: 409 });
    }
    const now = new Date().toISOString();
    bill.createdAt = existing && existing.createdAt ? existing.createdAt : now;
    bill.updatedAt = now;
    await kv.put(key, JSON.stringify(bill));
    return Response.json({ ok: true, bill }, noStore);
  }

  if (action === "delete") {
    const no = parseInt(body.no, 10);
    if (!Number.isInteger(no) || no < 1) return Response.json({ error: "invalid_no" }, { status: 400 });
    await kv.delete(billKey(no));
    return Response.json({ ok: true, no }, noStore);
  }

  if (action === "settings") {
    const raw = body.settings && typeof body.settings === "object" ? body.settings : {};
    const settings = {};
    for (const [field, max] of Object.entries(SETTINGS_FIELDS)) settings[field] = str(raw[field], max);
    if (!settings.shopName) settings.shopName = DEFAULT_SETTINGS.shopName;
    if (!settings.titleTh) settings.titleTh = DEFAULT_SETTINGS.titleTh;
    if (!settings.titleEn) settings.titleEn = DEFAULT_SETTINGS.titleEn;
    await kv.put("settings:bill", JSON.stringify(settings));
    return Response.json({ ok: true, settings }, noStore);
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}
