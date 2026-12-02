import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "dotenv";
import { Client } from "pg";
import sharp from "sharp";

config({ path: ".env.local", quiet: true });
if (!process.env.DATABASE_URL || new URL(process.env.DATABASE_URL).hostname !== "127.0.0.1") throw new Error("Product QA only targets local PostgreSQL.");
const base = "http://127.0.0.1:4004/api";

class Actor {
  cookie = "";
  async call(path: string, method = "GET", body?: object | FormData) {
    const headers = new Headers({ Origin: "http://localhost:3010", "X-BaoTin-Client": "web", Cookie: this.cookie });
    if (!(body instanceof FormData)) headers.set("Content-Type", "application/json");
    const response = await fetch(`${base}${path}`, { method, headers, ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}) });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) this.cookie = cookies.map(value => value.split(";")[0]).join("; ");
    return { status: response.status, data: await response.json() };
  }
}

test("Product management with isolated database and media", { timeout: 120000 }, async t => {
  const schema = `products_qa_${randomBytes(6).toString("hex")}`;
  const password = `Test-${randomBytes(16).toString("hex")}`;
  const media = await mkdtemp(join(tmpdir(), "baotin-product-media-"));
  const sql = new Client({ connectionString: process.env.DATABASE_URL });
  await sql.connect();
  const child = spawn(process.execPath, ["dist/main.js"], { env: { ...process.env, ENV_FILE: ".env.local", PORT: "4004", HOST: "127.0.0.1", DB_SCHEMA: schema, DB_SYNCHRONIZE: "true", DB_SSL: "false", NODE_ENV: "development", COOKIE_SECURE: "false", SEED_MOCK_DATA: "true", SEED_PASSWORD: password, FRONTEND_ORIGINS: "http://localhost:3010", MEDIA_DIR: media, SMTP_URL: "", KIOTVIET_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", data => { logs += data; });
  child.stderr.on("data", data => { logs += data; });
  const admin = new Actor(), sales = new Actor(), warehouse = new Actor(), accountant = new Actor(), b2b = new Actor(), guest = new Actor();
  let id = "", revision = 0;
  let gallery: string[] = [];
  const draft = { name: "QA LED product", code: `QA-${randomUUID()}`, slug: `qa-${randomUUID()}`, category: "led-tu-ke", subcategory: "LED dây", brand: "Bảo Tín", unit: "cái", price: 0, specification: "", material: "", color: "", size: "", origin: "", description: "", gallery: [] as string[], featured: false, published: false };
  const patch = (changes: object) => admin.call(`/admin/products/${id}`, "PATCH", { ...draft, gallery, revision, ...changes });
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (child.exitCode !== null) throw new Error(`API failed: ${logs}`);
      if (await fetch(`${base}/health`).then(response => response.ok).catch(() => false)) break;
      if (attempt === 119) throw new Error(`Startup timeout: ${logs}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    for (const [actor, identity] of [[admin, "admin"], [sales, "sales"], [warehouse, "warehouse"], [accountant, "accountant"], [b2b, "kh001"]] as const) {
      assert.equal((await actor.call("/auth/login", "POST", { identity: `${identity}@baotin.local`, password })).status, 201);
    }
    await t.test("Only product managers can create, edit or upload", async () => {
      assert.equal((await guest.call("/admin/products", "POST", draft)).status, 401);
      for (const actor of [warehouse, accountant, b2b]) {
        assert.equal((await actor.call("/admin/products", "POST", draft)).status, 403);
        const data = new FormData(); data.append("images", new Blob(["fake"], { type: "image/png" }), "fake.png");
        assert.equal((await actor.call("/media/product-images", "POST", data)).status, 403);
      }
    });
    await t.test("Create a private product and hide it from guests and B2B", async () => {
      const result = await sales.call("/admin/products", "POST", { ...draft, kiotCode: "  000-KIOT.01  " });
      assert.equal(result.status, 201, JSON.stringify(result.data));
      id = result.data.id; revision = result.data.product.revision;
      assert.equal(result.data.product.stock, 0);
      assert.equal(result.data.product.showAuthenticityLabel, true);
      assert.equal(result.data.product.kiotCode, "000-KIOT.01");
      for (const actor of [guest, b2b]) {
        assert.ok(!(await actor.call("/catalog")).data.products.some((product: { id: string }) => product.id === id));
        assert.equal((await actor.call(`/catalog/${draft.slug}`)).status, 404);
        assert.equal((await actor.call(`/catalog/${id}`)).status, 404);
        assert.equal((await actor.call("/orders/quote", "POST", { items: [{ productId: id, quantity: 1 }], delivery: "Nhận tại cửa hàng", coupon: "" })).status, 409);
      }
      const state = (await admin.call("/admin/state")).data;
      assert.equal(state.products.find((product: { id: string }) => product.id === id).published, false);
      assert.equal(state.categories.length, 8);
      for (const actor of [warehouse, accountant, b2b]) assert.equal((await actor.call(`/admin/products/${id}`, "PATCH", { ...draft, revision })).status, 403);
    });
    await t.test("Reject duplicate identifiers and incomplete publication", async () => {
      assert.equal((await admin.call("/admin/products", "POST", { ...draft, slug: `${draft.slug}-other`, code: draft.code.toLowerCase() })).status, 409);
      assert.equal((await admin.call("/admin/products", "POST", { ...draft, code: `${draft.code}-other` })).status, 409);
      assert.equal((await patch({ published: true })).status, 400);
      assert.equal((await admin.call("/admin/commands", "POST", { action: "publish-product", id, branch: "Quy Nhơn", payload: { published: true } })).status, 400);
    });
    await t.test("Edit or clear the KiotViet code without changing SKU or other fields", async () => {
      for (const kiotCode of [null, 123, "X".repeat(81)]) assert.equal((await patch({ kiotCode })).status, 400);

      const edited = await patch({ kiotCode: "  NEW-KIOT  " });
      assert.equal(edited.status, 200);
      assert.equal(edited.data.product.kiotCode, "NEW-KIOT");
      revision = edited.data.product.revision;
      const editor = `/admin/products/${id}/editor?branch=${encodeURIComponent("Quy Nhơn")}`;
      assert.equal((await admin.call(editor)).data.products[0].kiotCode, "NEW-KIOT");
      const omitted = await patch({});
      assert.equal(omitted.data.product.kiotCode, "NEW-KIOT");
      revision = omitted.data.product.revision;
      const cleared = await patch({ kiotCode: "" });
      assert.equal(cleared.status, 200);
      revision = cleared.data.product.revision;
      const product = (await admin.call(editor)).data.products[0];
      assert.equal(product.kiotCode, undefined);
      assert.equal(product.code, draft.code);
      assert.equal(product.name, draft.name);
    });
    await t.test("Validate categories, identifiers, fields and image paths", async () => {
      for (const showAuthenticityLabel of ["false", 0, {}]) assert.equal((await patch({ showAuthenticityLabel })).status, 400);
      for (const changes of [{ category: "missing" }, { subcategory: "Invalid group" }, { name: "  " }, { slug: "invalid/slug" }, { price: -1 }, { price: 1.5 }, { price: 100, oldPrice: 1 }, { stock: 999 }, { customerPrice: 1 }, { gallery: ["https://example.com/image.jpg"] }, { gallery: ["/media/uploads/../secret.png"] }, { gallery: ["/media/uploads/missing.webp"] }]) {
        assert.equal((await patch(changes)).status, 400, JSON.stringify(changes));
      }
    });
    await t.test("Malformed batches never write partial image files", async () => {
      const good = await sharp({ create: { width: 80, height: 60, channels: 3, background: "red" } }).png().toBuffer();
      const form = new FormData();
      form.append("images", new Blob([good], { type: "image/png" }), "good.png");
      form.append("images", new Blob(["not an image"], { type: "image/png" }), "bad.png");
      const before = await readdir(join(media, "uploads"));
      assert.equal((await admin.call("/media/product-images", "POST", form)).status, 400);
      assert.deepEqual(await readdir(join(media, "uploads")), before);
      const oversized = new FormData(); oversized.append("images", new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: "image/png" }), "large.png");
      assert.equal((await admin.call("/media/product-images", "POST", oversized)).status, 413);
    });
    await t.test("Upload several real images to backend storage", async () => {
      const form = new FormData();
      for (const color of ["red", "green", "blue"]) {
        const bytes = await sharp({ create: { width: 80, height: 60, channels: 3, background: color } }).png().toBuffer();
        form.append("images", new Blob([bytes], { type: "image/png" }), `${color}.png`);
      }
      const result = await admin.call("/media/product-images", "POST", form);
      assert.equal(result.status, 201, JSON.stringify(result.data));
      gallery = result.data.urls;
      assert.equal(gallery.length, 3);
      for (const url of gallery) {
        const response = await fetch(`http://127.0.0.1:4004${url}`);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type")!, /image\/webp/);
      }
      const tooMany = new FormData();
      for (let i = 0; i < 11; i++) tooMany.append("images", new Blob(["fake"], { type: "image/png" }), `${i}.png`);
      assert.equal((await admin.call("/media/product-images", "POST", tooMany)).status, 400);
    });
    await t.test("Publish, reorder, choose cover, remove and persist descriptions", async () => {
      const result = await patch({ price: 125000, specification: "12V · 8W", published: true, description: "Saved description\nSecond line", kiotCode: "PRIVATE-KIOT" });
      assert.equal(result.status, 200, JSON.stringify(result.data)); revision = result.data.product.revision;
      assert.equal((await guest.call(`/catalog/${draft.slug}`)).data.description, "Saved description\nSecond line");
      assert.equal((await guest.call(`/catalog/${draft.slug}`)).data.kiotCode, undefined);
      for (const actor of [guest, b2b]) {
        const product = (await actor.call("/catalog")).data.products.find((item: { id: string }) => item.id === id);
        assert.ok(product);
        assert.equal(product.kiotCode, undefined);
      }
      const reversed = [gallery[2], gallery[0]];
      const updated = await patch({ gallery: reversed, price: 125000, specification: "12V · 8W", published: true });
      assert.equal(updated.status, 200); revision = updated.data.product.revision;
      const publicProduct = (await guest.call(`/catalog/${draft.slug}`)).data;
      assert.equal(publicProduct.image, reversed[0]);
      assert.deepEqual(publicProduct.gallery, reversed);
      assert.equal((await patch({ gallery: [gallery[0], gallery[0]] })).status, 400);
    });
    await t.test("Save facet selections, preserve omitted fields and restore automatic inference", async () => {
      const visible = { price: 125000, specification: "12V · 8W", published: true };
      const details = { material: "Inox 304", color: "Đen mờ", origin: "Germany" };
      for (const invalid of [
        { materialGroups: ["wrong"] }, { colorGroups: ["Đen"] }, { originGroups: ["Germany"] },
        { materialGroups: "steel" }, { colorGroups: ["black", "black"] }, { originGroups: [false] },
      ]) assert.equal((await patch(invalid)).status, 400, JSON.stringify(invalid));
      const saved = await patch({ ...visible, ...details, materialGroups: ["plastic"], colorGroups: ["white", "silver"], originGroups: ["malaysia"] });
      assert.equal(saved.status, 200, JSON.stringify(saved.data)); revision = saved.data.product.revision;
      assert.deepEqual(saved.data.product.materialGroups, ["plastic"]);
      assert.deepEqual(saved.data.product.colorGroups, ["white", "silver"]);
      assert.equal(saved.data.product.material, details.material);
      const renamed = await patch({ ...visible, ...details, name: "Renamed with explicit facets" });
      assert.equal(renamed.status, 200); revision = renamed.data.product.revision;
      assert.deepEqual(renamed.data.product.originGroups, ["malaysia"]);
      const publicProduct = (await guest.call(`/catalog/${draft.slug}`)).data;
      assert.deepEqual(publicProduct.colorGroups, ["white", "silver"]);
      const search = (query: string) => guest.call(`/catalog/search?q=${draft.code}&${query}`);
      assert.equal((await search("colorGroup=white&originGroup=malaysia&materialGroup=plastic")).data.total, 1);
      assert.equal((await search("colorGroup=black")).data.total, 0);
      const empty = await patch({ ...visible, ...details, colorGroups: [] });
      assert.equal(empty.status, 200); revision = empty.data.product.revision;
      assert.equal((await search("colorGroup=black&colorGroup=white")).data.total, 0);
      const automatic = await patch({ ...visible, ...details, materialGroups: null, colorGroups: null, originGroups: null });
      assert.equal(automatic.status, 200); revision = automatic.data.product.revision;
      assert.equal((await search("colorGroup=black&originGroup=germany&materialGroup=inox-304")).data.total, 1);
    });
    await t.test("Authenticity labels default on, persist when hidden and remain visible in public catalog contracts", async () => {
      const visibleDraft = { price: 125000, specification: "12V · 8W", published: true };
      await sql.query(`UPDATE "${schema}".products SET data=data-'showAuthenticityLabel' WHERE id=$1`, [id]);
      assert.equal((await guest.call(`/catalog/${draft.slug}`)).data.showAuthenticityLabel, undefined, "legacy records may omit the setting");
      const upgraded = await patch(visibleDraft);
      assert.equal(upgraded.status, 200); revision = upgraded.data.product.revision;
      assert.equal(upgraded.data.product.showAuthenticityLabel, true);
      const hidden = await patch({ ...visibleDraft, showAuthenticityLabel: false });
      assert.equal(hidden.status, 200); revision = hidden.data.product.revision;
      assert.equal(hidden.data.product.showAuthenticityLabel, false);
      assert.equal((await guest.call(`/catalog/${draft.slug}`)).data.showAuthenticityLabel, false);
      assert.equal((await guest.call(`/catalog/selection?ids=${id}`)).data.products[0].showAuthenticityLabel, false);
      assert.equal((await guest.call(`/catalog/search?q=${draft.code}`)).data.products.find((product: { id: string }) => product.id === id).showAuthenticityLabel, false);
      assert.equal((await admin.call("/admin/state")).data.products.find((product: { id: string }) => product.id === id).showAuthenticityLabel, false);
      const renamed = await patch({ ...visibleDraft, name: "Product with hidden authenticity label" });
      assert.equal(renamed.status, 200); revision = renamed.data.product.revision;
      assert.equal(renamed.data.product.showAuthenticityLabel, false, "older clients omitting the setting must preserve false");
      const restored = await patch({ ...visibleDraft, showAuthenticityLabel: true });
      assert.equal(restored.status, 200); revision = restored.data.product.revision;
      assert.equal((await guest.call(`/catalog/${draft.slug}`)).data.showAuthenticityLabel, true);
    });
    await t.test("Stale edits are rejected without overwriting", async () => {
      const first = await patch({ name: "First editor" });
      assert.equal(first.status, 200);
      assert.equal((await patch({ name: "Second stale editor" })).status, 409);
      revision = first.data.product.revision;
      assert.equal((await admin.call(`/admin/products/${id}`, "PATCH", { ...draft })).status, 400);
    });
    await t.test("A cleared old price is removed instead of retaining the previous value", async () => {
      const withOld = await patch({ oldPrice: 150000 });
      assert.equal(withOld.status, 200); revision = withOld.data.product.revision;
      const cleared = await patch({});
      assert.equal(cleared.status, 200); revision = cleared.data.product.revision;
      assert.equal(cleared.data.product.oldPrice, undefined);
      const restored = await patch({ oldPrice: 150000 });
      assert.equal(restored.status, 200); revision = restored.data.product.revision;
      const clearedNull = await patch({ oldPrice: null });
      assert.equal(clearedNull.status, 200); revision = clearedNull.data.product.revision;
      assert.equal(clearedNull.data.product.oldPrice, undefined);
    });
    await t.test("Protect inventory and identities used in operations", async () => {
      await sql.query(`INSERT INTO "${schema}".inventory_balances (id,branch,"productId","onHand") VALUES ($1,$2,$3,9)`, [`Quy Nhơn:${id}`, "Quy Nhơn", id]);
      assert.equal((await patch({ code: `${draft.code}-changed` })).status, 409);
      assert.equal((await patch({ unit: "bộ" })).status, 409);
      const result = await patch({ name: "Updated product", price: 99999 });
      assert.equal(result.status, 200); revision = result.data.product.revision;
      assert.equal((await sql.query(`SELECT "onHand" FROM "${schema}".inventory_balances WHERE "productId"=$1`, [id])).rows[0].onHand, 9);
      const audit = (await sql.query(`SELECT action FROM "${schema}".audit_events WHERE "resourceId"=$1`, [id])).rows;
      assert.ok(audit.some(row => row.action === "product-create"));
      assert.ok(audit.some(row => row.action === "product-update"));
    });
    await t.test("List-price pricing is server-authored, private for B2B and consistent in search/checkout", async () => {
      const body = { ...draft, code: `${draft.code}-pricing`, slug: `${draft.slug}-pricing`, gallery, specification: "QA pricing", published: true, listPrice: 100000, b2cDiscount: 20, b2bDiscount: 35, price: 1 };
      const created = await admin.call("/admin/products", "POST", body);
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const pricedId = created.data.id;
      assert.equal(created.data.product.price, 80000); assert.equal(created.data.product.oldPrice, 100000); assert.equal(created.data.product.b2bDiscount, 35);
      await sql.query(`INSERT INTO "${schema}".inventory_balances (id,branch,"productId","onHand") VALUES ($1,$2,$3,10)`, [`Quy Nhơn:${pricedId}`, "Quy Nhơn", pricedId]);
      await sql.query(`DELETE FROM "${schema}".price_policies`);
      const guestProduct = (await guest.call(`/catalog/${body.slug}`)).data;
      assert.equal(guestProduct.price, 80000); assert.equal(guestProduct.listPrice, 100000); assert.equal(guestProduct.b2cDiscount, 20);
      assert.equal(guestProduct.b2bDiscount, undefined); assert.equal(guestProduct.customerPrice, undefined);
      const selection = `/catalog/selection?ids=${pricedId}`;
      assert.equal((await b2b.call(selection)).data.products[0].customerPrice, 65000);
      assert.equal((await guest.call(selection)).data.products[0].b2bDiscount, undefined);
      const quote = { items: [{ productId: pricedId, quantity: 1 }], delivery: "Nhận tại cửa hàng", coupon: "" };
      assert.equal((await guest.call("/orders/quote", "POST", quote)).data.items[0].unitPrice, 80000);
      assert.equal((await b2b.call("/orders/quote", "POST", quote)).data.items[0].unitPrice, 65000);
      const search = `/catalog/search?${new URLSearchParams({ q: body.code, max: "66000", sort: "low" })}`;
      assert.equal((await b2b.call(search)).data.products[0].customerPrice, 65000);
      assert.equal((await guest.call(search)).data.total, 0);
      const state = (await admin.call("/admin/state")).data;
      const customer = state.customers.find((row: { id: string }) => row.id === "KH001");
      const groupPolicy = await admin.call("/admin/pricing", "POST", { branch: "Quy Nhơn", name: "QA list-price group", scope: "group", target: customer.group, discount: 10, prices: {}, startsOn: "2000-01-01", endsOn: null, active: true });
      assert.equal(groupPolicy.status, 201, JSON.stringify(groupPolicy.data));
      assert.equal((await b2b.call(selection)).data.products[0].customerPrice, 90000);
      assert.equal((await b2b.call("/orders/quote", "POST", quote)).data.items[0].unitPrice, 90000);
      assert.equal((await b2b.call(search)).data.total, 0);
      const specific = await admin.call("/admin/pricing", "POST", { branch: "Quy Nhơn", name: "QA SKU override", scope: "customer", target: "KH001", discount: 0, prices: { [pricedId]: 55000 }, startsOn: "2000-01-01", endsOn: null, active: true });
      assert.equal(specific.status, 201);
      assert.equal((await b2b.call("/orders/quote", "POST", quote)).data.items[0].unitPrice, 55000);
      assert.equal((await guest.call("/orders/quote", "POST", quote)).data.items[0].unitPrice, 80000);
      const warehouseProduct = (await warehouse.call("/admin/resources?branch=Quy+Nh%C6%A1n&include=products")).data.products.find((row: { id: string }) => row.id === pricedId);
      for (const key of ["listPrice", "b2cDiscount", "b2bDiscount", "customerPrice", "oldPrice"]) assert.equal(warehouseProduct[key], undefined);
      for (const change of [{ b2cDiscount: 100 }, { b2bDiscount: -1 }, { b2cDiscount: 0.001 }, { listPrice: 1.5 }, { b2bPrice: 1 }]) assert.equal((await admin.call(`/admin/products/${pricedId}`, "PATCH", { ...body, revision: created.data.product.revision, ...change })).status, 400, JSON.stringify(change));
      const { b2bDiscount: _b2b, ...partial } = body;
      assert.equal((await admin.call(`/admin/products/${pricedId}`, "PATCH", { ...partial, revision: created.data.product.revision })).status, 400);
      const saved = await admin.call(`/admin/products/${pricedId}`, "PATCH", { ...body, revision: created.data.product.revision, b2cDiscount: 12.34 });
      assert.equal(saved.status, 200); assert.equal(saved.data.product.price, 87660);
      assert.equal((await admin.call(`/admin/products/${pricedId}`, "PATCH", { ...body, revision: created.data.product.revision })).status, 409);
    });
    await t.test("Flexible variants keep independent SKU prices, inventory and public visibility", async () => {
      const shared = { ...draft, name: "QA configurable shelf", specification: "Inox 304", gallery, published: true, listPrice: 100000, b2cDiscount: 10, b2bDiscount: 20, price: 1 };
      const rootBody = { ...shared, code: `${draft.code}-600`, slug: `${draft.slug}-600`, size: "600mm", color: "Bạc", showAuthenticityLabel: false, variantGroupId: "self", variantAttributes: [{ name: "Kích thước", value: "600mm" }, { name: "Màu sắc", value: "Bạc" }] };
      const root = await admin.call("/admin/products", "POST", rootBody);
      assert.equal(root.status, 201, JSON.stringify(root.data));
      const rootId = root.data.id;
      assert.equal(root.data.product.variantGroupId, rootId);
      const childBody = { ...shared, code: `${draft.code}-800`, slug: `${draft.slug}-800`, size: "", color: "", listPrice: 200000, variantGroupId: rootId, variantLabel: "  Phải  ", variantAttributes: [{ name: "Kích thước", value: "800mm" }, { name: "Màu sắc", value: "Bạc" }] };
      const child = await admin.call("/admin/products", "POST", childBody);
      assert.equal(child.status, 201, JSON.stringify(child.data));
      assert.equal(child.data.product.price, 180000);
      assert.equal(child.data.product.variantLabel, "Phải");
      assert.equal(root.data.product.showAuthenticityLabel, false);
      assert.equal(child.data.product.showAuthenticityLabel, true, "each SKU controls its own label");
      assert.equal(child.data.product.size, "800mm"); assert.equal(child.data.product.color, "Bạc");
      await sql.query(`DELETE FROM "${schema}".price_policies`);
      await sql.query(`INSERT INTO "${schema}".inventory_balances (id,branch,"productId","onHand") VALUES ($1,$2,$3,7)`, [`Quy Nhơn:${child.data.id}`, "Quy Nhơn", child.data.id]);
      const detail = (await guest.call(`/catalog/product/${childBody.slug}`)).data;
      assert.equal(detail.variants.length, 2);
      assert.equal(detail.variantLabel, "Phải");
      assert.equal(detail.variants.find((item: { id: string }) => item.id === child.data.id).variantLabel, "Phải");
      assert.equal(detail.variants.find((item: { id: string }) => item.id === rootId).variantLabel, undefined);
      assert.equal(detail.variants.find((item: { id: string }) => item.id === child.data.id).stock, 7);
      assert.ok(detail.variants.every((item: Record<string, unknown>) => item.b2bDiscount === undefined && item.customerPrice === undefined));
      assert.equal((await b2b.call(`/catalog/selection?ids=${child.data.id}`)).data.products[0].customerPrice, 160000);
      assert.equal((await guest.call("/orders/quote", "POST", { items: [{ productId: child.data.id, quantity: 1 }], delivery: "Nhận tại cửa hàng", coupon: "" })).data.items[0].unitPrice, 180000);
      const search = (await guest.call(`/catalog/search?${new URLSearchParams({ q: shared.name, category: shared.category })}`)).data;
      assert.equal(search.products.filter((item: { variantGroupId?: string }) => item.variantGroupId === rootId).length, 1);
      assert.equal(search.products.find((item: { variantGroupId?: string }) => item.variantGroupId === rootId)?.id, rootId);
      assert.equal((await guest.call("/catalog/bootstrap")).data.products.filter((item: { variantGroupId?: string }) => item.variantGroupId === rootId).length <= 1, true);
      const duplicate = await admin.call("/admin/products", "POST", { ...childBody, code: `${draft.code}-dup`, slug: `${draft.slug}-dup`, variantAttributes: [{ name: "kích thước", value: "800MM" }, { name: "Màu sắc", value: "BẠC" }] });
      assert.equal(duplicate.status, 409);
      const wrongOrder = await admin.call("/admin/products", "POST", { ...childBody, code: `${draft.code}-wrong`, slug: `${draft.slug}-wrong`, variantAttributes: [...childBody.variantAttributes].reverse() });
      assert.equal(wrongOrder.status, 400);
      const privateChild = await admin.call("/admin/products", "POST", { ...childBody, code: `${draft.code}-900`, slug: `${draft.slug}-900`, published: false, variantAttributes: [{ name: "Kích thước", value: "900mm" }, { name: "Màu sắc", value: "Bạc" }] });
      assert.equal(privateChild.status, 201);
      assert.equal((await guest.call(`/catalog/product/${childBody.slug}`)).data.variants.length, 2);
      assert.equal((await guest.call(`/catalog/product/${privateChild.data.id}`)).status, 404);
      const rootEdit = await admin.call(`/admin/products/${rootId}`, "PATCH", { ...rootBody, variantGroupId: rootId, revision: root.data.product.revision, variantAttributes: [{ name: "Chiều dài", value: "600mm" }, { name: "Màu sắc", value: "Bạc" }] });
      assert.equal(rootEdit.status, 400);
      for (const variantLabel of [123, "x".repeat(101)]) {
        const invalid = await admin.call(`/admin/products/${child.data.id}`, "PATCH", { ...childBody, variantLabel, revision: child.data.product.revision });
        assert.equal(invalid.status, 400);
      }
      const { variantLabel: _label, ...withoutLabel } = childBody;
      const preserved = await admin.call(`/admin/products/${child.data.id}`, "PATCH", { ...withoutLabel, revision: child.data.product.revision });
      assert.equal(preserved.status, 200);
      assert.equal(preserved.data.product.variantLabel, "Phải");
      const cleared = await admin.call(`/admin/products/${child.data.id}`, "PATCH", { ...withoutLabel, variantLabel: "  ", revision: preserved.data.product.revision });
      assert.equal(cleared.status, 200);
      assert.equal((await guest.call(`/catalog/product/${childBody.slug}`)).data.variantLabel, "");
      const groupRows = await sql.query(`SELECT id,revision FROM "${schema}".products WHERE data->>'variantGroupId'=$1 ORDER BY id`, [rootId]);
      const valuesById = new Map([
        [rootId, ["Bạc", "Trái", "600mm"]],
        [child.data.id, ["Đen", "Phải", "800mm"]],
        [privateChild.data.id, ["Bạc", "Phải", "900mm"]],
      ]);
      const names = ["Màu sắc", "Hướng", "Kích thước"];
      const setup = { products: groupRows.rows.map(row => ({ id: row.id, revision: row.revision, attributes: names.map((name, index) => ({ name, value: valuesById.get(row.id)![index] })) })) };
      const configure = (body: object) => admin.call(`/admin/products/${rootId}/variants`, "PATCH", body);
      assert.equal((await warehouse.call(`/admin/products/${rootId}/variants`, "PATCH", setup)).status, 403);
      assert.equal((await guest.call(`/admin/products/${rootId}/variants`, "PATCH", setup)).status, 401);
      assert.equal((await configure({ products: setup.products.slice(1) })).status, 409);
      assert.equal((await configure({ products: setup.products.map((row, index) => index === 0 ? { ...row, revision: row.revision + 1 } : row) })).status, 409);
      assert.equal((await configure({ products: setup.products.map((row, index) => index === 0 ? { ...row, attributes: [...row.attributes].reverse() } : row) })).status, 400);
      assert.equal((await configure({ products: setup.products.map(row => ({ ...row, attributes: setup.products[0].attributes })) })).status, 409);
      const beforeSetup = await sql.query(`SELECT id,revision,data FROM "${schema}".products WHERE data->>'variantGroupId'=$1 ORDER BY id`, [rootId]);
      assert.deepEqual(beforeSetup.rows.map(row => row.revision), groupRows.rows.map(row => row.revision));
      const configured = await configure(setup);
      assert.equal(configured.status, 200, JSON.stringify(configured.data));
      assert.equal(configured.data.products.length, 3);
      const configuredDetail = (await guest.call(`/catalog/product/${childBody.slug}`)).data;
      assert.deepEqual(configuredDetail.variantAttributes, names.map((name, index) => ({ name, value: valuesById.get(child.data.id)![index] })));
      assert.equal(configuredDetail.color, "Đen"); assert.equal(configuredDetail.size, "800mm");
      assert.equal(configuredDetail.variants.length, 2); assert.equal(configuredDetail.stock, 7); assert.equal(configuredDetail.price, 180000);
      assert.equal((await configure(setup)).status, 409);
      const afterSetup = await sql.query(`SELECT id,revision,data FROM "${schema}".products WHERE data->>'variantGroupId'=$1 ORDER BY id`, [rootId]);
      for (let index = 0; index < afterSetup.rows.length; index++) {
        const before = beforeSetup.rows[index], after = afterSetup.rows[index];
        assert.equal(after.revision, before.revision + 1);
        for (const field of ["code", "slug", "unit", "price", "gallery", "variantLabel"]) assert.deepEqual(after.data[field], before.data[field]);
      }
    });
    await t.test("A standalone SKU can initialize separate variant types", async () => {
      const attributes = [{ name: "Màu sắc", value: "Đen" }, { name: "Hướng", value: "Trái" }, { name: "Kích thước", value: "600mm" }];
      const configured = await admin.call(`/admin/products/${id}/variants`, "PATCH", { products: [{ id, revision, attributes }] });
      assert.equal(configured.status, 200, JSON.stringify(configured.data));
      assert.equal(configured.data.products[0].variantGroupId, id);
      assert.deepEqual(configured.data.products[0].variantAttributes, attributes);
      const child = await admin.call("/admin/products", "POST", { ...draft, code: `${draft.code}-right`, slug: `${draft.slug}-right`, variantGroupId: id, variantAttributes: attributes.map(attribute => attribute.name === "Hướng" ? { ...attribute, value: "Phải" } : attribute) });
      assert.equal(child.status, 201, JSON.stringify(child.data));
      assert.equal(child.data.product.variantGroupId, id);
      assert.equal((await sql.query(`SELECT "onHand" FROM "${schema}".inventory_balances WHERE "productId"=$1`, [id])).rows[0].onHand, 9);
    });
  } finally {
    if (child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
    await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sql.end();
    await rm(media, { recursive: true, force: true });
  }
});
