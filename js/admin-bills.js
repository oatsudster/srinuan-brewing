// Bills tab for admin.html: make, keep and reprint cash bills (บิลเงินสด) for
// shops that order wholesale. Replaces the old Canva template: fill a short
// form, the A4 bill updates live beside it, then print/PDF or save a PNG to
// send in LINE.
//
// Data lives behind /api/admin-bills (KV). Bank details come from there too,
// never from this file, because this file is public.
(function () {
  "use strict";

  var PW_KEY = "srinuan_admin_pw";
  var MAX_ITEMS = 15;
  var SHEET_W = 794, SHEET_H = 1123;

  var state = {
    loaded: false,
    bills: [],
    settings: null,
    isNew: true,
    current: null,
    dirty: false
  };
  var el = {};

  // ---------- small helpers ----------
  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function pad3(n) { return String(n).padStart(3, "0"); }
  function r2(n) { return Math.round(n * 100) / 100; }
  function numVal(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function todayIso() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function isoToDate(iso) {
    var p = String(iso || "").split("-");
    return p.length === 3 ? new Date(+p[0], +p[1] - 1, +p[2]) : new Date();
  }
  // th-TH uses the Buddhist calendar by default: "20 เมษายน 2569"
  function thaiDate(iso) {
    return isoToDate(iso).toLocaleDateString("th-TH", { day: "numeric", month: "long", year: "numeric" });
  }
  function thaiDateShort(iso) {
    return isoToDate(iso).toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "2-digit" });
  }
  // Matches the Canva bills: whole amounts as "4,300.-", otherwise two decimals.
  function money(n) {
    n = r2(n);
    if (Number.isInteger(n)) return n.toLocaleString("en-US") + ".-";
    return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function qtyText(n) {
    n = r2(n);
    return Number.isInteger(n) ? String(n) : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  function keyOf(name) { return String(name || "").trim().toLowerCase(); }

  // Thai amount in words, e.g. 4300 -> "สี่พันสามร้อยบาทถ้วน"
  var DIGIT = ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];
  var PLACE = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];
  function readGroup(s, afterMillion) {
    var out = "", len = s.length;
    for (var i = 0; i < len; i++) {
      var d = +s[i], pos = len - 1 - i;
      if (!d) continue;
      if (pos === 1 && d === 1) out += "สิบ";
      else if (pos === 1 && d === 2) out += "ยี่สิบ";
      else if (pos === 0 && d === 1 && (len > 1 || afterMillion)) out += "เอ็ด";
      else out += DIGIT[d] + PLACE[pos];
    }
    return out;
  }
  function readNumber(s, afterMillion) {
    s = s.replace(/^0+/, "");
    if (!s) return "";
    if (s.length > 6) {
      var lo = s.slice(-6).replace(/^0+/, "");
      return readNumber(s.slice(0, -6), afterMillion) + "ล้าน" + (lo ? readGroup(lo, true) : "");
    }
    return readGroup(s, afterMillion);
  }
  function bahtText(amount) {
    var satangTotal = Math.round(Math.abs(amount) * 100);
    var baht = Math.floor(satangTotal / 100), satang = satangTotal % 100;
    if (!baht && !satang) return "ศูนย์บาทถ้วน";
    var out = baht ? readNumber(String(baht)) + "บาท" : "";
    return out + (satang ? readNumber(String(satang)) + "สตางค์" : "ถ้วน");
  }

  function totals(b) {
    var subtotal = r2(b.items.reduce(function (s, it) { return s + Math.round(it.qty * it.price * 100); }, 0) / 100);
    return { subtotal: subtotal, total: r2(subtotal + (b.shipping || 0) - (b.discount || 0)) };
  }

  function nextNo() {
    var max = state.bills.reduce(function (m, b) { return Math.max(m, b.no || 0); }, 0);
    return max + 1;
  }

  // Most recent price/customer details win (bills are kept newest first).
  function priceMemory() {
    var map = {};
    state.bills.forEach(function (b) {
      (b.items || []).forEach(function (it) { var k = keyOf(it.name); if (!(k in map)) map[k] = it.price; });
    });
    return map;
  }
  function customerMemory() {
    var map = {};
    state.bills.forEach(function (b) {
      var k = keyOf(b.customer && b.customer.name);
      if (k && !(k in map)) map[k] = b.customer;
    });
    return map;
  }
  function productLabels() {
    return (typeof PRODUCTS !== "undefined" ? PRODUCTS : []).map(function (p) {
      return p.name.en + (p.abv != null ? " " + p.abv + "%" : "");
    });
  }
  function historyItemNames() {
    var seen = {}, out = [];
    var prod = {};
    productLabels().forEach(function (l) { prod[keyOf(l)] = 1; });
    state.bills.forEach(function (b) {
      (b.items || []).forEach(function (it) {
        var k = keyOf(it.name);
        if (k && !seen[k] && !prod[k]) { seen[k] = 1; out.push(it.name); }
      });
    });
    return out;
  }

  // ---------- API ----------
  async function api(method, body) {
    var headers = { "x-admin-password": sessionStorage.getItem(PW_KEY) || "" };
    if (body) headers["content-type"] = "application/json";
    var res = await fetch("/api/admin-bills" + (method === "GET" ? "?t=" + Date.now() : ""), {
      method: method, headers: headers, cache: "no-store",
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status === 401) {
      alert("Session expired, please log in again.");
      location.reload();
      throw new Error("unauthorized");
    }
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var err = new Error(data.error || "http_" + res.status);
      err.code = data.error || "";
      throw err;
    }
    return data;
  }

  var ERRORS = {
    missing_customer: "กรุณาใส่ชื่อร้าน / ชื่อลูกค้า",
    no_items: "กรุณาใส่อย่างน้อย 1 รายการ",
    too_many_items: "ใส่ได้สูงสุด " + MAX_ITEMS + " รายการต่อบิล",
    invalid_item: "จำนวนหรือราคาในรายการไม่ถูกต้อง",
    invalid_amount: "ค่าขนส่งหรือส่วนลดไม่ถูกต้อง",
    negative_total: "ส่วนลดมากกว่ายอดรวม",
    invalid_no: "เลขที่บิลไม่ถูกต้อง",
    invalid_date: "วันที่ไม่ถูกต้อง"
  };

  // ---------- markup ----------
  function buildShell(root) {
    root.innerHTML =
      '<div id="bl-pane">' +
        '<div class="bill-toolbar">' +
          '<button type="button" class="bill-btn bill-btn--primary" id="bl-new">＋ สร้างบิลใหม่</button>' +
          '<input type="search" class="bill-input bill-search" id="bl-search" placeholder="ค้นหาชื่อร้าน / เลขที่บิล">' +
          '<button type="button" class="bill-btn" id="bl-settings">⚙ ข้อมูลร้าน / บัญชี</button>' +
        "</div>" +
        '<div id="bl-notice"></div>' +
        '<p class="bill-month" id="bl-month"></p>' +
        '<div id="bl-list">Loading...</div>' +
      "</div>" +

      '<div id="bf-pane" class="hidden">' +
        '<button type="button" class="bill-back" id="bf-back">← กลับไปรายการบิล</button>' +
        '<div class="bill-editor">' +
          '<div class="bill-form" id="bf-form">' +
            '<div class="bill-sec"><div class="bill-sec__title">1 · ข้อมูลบิล</div>' +
              '<div class="bill-grid2">' +
                '<label>เลขที่บิล<input id="bf-no" type="number" min="1" inputmode="numeric"></label>' +
                '<label>วันที่<input id="bf-date" type="date"></label>' +
              "</div>" +
            "</div>" +
            '<div class="bill-sec"><div class="bill-sec__title">2 · ลูกค้า / ร้านที่สั่ง</div>' +
              '<label>ชื่อร้าน / ชื่อลูกค้า<input id="bf-cname" list="bf-dl-cust" autocomplete="off" maxlength="120" placeholder="พิมพ์ชื่อ หรือเลือกร้านที่เคยสั่ง"></label>' +
              '<div class="bill-hint" id="bf-cust-hint"></div>' +
              '<label>เบอร์โทร (ไม่ใส่ก็ได้)<input id="bf-cphone" type="tel" maxlength="40" autocomplete="off"></label>' +
              '<label>ที่อยู่ (ไม่ใส่ก็ได้)<textarea id="bf-caddr" rows="2" maxlength="400"></textarea></label>' +
              '<datalist id="bf-dl-cust"></datalist>' +
            "</div>" +
            '<div class="bill-sec"><div class="bill-sec__title">3 · รายการสินค้า</div>' +
              '<div class="bill-items-head"><span>รายการ</span><span>จำนวน</span><span>ราคา/หน่วย</span><span>รวม</span><span></span></div>' +
              '<div id="bf-items"></div>' +
              '<div class="bill-add">' +
                '<select id="bf-add-product"></select>' +
                '<button type="button" class="bill-btn" id="bf-add-blank">＋ พิมพ์รายการเอง</button>' +
              "</div>" +
              '<datalist id="bf-dl-items"></datalist>' +
            "</div>" +
            '<div class="bill-sec"><div class="bill-sec__title">4 · ยอดเงิน</div>' +
              '<div class="bill-grid2">' +
                '<label>ค่าขนส่ง (บาท)<input id="bf-ship" type="number" min="0" step="any" inputmode="decimal" placeholder="0"></label>' +
                '<label>ส่วนลด (บาท)<input id="bf-disc" type="number" min="0" step="any" inputmode="decimal" placeholder="0"></label>' +
              "</div>" +
              '<label>หมายเหตุ (ไม่ใส่ก็ได้)<input id="bf-note" maxlength="300"></label>' +
              '<label class="bill-check"><input type="checkbox" id="bf-paid"> ได้รับเงินแล้ว (ประทับตรา “ชำระแล้ว” บนบิล)</label>' +
              '<div class="bill-total"><span>ราคารวมสุทธิ</span><b id="bf-total">0.-</b></div>' +
            "</div>" +
          "</div>" +
          '<div class="bill-preview-col">' +
            '<div class="bill-actions">' +
              '<button type="button" class="bill-btn bill-btn--primary" id="bf-save">บันทึก</button>' +
              '<button type="button" class="bill-btn" id="bf-print">พิมพ์ / PDF</button>' +
              '<button type="button" class="bill-btn" id="bf-image">บันทึกเป็นรูป</button>' +
            "</div>" +
            '<div class="bill-status" id="bf-status"></div>' +
            '<div class="bill-preview" id="bf-preview"><div class="bs" id="bill-sheet"></div></div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div id="bs-pane" class="hidden bill-settings">' +
        '<button type="button" class="bill-back" id="bs-back">← กลับไปรายการบิล</button>' +
        '<p class="bill-month">ข้อมูลนี้แสดงบนหัวบิลและท้ายบิล เก็บไว้ในระบบหลังรหัสผ่าน ไม่อยู่ในหน้าเว็บสาธารณะ</p>' +
        '<div class="bill-sec"><div class="bill-sec__title">หัวบิล</div>' +
          '<label>ชื่อร้าน<input id="st-shopName" maxlength="80"></label>' +
          '<label>ที่อยู่ร้าน<input id="st-address" maxlength="200"></label>' +
          '<label>เบอร์โทรร้าน (ไม่ใส่ก็ได้)<input id="st-phone" maxlength="40"></label>' +
          '<div class="bill-grid2">' +
            '<label>ชื่อบิล (ไทย)<input id="st-titleTh" maxlength="40"></label>' +
            '<label>ชื่อบิล (อังกฤษ)<input id="st-titleEn" maxlength="40"></label>' +
          "</div>" +
        "</div>" +
        '<div class="bill-sec"><div class="bill-sec__title">ช่องทางการชำระเงิน (ท้ายบิล)</div>' +
          '<label>ธนาคาร<input id="st-bankName" maxlength="60"></label>' +
          '<label>เลขที่บัญชี<input id="st-accountNo" maxlength="40"></label>' +
          '<label>ชื่อบัญชี<input id="st-accountName" maxlength="100"></label>' +
          '<label>เลขประจำตัวผู้เสียภาษี (ไม่ใส่ก็ได้)<input id="st-taxId" maxlength="30"></label>' +
        "</div>" +
        '<div class="bill-actions" style="position:static;background:none;border:0;padding:0">' +
          '<button type="button" class="bill-btn bill-btn--primary" id="st-save">บันทึกข้อมูลร้าน</button>' +
        "</div>" +
      "</div>";

    ["bl-pane", "bl-new", "bl-search", "bl-settings", "bl-notice", "bl-month", "bl-list",
     "bf-pane", "bf-back", "bf-form", "bf-no", "bf-date", "bf-cname", "bf-cust-hint", "bf-cphone", "bf-caddr",
     "bf-dl-cust", "bf-items", "bf-add-product", "bf-add-blank", "bf-dl-items", "bf-ship", "bf-disc",
     "bf-note", "bf-paid", "bf-total", "bf-save", "bf-print", "bf-image", "bf-status", "bf-preview",
     "bs-pane", "bs-back", "st-save"].forEach(function (id) {
      el[id.replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); })] = document.getElementById(id);
    });
    el.sheet = document.getElementById("bill-sheet");

    var printRoot = document.createElement("div");
    printRoot.id = "bill-print-root";
    document.body.appendChild(printRoot);
    el.printRoot = printRoot;

    wire();
  }

  var SETTING_FIELDS = ["shopName", "address", "phone", "titleTh", "titleEn", "bankName", "accountNo", "accountName", "taxId"];

  // ---------- panes ----------
  function showPane(name) {
    el.blPane.classList.toggle("hidden", name !== "list");
    el.bfPane.classList.toggle("hidden", name !== "form");
    el.bsPane.classList.toggle("hidden", name !== "settings");
    var main = document.getElementById("main-view");
    if (main) main.classList.toggle("admin-wrap--wide", name === "form");
    if (name === "form") fitPreview();
    window.scrollTo(0, 0);
  }

  function leaveForm() {
    if (state.dirty && !confirm("บิลนี้ยังไม่ได้บันทึก ออกโดยไม่บันทึกใช่ไหม?")) return false;
    state.dirty = false;
    renderList();
    showPane("list");
    return true;
  }

  // ---------- list ----------
  function renderNotice() {
    var s = state.settings || {};
    el.blNotice.innerHTML = s.accountNo ? "" :
      '<div class="bill-notice">ยังไม่ได้ใส่บัญชีธนาคารสำหรับท้ายบิล · <a id="bl-notice-go">ใส่ข้อมูลร้าน / บัญชี</a></div>';
    var go = document.getElementById("bl-notice-go");
    if (go) go.addEventListener("click", openSettings);
  }

  function renderList() {
    renderNotice();
    var q = keyOf(el.blSearch.value);
    var list = state.bills.filter(function (b) {
      if (!q) return true;
      return keyOf(b.customer && b.customer.name).indexOf(q) !== -1 || pad3(b.no).indexOf(q) !== -1 || String(b.no) === q;
    });

    var ym = todayIso().slice(0, 7);
    var month = state.bills.filter(function (b) { return String(b.date).slice(0, 7) === ym; });
    var monthSum = month.reduce(function (s, b) { return s + (b.total || 0); }, 0);
    el.blMonth.textContent = state.bills.length
      ? "เดือนนี้ " + month.length + " บิล · รวม " + money(monthSum) + " บาท   ·   ทั้งหมด " + state.bills.length + " บิล"
      : "";

    if (!list.length) {
      el.blList.innerHTML = '<p class="admin-empty">' + (state.bills.length ? "ไม่พบบิลที่ค้นหา" : "ยังไม่มีบิล กด “สร้างบิลใหม่” เพื่อเริ่ม") + "</p>";
      return;
    }
    el.blList.innerHTML = "";
    list.forEach(function (b) {
      var card = document.createElement("div");
      card.className = "bill-card";
      var items = (b.items || []).map(function (it) { return esc(it.name) + " ×" + esc(qtyText(it.qty)); }).join(", ");
      card.innerHTML =
        '<div class="bill-card__top"><span class="bill-card__no">#' + pad3(b.no) + "</span>" +
          '<span class="bill-card__date">' + esc(thaiDateShort(b.date)) + "</span>" +
          (b.paid ? '<span class="bill-card__paid">ชำระแล้ว</span>' : "") + "</div>" +
        '<div class="bill-card__cust">' + esc(b.customer && b.customer.name) + "</div>" +
        '<div class="bill-card__items">' + items + "</div>" +
        '<div class="bill-card__total">' + money(b.total || 0) + "</div>" +
        '<div class="bill-card__actions">' +
          '<button type="button" class="bill-btn" data-act="open">เปิด / แก้ไข</button>' +
          '<button type="button" class="bill-btn" data-act="copy">ทำซ้ำเป็นบิลใหม่</button>' +
          '<button type="button" class="bill-btn bill-btn--danger" data-act="del">ลบ</button>' +
        "</div>";
      card.querySelector('[data-act="open"]').addEventListener("click", function () { openBill(b, false); });
      card.querySelector('[data-act="copy"]').addEventListener("click", function () { openBill(b, true); });
      card.querySelector('[data-act="del"]').addEventListener("click", function (e) { deleteBill(b, e.currentTarget); });
      el.blList.appendChild(card);
    });
  }

  async function deleteBill(b, btn) {
    var msg = "ลบบิล #" + pad3(b.no) + " ของ " + (b.customer && b.customer.name) + " (" + money(b.total || 0) + " บาท)?" +
      String.fromCharCode(10) + "ลบแล้วกู้คืนไม่ได้";
    if (!confirm(msg)) return;
    btn.disabled = true;
    try {
      await api("POST", { action: "delete", no: b.no });
      state.bills = state.bills.filter(function (x) { return x.no !== b.no; });
      renderList();
    } catch (e) {
      alert("ลบไม่สำเร็จ ลองใหม่อีกครั้ง");
      btn.disabled = false;
    }
  }

  // ---------- form ----------
  function fillDatalists() {
    el.bfDlCust.innerHTML = Object.keys(customerMemory()).length
      ? Object.values(customerMemory()).map(function (c) { return '<option value="' + esc(c.name) + '">'; }).join("")
      : "";
    var labels = productLabels(), hist = historyItemNames();
    el.bfDlItems.innerHTML = labels.concat(hist).map(function (n) { return '<option value="' + esc(n) + '">'; }).join("");
    var mem = priceMemory();
    function opt(n) {
      var p = mem[keyOf(n)];
      return '<option value="' + esc(n) + '">' + esc(n) + (p != null ? "  ·  " + money(p) : "") + "</option>";
    }
    el.bfAddProduct.innerHTML = '<option value="">＋ เพิ่มเบียร์จากรายการ…</option>' +
      '<optgroup label="เบียร์ของร้าน">' + labels.map(opt).join("") + "</optgroup>" +
      (hist.length ? '<optgroup label="เคยใส่ในบิล">' + hist.map(opt).join("") + "</optgroup>" : "");
  }

  function addItemRow(item, focus) {
    if (el.bfItems.children.length >= MAX_ITEMS) { alert(ERRORS.too_many_items); return; }
    var row = document.createElement("div");
    row.className = "bill-item";
    row.innerHTML =
      '<input class="bi-name" list="bf-dl-items" maxlength="120" placeholder="ชื่อสินค้า" autocomplete="off">' +
      '<input class="bi-qty" type="number" min="0" step="any" inputmode="decimal" placeholder="จำนวน">' +
      '<input class="bi-price" type="number" min="0" step="any" inputmode="decimal" placeholder="ราคา">' +
      '<span class="bi-sum">0.-</span>' +
      '<button type="button" class="bi-del" aria-label="ลบรายการ" title="ลบรายการ">✕</button>';
    var name = row.querySelector(".bi-name"), qty = row.querySelector(".bi-qty"), price = row.querySelector(".bi-price");
    if (item) {
      name.value = item.name || "";
      qty.value = item.qty != null && item.qty !== "" ? item.qty : "";
      price.value = item.price != null && item.price !== "" ? item.price : "";
    }
    name.addEventListener("change", function () {
      if (price.value === "") {
        var p = priceMemory()[keyOf(name.value)];
        if (p != null) { price.value = p; onFormChange(); }
      }
      if (qty.value === "" && name.value.trim()) { qty.value = 1; onFormChange(); }
    });
    row.querySelector(".bi-del").addEventListener("click", function () {
      row.remove();
      updateAddState();
      onFormChange();
    });
    el.bfItems.appendChild(row);
    updateAddState();
    if (focus) (focus === "price" ? price : focus === "qty" ? qty : name).focus();
    return row;
  }

  function updateAddState() {
    var full = el.bfItems.children.length >= MAX_ITEMS;
    el.bfAddProduct.disabled = full;
    el.bfAddBlank.disabled = full;
  }

  function readForm() {
    var items = [];
    el.bfItems.querySelectorAll(".bill-item").forEach(function (r) {
      items.push({
        name: r.querySelector(".bi-name").value.trim(),
        qty: numVal(r.querySelector(".bi-qty").value),
        price: numVal(r.querySelector(".bi-price").value)
      });
    });
    return {
      no: parseInt(el.bfNo.value, 10) || 0,
      date: el.bfDate.value || todayIso(),
      customer: { name: el.bfCname.value.trim(), phone: el.bfCphone.value.trim(), address: el.bfCaddr.value.trim() },
      items: items,
      shipping: numVal(el.bfShip.value),
      discount: numVal(el.bfDisc.value),
      note: el.bfNote.value.trim(),
      paid: el.bfPaid.checked
    };
  }

  function writeForm(b) {
    el.bfNo.value = b.no || "";
    el.bfDate.value = b.date || todayIso();
    el.bfCname.value = (b.customer && b.customer.name) || "";
    el.bfCphone.value = (b.customer && b.customer.phone) || "";
    el.bfCaddr.value = (b.customer && b.customer.address) || "";
    el.bfShip.value = b.shipping ? b.shipping : "";
    el.bfDisc.value = b.discount ? b.discount : "";
    el.bfNote.value = b.note || "";
    el.bfPaid.checked = !!b.paid;
    el.bfCustHint.textContent = "";
    el.bfItems.innerHTML = "";
    (b.items && b.items.length ? b.items : [null]).forEach(function (it) { addItemRow(it); });
    updateAddState();
  }

  function setStatus(text, dirty) {
    el.bfStatus.textContent = text;
    el.bfStatus.classList.toggle("is-dirty", !!dirty);
  }

  function onFormChange() {
    state.dirty = true;
    setStatus(state.isNew ? "บิลใหม่ · ยังไม่ได้บันทึก" : "มีการแก้ไข · ยังไม่ได้บันทึก", true);
    refresh();
  }

  function refresh() {
    var b = readForm();
    el.bfItems.querySelectorAll(".bill-item").forEach(function (r) {
      var q = numVal(r.querySelector(".bi-qty").value), p = numVal(r.querySelector(".bi-price").value);
      r.querySelector(".bi-sum").textContent = money(q * p);
    });
    el.bfTotal.textContent = money(totals(b).total) + " บาท";
    renderSheet(b);
  }

  function openNew(from) {
    state.isNew = true;
    state.current = null;
    var b = from ? {
      no: nextNo(), date: todayIso(), customer: Object.assign({}, from.customer),
      items: (from.items || []).map(function (it) { return Object.assign({}, it); }),
      shipping: from.shipping || 0, discount: from.discount || 0, note: "", paid: false
    } : { no: nextNo(), date: todayIso(), customer: {}, items: [], shipping: 0, discount: 0, note: "", paid: false };
    el.bfNo.readOnly = false;
    fillDatalists();
    writeForm(b);
    state.dirty = false;
    setStatus(from ? "ทำซ้ำจากบิล #" + pad3(from.no) + " · ตรวจรายการแล้วกดบันทึก" : "บิลใหม่ · ยังไม่ได้บันทึก", true);
    showPane("form");
    refresh();
    if (!from) el.bfCname.focus();
  }

  function openBill(b, asCopy) {
    if (asCopy) { openNew(b); return; }
    state.isNew = false;
    state.current = b;
    el.bfNo.readOnly = true;
    fillDatalists();
    writeForm(b);
    state.dirty = false;
    setStatus("บันทึกแล้ว ✓", false);
    showPane("form");
    refresh();
  }

  async function save() {
    var b = readForm();
    b.items = b.items.filter(function (it) { return it.name; });
    if (!b.customer.name) { alert(ERRORS.missing_customer); el.bfCname.focus(); return false; }
    if (!b.items.length) { alert(ERRORS.no_items); return false; }
    if (b.items.some(function (it) { return !(it.qty > 0); })) { alert("กรุณาใส่จำนวนให้ทุกรายการ"); return false; }
    if (!(b.no > 0)) { alert(ERRORS.invalid_no); el.bfNo.focus(); return false; }

    el.bfSave.disabled = true;
    setStatus("กำลังบันทึก...", true);
    try {
      var data = await api("POST", { action: "save", bill: b, isNew: state.isNew });
      var saved = data.bill;
      state.bills = state.bills.filter(function (x) { return x.no !== saved.no; }).concat([saved])
        .sort(function (x, y) { return y.no - x.no; });
      state.isNew = false;
      state.current = saved;
      state.dirty = false;
      el.bfNo.readOnly = true;
      fillDatalists();
      setStatus("บันทึกแล้ว ✓", false);
      return true;
    } catch (e) {
      if (e.code === "number_taken") {
        var n = nextNo();
        el.bfNo.value = n;
        refresh();
        alert("เลขที่บิล " + pad3(b.no) + " มีอยู่แล้ว เปลี่ยนเป็น " + pad3(n) + " ให้แล้ว กดบันทึกอีกครั้ง");
      } else {
        alert(ERRORS[e.code] || "บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง");
      }
      setStatus("ยังไม่ได้บันทึก", true);
      return false;
    } finally {
      el.bfSave.disabled = false;
    }
  }

  async function ensureSaved() {
    if (!state.dirty && !state.isNew) return true;
    return save();
  }

  function fileBase() {
    var b = state.current || readForm();
    var who = String((b.customer && b.customer.name) || "").replace(/[\\/:*?"<>|\s]+/g, "").slice(0, 40);
    return "บิล-" + pad3(b.no) + (who ? "-" + who : "");
  }

  async function printBill() {
    if (!(await ensureSaved())) return;
    el.printRoot.innerHTML = el.sheet.outerHTML.replace('id="bill-sheet"', 'id="bill-sheet-print"');
    var oldTitle = document.title;
    document.title = fileBase(); // default PDF file name in the print dialog
    document.body.classList.add("printing-bill");
    var done = function () {
      document.body.classList.remove("printing-bill");
      document.title = oldTitle;
      el.printRoot.innerHTML = "";
      window.removeEventListener("afterprint", done);
    };
    window.addEventListener("afterprint", done);
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    window.print();
    setTimeout(function () { if (document.body.classList.contains("printing-bill")) done(); }, 1500);
  }

  var h2cPromise = null;
  function loadHtml2Canvas() {
    if (window.html2canvas) return Promise.resolve(window.html2canvas);
    if (!h2cPromise) {
      h2cPromise = new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = "js/vendor/html2canvas.min.js";
        s.onload = function () { resolve(window.html2canvas); };
        s.onerror = function () { h2cPromise = null; reject(new Error("load_failed")); };
        document.head.appendChild(s);
      });
    }
    return h2cPromise;
  }

  async function saveImage() {
    if (!(await ensureSaved())) return;
    var btn = el.bfImage;
    btn.disabled = true;
    var label = btn.textContent;
    btn.textContent = "กำลังสร้างรูป...";
    try {
      var h2c = await loadHtml2Canvas();
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      var canvas = await h2c(el.sheet, {
        scale: 2, backgroundColor: "#ffffff", logging: false, useCORS: true,
        width: SHEET_W, height: SHEET_H, windowWidth: 1280,
        onclone: function (doc) {
          var s = doc.getElementById("bill-sheet");
          s.style.transform = "none";
          s.style.boxShadow = "none";
          var wrap = doc.getElementById("bf-preview");
          wrap.style.height = "auto";
          wrap.style.overflow = "visible";
          // The preview column is position: sticky; in the scrolled clone that
          // shifts the sheet and the PNG comes out offset by the scroll amount.
          wrap.parentNode.style.position = "static";
        }
      });
      var blob = await new Promise(function (r) { canvas.toBlob(r, "image/png"); });
      var name = fileBase() + ".png";
      var file = typeof File === "function" ? new File([blob], name, { type: "image/png" }) : null;
      var touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
      if (touch && file && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); return; }
        catch (err) { if (err && err.name === "AbortError") return; }
      }
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    } catch (e) {
      alert("สร้างรูปไม่สำเร็จ ลองใช้ “พิมพ์ / PDF” แทน");
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  // ---------- the A4 sheet ----------
  function renderSheet(b) {
    var s = state.settings || {};
    var items = b.items.filter(function (it) { return it.name || it.price; });
    var n = items.length;
    var tier = n <= 5 ? 0 : n <= 7 ? 1 : n <= 9 ? 2 : n <= 12 ? 3 : 4;
    var t = totals({ items: items, shipping: b.shipping, discount: b.discount });

    var rows = items.map(function (it, i) {
      return "<tr><td>" + (i + 1) + "</td><td>" + esc(it.name) + "</td><td>" + esc(qtyText(it.qty)) + "</td>" +
        "<td>" + money(it.price) + "</td><td>" + money(it.qty * it.price) + "</td></tr>";
    });
    for (var k = n; k < 5; k++) rows.push("<tr><td></td><td></td><td></td><td></td><td></td></tr>");

    var c = b.customer || {};
    var extra = (b.shipping || b.discount)
      ? '<div class="bs-sum__line"><span>รวมเป็นเงิน</span><span>' + money(t.subtotal) + "</span></div>" +
        (b.shipping ? '<div class="bs-sum__line"><span>ค่าขนส่ง</span><span>' + money(b.shipping) + "</span></div>" : "") +
        (b.discount ? '<div class="bs-sum__line"><span>ส่วนลด</span><span>-' + money(b.discount) + "</span></div>" : "")
      : "";

    var pay = "";
    if (s.bankName || s.accountNo || s.accountName) {
      pay = '<div class="bs-pay__title">ช่องทางการชำระเงิน</div><div class="bs-pay__grid">' +
        (s.bankName ? "<span>บัญชีธนาคาร</span><span>" + esc(s.bankName) + "</span>" : "") +
        (s.accountNo ? "<span>เลขที่บัญชี</span><span>" + esc(s.accountNo) + "</span>" : "") +
        (s.accountName ? "<span>ชื่อบัญชี</span><span>" + esc(s.accountName) + "</span>" : "") +
        "</div>";
    }
    if (s.taxId) pay += '<div class="bs-tax">เลขประจำตัวผู้เสียภาษี : ' + esc(s.taxId) + "</div>";

    el.sheet.innerHTML =
      '<img class="bs-wm bs-wm--tl" src="images/logo.png" alt="">' +
      '<img class="bs-wm bs-wm--br" src="images/logo.png" alt="">' +
      '<div class="bs-head">' +
        '<div class="bs-head__name">' + esc(s.shopName || "SRINUAN BREWING") + "</div>" +
        '<div class="bs-head__addr">' + esc(s.address || "") + (s.phone ? (s.address ? "  โทร " : "โทร ") + esc(s.phone) : "") + "</div>" +
      "</div>" +
      '<div class="bs-logo"><img src="images/logo.png" alt=""></div>' +
      '<div class="bs-title"><div class="bs-title__th">' + esc(s.titleTh || "บิลเงินสด") + '</div><div class="bs-title__en">' + esc(s.titleEn || "CASH BILL") + "</div></div>" +
      '<div class="bs-meta">' +
        '<div class="bs-cust">' +
          '<div class="bs-cust__name">' + esc(c.name || "") + "</div>" +
          (c.phone ? "<div>" + esc(c.phone) + "</div>" : "") +
          (c.address ? '<div class="bs-cust__addr">' + esc(c.address) + "</div>" : "") +
        "</div>" +
        '<div class="bs-no"><div>เลขที่ : ' + pad3(b.no || 0) + "</div><div>วันที่ : " + esc(thaiDate(b.date)) + "</div></div>" +
      "</div>" +
      '<div class="bs-sp1"></div>' +
      '<table class="bs-table"><colgroup><col class="bs-c-no"><col><col class="bs-c-qty"><col class="bs-c-price"><col class="bs-c-sum"></colgroup>' +
        "<thead><tr><th>ลำดับที่</th><th>รายการ</th><th>จำนวน</th><th>ราคา/หน่วย</th><th>ราคารวม</th></tr></thead>" +
        "<tbody>" + rows.join("") + "</tbody></table>" +
      '<div class="bs-sum">' +
        (b.paid ? '<div class="bs-stamp">ชำระแล้ว<small>PAID</small></div>' : "") +
        extra +
        '<div class="bs-total"><span>ราคารวมสุทธิ</span><b>' + money(t.total) + "</b></div>" +
        '<div class="bs-baht">(' + bahtText(t.total) + ")</div>" +
      "</div>" +
      (b.note ? '<div class="bs-note">หมายเหตุ : ' + esc(b.note) + "</div>" : "") +
      '<div class="bs-sp2"></div>' +
      '<div class="bs-foot">' +
        '<div class="bs-pay">' + pay + "</div>" +
        '<div class="bs-sign"><div class="bs-sign__line"></div>ลูกค้า</div>' +
      "</div>" +
      '<div class="bs-band"></div>';
    fitTier(tier);
  }

  function tierClass(t) {
    return "bs" + (t ? " bs--t" + t : "") + (t === 6 ? " bs--t5" : "");
  }

  // Step down to tighter layouts until the bottom band sits inside the A4
  // page. offsetTop/offsetHeight are layout values, so the preview's scale()
  // does not affect them; while the form is hidden they are 0 and we keep the
  // item-count tier.
  function fitTier(tier) {
    var band = el.sheet.querySelector(".bs-band");
    el.sheet.className = tierClass(tier);
    while (tier < 6 && band.offsetTop + band.offsetHeight > SHEET_H + 0.5) {
      tier++;
      el.sheet.className = tierClass(tier);
    }
  }

  function fitPreview() {
    var w = el.bfPreview.clientWidth;
    if (!w) return;
    var scale = Math.min(1, w / SHEET_W);
    el.sheet.style.transform = "scale(" + scale + ")";
    el.bfPreview.style.height = Math.ceil(SHEET_H * scale) + "px";
  }

  // ---------- settings ----------
  function openSettings() {
    var s = state.settings || {};
    SETTING_FIELDS.forEach(function (f) { document.getElementById("st-" + f).value = s[f] || ""; });
    showPane("settings");
  }

  async function saveSettings() {
    var payload = {};
    SETTING_FIELDS.forEach(function (f) { payload[f] = document.getElementById("st-" + f).value.trim(); });
    el.stSave.disabled = true;
    try {
      var data = await api("POST", { action: "settings", settings: payload });
      state.settings = data.settings;
      renderList();
      showPane("list");
    } catch (e) {
      alert("บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง");
    } finally {
      el.stSave.disabled = false;
    }
  }

  // ---------- events ----------
  function wire() {
    el.blNew.addEventListener("click", function () { openNew(null); });
    el.blSettings.addEventListener("click", openSettings);
    el.blSearch.addEventListener("input", renderList);
    el.bfBack.addEventListener("click", leaveForm);
    el.bsBack.addEventListener("click", function () { showPane("list"); });
    el.stSave.addEventListener("click", saveSettings);

    el.bfForm.addEventListener("input", function (e) {
      if (e.target === el.bfAddProduct) return;
      onFormChange();
    });
    el.bfCname.addEventListener("change", function () {
      var c = customerMemory()[keyOf(el.bfCname.value)];
      if (!c) { el.bfCustHint.textContent = ""; return; }
      var filled = false;
      if (!el.bfCphone.value && c.phone) { el.bfCphone.value = c.phone; filled = true; }
      if (!el.bfCaddr.value && c.address) { el.bfCaddr.value = c.address; filled = true; }
      el.bfCustHint.textContent = filled ? "ดึงเบอร์โทร / ที่อยู่จากบิลเก่าให้แล้ว" : "";
      if (filled) onFormChange();
    });
    el.bfAddProduct.addEventListener("change", function () {
      var name = el.bfAddProduct.value;
      el.bfAddProduct.value = "";
      if (!name) return;
      // Fill an empty first row instead of leaving it dangling above the new one.
      var rows = el.bfItems.querySelectorAll(".bill-item");
      var blank = rows.length === 1 && !rows[0].querySelector(".bi-name").value && !rows[0].querySelector(".bi-price").value ? rows[0] : null;
      var price = priceMemory()[keyOf(name)];
      if (blank) blank.remove();
      addItemRow({ name: name, qty: 1, price: price != null ? price : "" }, price != null ? "qty" : "price");
      onFormChange();
    });
    el.bfAddBlank.addEventListener("click", function () { addItemRow(null, "name"); });
    el.bfSave.addEventListener("click", save);
    el.bfPrint.addEventListener("click", printBill);
    el.bfImage.addEventListener("click", saveImage);

    var t = null;
    window.addEventListener("resize", function () { clearTimeout(t); t = setTimeout(fitPreview, 100); });
    window.addEventListener("beforeunload", function (e) {
      if (state.dirty && !el.bfPane.classList.contains("hidden")) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  // ---------- public ----------
  async function show() {
    var root = document.getElementById("bills-root");
    if (!root) return;
    if (!el.blPane) buildShell(root);
    if (!el.bfPane.classList.contains("hidden")) { showPane("form"); return; }
    showPane("list");
    if (state.loaded) { renderList(); return; }
    el.blList.innerHTML = "Loading...";
    try {
      var data = await api("GET");
      state.bills = (data.bills || []).sort(function (a, b) { return b.no - a.no; });
      state.settings = data.settings || {};
      state.loaded = true;
      renderList();
    } catch (e) {
      el.blList.innerHTML = '<p class="admin-empty">โหลดบิลไม่สำเร็จ ลองรีเฟรชหน้า</p>';
    }
  }

  function hide() {
    var main = document.getElementById("main-view");
    if (main) main.classList.remove("admin-wrap--wide");
  }

  // Exposed for tests only.
  window.SrinuanBills = { show: show, hide: hide, _bahtText: bahtText, _money: money, _thaiDate: thaiDate };
})();
