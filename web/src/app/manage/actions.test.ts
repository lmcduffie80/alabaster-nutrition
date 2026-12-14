// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db";
import { openBusinessDatabase } from "@/test/businesses";
import { schema } from "@/db";
import { eq } from "drizzle-orm";

const state = vi.hoisted(() => ({
  db: null as unknown as Db,
  user: null as null | { email: string; verified?: boolean },
  cookies: new Map<string, string>(),
  read: (async () => {
    throw new Error("no reading set");
  }) as (pages: Uint8Array[]) => Promise<unknown>,
  kept: [] as string[],
  deleted: [] as string[],
  clerkUsers: [] as string[],
  invited: [] as { emailAddress: string; redirectUrl: string }[],
  inviteFails: false,
  delivered: [] as { name: string; email: string | null; noEmail: string | null; kind: string; shifts: unknown[] }[][],
}));

vi.mock("@/lib/server/notify", () => ({
  deliverLater: (notices: (typeof state.delivered)[number]) => void state.delivered.push(notices),
}));

vi.mock("@/db", async (original) => ({ ...(await original<typeof import("@/db")>()), getDb: async () => state.db }));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: state.user ? `user_${state.user.email}` : null }),
  clerkClient: async () => ({
    users: {
      deleteUser: async (id: string) => void state.deleted.push(id),
      getUserList: async ({ emailAddress }: { emailAddress: string[] }) => ({
        totalCount: emailAddress.filter((e) => state.clerkUsers.includes(e)).length,
      }),
    },
    invitations: {
      createInvitation: async (params: { emailAddress: string; redirectUrl: string }) => {
        if (state.inviteFails) throw new Error("Clerk is down");
        state.invited.push(params);
      },
    },
  }),
  currentUser: async () =>
    state.user && {
      firstName: "Lee",
      primaryEmailAddress: {
        emailAddress: state.user.email,
        verification: { status: state.user.verified === false ? "unverified" : "verified" },
      },
    },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (state.cookies.has(name) ? { name, value: state.cookies.get(name)! } : undefined),
    set: (name: string, value: string) => state.cookies.set(name, value),
    delete: (name: string) => state.cookies.delete(name),
  }),
  headers: async () => new Headers({ host: "app.example.com", "x-forwarded-proto": "https" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/server/invoice-reader", () => ({ readInvoice: (pages: Uint8Array[]) => state.read(pages) }));
vi.mock("@/lib/server/photo-store", () => ({
  storePhoto: async () => `invoices/${crypto.randomUUID()}.jpg`,
  keepPhotos: async (pathnames: string[]) => void state.kept.push(...pathnames),
  readPhoto: async () => null,
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && (error.message.startsWith("REDIRECT ") || error.message === "NOT_FOUND")) throw error;
  },
}));

const { addEmployeeAction, enrollKioskAction, setManagerPinAction } = await import("./actions");
const { unlockManager, enterEmployeePin, startCounting, enterCount, finishCounting } = await import("../kiosk/actions");
const inventory = await import("@/lib/server/inventory");

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeEach(async () => {
  process.env.MANAGER_EMAILS = "owner@example.com, Second.Manager@Example.com";
  state.db = await openBusinessDatabase();
  state.user = null;
  state.cookies.clear();
  state.kept = [];
  state.deleted = [];
  state.clerkUsers = [];
  state.invited = [];
  state.inviteFails = false;
  state.delivered = [];
});

const employees = () => state.db.select().from(schema.employee);

describe("manager actions", () => {
  it("refuse anyone who isn't signed in as the manager", async () => {
    await expect(addEmployeeAction(null, form({ displayName: "Ava", email: "" }))).rejects.toThrow("REDIRECT /");

    state.user = { email: "stranger@example.com" };
    await expect(addEmployeeAction(null, form({ displayName: "Ava", email: "" }))).rejects.toThrow("REDIRECT /");

    state.user = { email: "owner@example.com", verified: false };
    await expect(addEmployeeAction(null, form({ displayName: "Ava", email: "" }))).rejects.toThrow("REDIRECT /");
    expect(await employees()).toHaveLength(0);
  });

  it("refuse employees, even signed in", async () => {
    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com" }));
    state.user = { email: "ava@example.com" };
    await expect(addEmployeeAction(null, form({ displayName: "Mallory", email: "" }))).rejects.toThrow("REDIRECT /");
    expect((await employees()).map((e) => e.displayName).sort()).toEqual(["Ava", "Lee"]);
  });

  it("let the manager add an employee and show the new PIN once", async () => {
    state.user = { email: "OWNER@example.com" };
    const result = await addEmployeeAction(null, form({ displayName: "Ava", email: "" }));
    expect(result?.error).toBeUndefined();
    expect(result?.pin).toMatch(/^\d{4}$/);
    const [ava] = (await employees()).filter((e) => e.displayName === "Ava");
    expect(ava.pinDigest).not.toBe(result?.pin);
  });

  it("let every listed manager in", async () => {
    state.user = { email: "second.manager@example.com" };
    const result = await addEmployeeAction(null, form({ displayName: "Ava", email: "" }));
    expect(result?.error).toBeUndefined();
    const managers = (await employees()).filter((e) => e.role === "manager");
    expect(managers.map((e) => e.email)).toEqual(["second.manager@example.com"]);
  });

  it("reject malformed ids instead of erroring", async () => {
    state.user = { email: "owner@example.com" };
    const { setActiveAction } = await import("./actions");
    const result = await setActiveAction(null, form({ id: "not-a-uuid", active: "false" }));
    expect(result?.error).toMatch(/no longer exists/);
  });
});

describe("kiosk and manager PIN", () => {
  it("only work on an enrolled device, and the manager PIN can't enroll devices", async () => {
    expect(await enterEmployeePin("4821")).toEqual({ kind: "notKiosk" });

    state.user = { email: "owner@example.com" };
    await setManagerPinAction(null, form({ pin: "9036", confirm: "9036" }));
    await expect(enrollKioskAction(form({ label: "Counter iPad" }))).rejects.toThrow("REDIRECT /kiosk/ready");
    expect(state.cookies.has("alabaster_kiosk")).toBe(true);

    // Signed out at the counter: the manager PIN opens the tools...
    state.user = null;
    expect(await unlockManager("1357")).toEqual({ kind: "wrong" });
    expect(await unlockManager("9036")).toEqual({ kind: "manager" });
    const added = await addEmployeeAction(null, form({ displayName: "Maya", email: "" }));
    expect(added?.pin).toMatch(/^\d{4}$/);

    // ...but not account-only actions.
    await expect(enrollKioskAction(form({ label: "Another" }))).rejects.toThrow("REDIRECT /");
    await expect(setManagerPinAction(null, form({ pin: "2468", confirm: "2468" }))).rejects.toThrow("REDIRECT /");

    // A manager ticket copied to a browser without the kiosk cookie is useless.
    state.cookies.delete("alabaster_kiosk");
    await expect(addEmployeeAction(null, form({ displayName: "Eve", email: "" }))).rejects.toThrow("REDIRECT /");
  });
});

describe("inventory count on the kiosk", () => {
  async function setUpKioskWithItem() {
    state.user = { email: "owner@example.com" };
    await expect(enrollKioskAction(form({ label: "Counter iPad" }))).rejects.toThrow("REDIRECT /kiosk/ready");
    const added = await addEmployeeAction(null, form({ displayName: "Ava", email: "" }));
    const spotId = await inventory.addSpot(state.db, "Back room");
    const itemId = await inventory.addItem(state.db, {
      name: "Vanilla protein",
      type: "ingredient",
      unit: "tub",
      spotId,
      supplierId: "",
      supplierCode: "",
      packSize: "",
      reorderAt: "2",
      orderUpTo: "8",
      defaultUnitCost: "",
    });
    state.user = null;
    return { pin: added!.pin!, itemId };
  }

  it("needs the employee's PIN, then saves entries under their name", async () => {
    const { pin, itemId } = await setUpKioskWithItem();
    expect(await startCounting("0000")).toEqual({ kind: "wrong" });

    const started = await startCounting(pin);
    if (started.kind !== "counting") throw new Error(`expected counting, got ${started.kind}`);
    const { countId } = started.view;
    expect(started.view.lines.map((l) => l.name)).toEqual(["Vanilla protein"]);

    expect(await enterCount({ countId, itemId, quantity: "2.5" })).toEqual({ kind: "saved", quantity: 2.5 });
    expect(await enterCount({ countId, itemId, quantity: "-1" })).toMatchObject({ kind: "error" });
    expect((await inventory.getCount(state.db, countId))?.lines[0]).toMatchObject({ quantity: 2.5, enteredBy: "Ava" });

    expect(await finishCounting({ countId })).toEqual({ kind: "finished", skipped: 0 });
    expect(state.cookies.has("alabaster_kiosk_count")).toBe(false);
  });

  it("refuses entries without a count session, or off the enrolled kiosk", async () => {
    const { pin, itemId } = await setUpKioskWithItem();
    const started = await startCounting(pin);
    if (started.kind !== "counting") throw new Error("expected counting");
    const { countId } = started.view;

    const session = state.cookies.get("alabaster_kiosk_count")!;
    state.cookies.delete("alabaster_kiosk_count");
    expect(await enterCount({ countId, itemId, quantity: "3" })).toEqual({ kind: "expired" });

    state.cookies.set("alabaster_kiosk_count", session);
    state.cookies.delete("alabaster_kiosk");
    expect(await enterCount({ countId, itemId, quantity: "3" })).toEqual({ kind: "expired" });
    expect((await inventory.getCount(state.db, countId))?.lines[0].quantity).toBeNull();
  });

  it("New count opens one count for the iPad, from email sign-in or the manager PIN", async () => {
    const { sendCountAction } = await import("./inventory-actions");
    await setUpKioskWithItem();
    state.user = { email: "owner@example.com" };
    await setManagerPinAction(null, form({ pin: "9036", confirm: "9036" }));

    expect(await sendCountAction(null, form({}))).toMatchObject({ success: expect.stringContaining("Sent to the store iPad") });
    const first = await inventory.openCountId(state.db);
    expect(first).not.toBeNull();
    await sendCountAction(null, form({}));
    expect(await inventory.openCountId(state.db)).toBe(first);
    expect((await inventory.getCount(state.db, first!))?.lines.map((l) => [l.name, l.reorderAt, l.orderUpTo])).toEqual([["Vanilla protein", 2, 8]]);

    await inventory.cancelCount(state.db, first!, new Date());
    state.user = null;
    expect(await unlockManager("9036")).toEqual({ kind: "manager" });
    expect(await sendCountAction(null, form({}))).toMatchObject({ success: expect.any(String) });
    const second = await inventory.openCountId(state.db);
    expect(second).not.toBe(first);
    expect((await inventory.getCount(state.db, second!))?.startedBy).toBe("Lee");
  });
});

describe("inventory manager actions", () => {
  it("refuse employees and anyone signed out, and work for the manager", async () => {
    const { addSpotAction, addItemAction, cancelCountAction, fixCountLineAction } = await import("./inventory-actions");
    const { GET: exportReport } = await import("./inventory/reports/export/route");
    const { NextRequest } = await import("next/server");
    const report = () => exportReport(new NextRequest("http://localhost/manage/inventory/reports/export?report=stock"));
    expect((await report()).status).toBe(403);
    await expect(addSpotAction(null, form({ name: "Back room" }))).rejects.toThrow("REDIRECT /");

    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com" }));
    expect(await addSpotAction(null, form({ name: "Back room" }))).toMatchObject({ success: expect.any(String) });
    const [spot] = await inventory.listSpots(state.db);
    const item = { name: "Cups", type: "supply", unit: "sleeve", spotId: spot.id, supplierId: "", supplierCode: "", packSize: "", reorderAt: "1", orderUpTo: "4", defaultUnitCost: "" };
    expect((await addItemAction(null, form(item)))?.error).toBeUndefined();
    const stock = await report();
    expect(stock.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(await stock.text()).toContain("Cups,Supply,Back room");

    state.user = { email: "ava@example.com" };
    expect((await report()).status).toBe(403);
    await expect(fixCountLineAction(null, form({ countId: spot.id, itemId: spot.id, quantity: "1", reason: "Typo" }))).rejects.toThrow("REDIRECT /");
    await expect(addSpotAction(null, form({ name: "Fridge" }))).rejects.toThrow("REDIRECT /");
    await expect(addItemAction(null, form({ ...item, name: "Lids" }))).rejects.toThrow("REDIRECT /");
    await expect(cancelCountAction(null, form({ countId: spot.id }))).rejects.toThrow("REDIRECT /");
    expect((await inventory.listSpots(state.db)).map((s) => s.name)).toEqual(["Back room"]);
    expect((await inventory.listItems(state.db)).map((i) => i.name)).toEqual(["Cups"]);
  });

  it("record a delivery from the form and open it, but not for employees", async () => {
    const { recordDeliveryAction } = await import("./inventory-actions");
    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com" }));
    const spotId = await inventory.addSpot(state.db, "Back room");
    const supplierId = await inventory.addSupplier(state.db, { name: "Sysco", contact: "", notes: "" });
    const itemId = await inventory.addItem(state.db, {
      name: "Cups", type: "supply", unit: "sleeve", spotId, supplierId: "", supplierCode: "", packSize: "", reorderAt: "1", orderUpTo: "4", defaultUnitCost: "",
    });
    const fields = { supplierId, receivedOn: "2026-01-05", invoiceNumber: "A1", invoiceTotal: "", lines: JSON.stringify([{ itemId, quantity: "40", lineTotal: "62.00" }]) };

    expect(await recordDeliveryAction(null, form({ ...fields, lines: "not json" }))).toMatchObject({ error: "Add at least one item." });
    await expect(recordDeliveryAction(null, form(fields))).rejects.toThrow(/REDIRECT \/manage\/inventory\/deliveries\/[0-9a-f-]{36}/);

    state.user = { email: "ava@example.com" };
    await expect(recordDeliveryAction(null, form({ ...fields, invoiceNumber: "A2" }))).rejects.toThrow("REDIRECT /");
    expect((await inventory.listDeliveries(state.db)).map((d) => d.invoiceNumber)).toEqual(["A1"]);
  });
});

describe("scanning invoices", () => {
  const photo = (bytes = 10) => new File([new Uint8Array(bytes)], "page.jpg", { type: "image/jpeg" });
  const photos = (...files: File[]) => {
    const data = new FormData();
    for (const file of files) data.append("photo", file);
    return data;
  };

  async function setUp() {
    state.user = { email: "owner@example.com" };
    const spotId = await inventory.addSpot(state.db, "Back room");
    const supplierId = await inventory.addSupplier(state.db, { name: "Sysco", contact: "", notes: "" });
    const itemId = await inventory.addItem(state.db, {
      name: "Cups", type: "supply", unit: "sleeve", spotId, supplierId, supplierCode: "45", packSize: "20", reorderAt: "1", orderUpTo: "4", defaultUnitCost: "",
    });
    return { supplierId, itemId };
  }

  it("fill in the delivery from the photos, and keep the photos when it's saved", async () => {
    const { scanInvoiceAction } = await import("./inventory/deliveries/scan-actions");
    const { recordDeliveryAction } = await import("./inventory-actions");
    const { supplierId, itemId } = await setUp();
    state.read = async (pages) => {
      expect(pages).toHaveLength(2);
      return {
        supplierName: "SYSCO", invoiceNumber: "9", invoiceDate: "2026-01-05", invoiceTotal: 80,
        lines: [{ itemCode: "45", description: "CUP 16OZ", quantity: 2, invoiceUnit: "case", unitPrice: 40, lineTotal: 80 }],
      };
    };
    const result = await scanInvoiceAction(photos(photo(), photo()));
    if (result.kind !== "read") throw new Error(`expected read, got ${result.kind}`);
    expect(result.prefill).toMatchObject({ supplierId, invoiceNumber: "9", lines: [{ itemId, quantity: "40", lineTotal: "80" }] });
    expect(result.photoIds).toHaveLength(2);

    const fields = { supplierId, receivedOn: "2026-01-05", invoiceNumber: "9", invoiceTotal: "80", lines: JSON.stringify(result.prefill.lines), photoIds: JSON.stringify(result.photoIds) };
    await expect(recordDeliveryAction(null, form(fields))).rejects.toThrow(/REDIRECT \/manage\/inventory\/deliveries\//);
    const [saved] = await inventory.listDeliveries(state.db);
    expect(state.kept).toHaveLength(2);
    const attached = await state.db.select().from(schema.invoicePhoto);
    expect(attached.every((p) => p.deliveryId === saved.id)).toBe(true);
  });

  it("fall back to typing it in when the invoice can't be read, and stop after the daily limit", async () => {
    const { scanInvoiceAction } = await import("./inventory/deliveries/scan-actions");
    await setUp();
    state.read = async () => {
      throw new Error("model unavailable");
    };
    expect(await scanInvoiceAction(photos(photo()))).toMatchObject({ kind: "unreadable", photoIds: [expect.any(String)] });
    expect(await scanInvoiceAction(photos())).toMatchObject({ kind: "error", message: /Choose a photo/ });
    expect(await scanInvoiceAction(photos(new File(["x"], "a.png", { type: "image/png" })))).toMatchObject({ kind: "error" });
    expect(await scanInvoiceAction(photos(...Array.from({ length: 21 }, () => photo())))).toMatchObject({ kind: "error", message: /up to 20/ });

    await state.db.insert(schema.invoiceScan).values(Array.from({ length: 29 }, () => ({ actor: "owner", at: new Date(), ok: true })));
    expect(await scanInvoiceAction(photos(photo()))).toMatchObject({ kind: "error", message: /30 scans/ });
  });

  it("are for managers only", async () => {
    const { scanInvoiceAction, quickAddSupplierAction } = await import("./inventory/deliveries/scan-actions");
    await expect(scanInvoiceAction(photos(photo()))).rejects.toThrow("REDIRECT /");
    await expect(quickAddSupplierAction("US Foods")).rejects.toThrow("REDIRECT /");
    state.user = { email: "owner@example.com" };
    expect(await quickAddSupplierAction("US Foods")).toMatchObject({ ok: true, value: { name: "US Foods" } });
    expect(await quickAddSupplierAction("us foods")).toMatchObject({ ok: false, error: /already/ });
  });
});

const { asBusiness, withBusiness } = await import("@/db/tenant");
const { createBusiness } = await import("@/lib/server/system");

describe("more than one business", () => {
  const namesIn = (businessId: number) =>
    withBusiness(state.db, businessId, async (tx) => (await tx.select().from(schema.employee)).map((e) => e.displayName).sort());

  beforeEach(async () => {
    await asBusiness(state.db, null);
    await createBusiness(state.db, { id: 2, name: "Other Cafe" });
    await withBusiness(state.db, 2, (tx) =>
      tx.insert(schema.employee).values({ displayName: "Cam", email: "cam@example.com", role: "manager" }),
    );
  });

  it("a manager's changes land only in their own business", async () => {
    state.user = { email: "cam@example.com" };
    expect((await addEmployeeAction(null, form({ displayName: "Dee", email: "" })))?.error).toBeUndefined();
    expect(await namesIn(2)).toEqual(["Cam", "Dee"]);
    expect(await namesIn(1)).toEqual([]);
  });

  it("someone on two teams picks one, and can't pick a team they're not on", async () => {
    await withBusiness(state.db, 1, (tx) => tx.insert(schema.employee).values({ displayName: "Cam", email: "cam@example.com" }));
    state.user = { email: "cam@example.com" };
    await expect(addEmployeeAction(null, form({ displayName: "Dee", email: "" }))).rejects.toThrow("REDIRECT /choose-business");

    const { chooseBusinessAction } = await import("../choose-business/actions");
    await expect(chooseBusinessAction(form({ businessId: "3" }))).rejects.toThrow("Not a member");
    await expect(chooseBusinessAction(form({ businessId: "2" }))).rejects.toThrow("REDIRECT /");
    expect((await addEmployeeAction(null, form({ displayName: "Dee", email: "" })))?.error).toBeUndefined();
    expect(await namesIn(2)).toEqual(["Cam", "Dee"]);
    expect(await namesIn(1)).toEqual(["Cam"]);
  });

  it("once the trial ends, manager tools lead to Billing until the plan is paid", async () => {
    const setBilling = (values: Partial<typeof schema.business.$inferInsert>) =>
      state.db.update(schema.business).set(values).where(eq(schema.business.id, 2));
    state.user = { email: "cam@example.com" };
    await setBilling({ trialEndsAt: new Date(Date.now() - 60_000) });
    await expect(addEmployeeAction(null, form({ displayName: "Dee", email: "" }))).rejects.toThrow("REDIRECT /manage/billing");
    expect(await namesIn(2)).toEqual(["Cam"]);

    await setBilling({ planStatus: "active", planRenewsAt: new Date(Date.now() + 30 * 86_400_000) });
    expect((await addEmployeeAction(null, form({ displayName: "Dee", email: "" })))?.error).toBeUndefined();

    // Alabaster is never billed.
    await asBusiness(state.db, null);
    await state.db.update(schema.business).set({ trialEndsAt: new Date(0) }).where(eq(schema.business.id, 1));
    state.user = { email: "owner@example.com" };
    expect((await addEmployeeAction(null, form({ displayName: "Eli", email: "" })))?.error).toBeUndefined();
  });
});

describe("starting a business without an invite", () => {
  beforeEach(async () => {
    await asBusiness(state.db, null);
  });

  it("anyone with a verified email gets a business on a free trial", async () => {
    const { startBusinessAction } = await import("../start/actions");
    state.user = { email: "fresh@shop.com" };
    await expect(startBusinessAction(null, form({ name: "Bean Bar", timeZone: "America/Denver" }))).rejects.toThrow("REDIRECT /manage");
    const bar = (await state.db.select().from(schema.business)).find((b) => b.name === "Bean Bar")!;
    expect(bar.billingExempt).toBe(false);
    expect(bar.trialEndsAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect((await addEmployeeAction(null, form({ displayName: "Dee", email: "" })))?.error).toBeUndefined();

    state.user = { email: "unverified@shop.com", verified: false };
    await expect(startBusinessAction(null, form({ name: "Nope", timeZone: "America/Denver" }))).rejects.toThrow("REDIRECT /");
  });
});

const { createInviteAction } = await import("../platform/invites/actions");
const { startBusinessAction } = await import("../start/actions");

describe("invite sign-up", () => {

  beforeEach(async () => {
    process.env.PLATFORM_OWNER_EMAILS = "owner@example.com";
    await asBusiness(state.db, null);
  });

  it("only the platform owner can create invites", async () => {
    await expect(createInviteAction(null, form({ email: "new@shop.com" }))).rejects.toThrow(
      "REDIRECT /sign-in?redirect_url=%2Fplatform%2Finvites",
    );
    state.user = { email: "ava@example.com" };
    await expect(createInviteAction(null, form({ email: "new@shop.com" }))).rejects.toThrow("NOT_FOUND");
    state.user = { email: "owner@example.com", verified: false };
    await expect(createInviteAction(null, form({ email: "new@shop.com" }))).rejects.toThrow("NOT_FOUND");
  });

  it("the invited person creates their business and lands in it", async () => {
    state.user = { email: "owner@example.com" };
    const created = await createInviteAction(null, form({ email: "new@shop.com" }));
    expect(created?.token).toBeTruthy();

    state.user = { email: "new@shop.com" };
    await expect(
      startBusinessAction(null, form({ invite: created!.token!, name: "Corner Cafe", timeZone: "America/Chicago" })),
    ).rejects.toThrow("REDIRECT /manage");
    expect((await addEmployeeAction(null, form({ displayName: "Dee", email: "" })))?.error).toBeUndefined();

    const cafe = (await state.db.select().from(schema.business)).find((b) => b.name === "Corner Cafe")!;
    const names = await withBusiness(state.db, cafe.id, async (tx) => (await tx.select().from(schema.employee)).map((e) => e.displayName).sort());
    expect(names).toEqual(["Dee", "Lee"]);

    expect(await startBusinessAction(null, form({ invite: created!.token!, name: "Again", timeZone: "America/Chicago" }))).toMatchObject({
      error: expect.stringContaining("already been used"),
    });
  });
});

const { deleteAccountAction } = await import("../account/actions");

describe("account deletion", () => {
  const emailsIn = (businessId: number) =>
    withBusiness(state.db, businessId, async (tx) => (await tx.select().from(schema.employee)).map((e) => [e.displayName, e.email]));

  beforeEach(async () => {
    process.env.MANAGER_EMAILS = "";
    await asBusiness(state.db, null);
    await withBusiness(state.db, 1, (tx) =>
      tx.insert(schema.employee).values([
        { displayName: "Lee", email: "owner@example.com", role: "manager" },
        { displayName: "Ava", email: "ava@example.com" },
      ]),
    );
    await createBusiness(state.db, { id: 2, name: "Other Cafe" });
    await withBusiness(state.db, 2, (tx) =>
      tx.insert(schema.employee).values({ displayName: "Ava", email: "ava@example.com", role: "manager" }),
    );
  });

  it("needs a typed confirmation and a signed-in person", async () => {
    await expect(deleteAccountAction(null, form({ confirm: "DELETE" }))).rejects.toThrow("REDIRECT /sign-in");
    state.user = { email: "ava@example.com" };
    expect(await deleteAccountAction(null, form({ confirm: "yes" }))).toMatchObject({ error: /Type DELETE/ });
    expect(state.deleted).toEqual([]);
  });

  it("a business's only manager can't delete their account", async () => {
    state.user = { email: "owner@example.com" };
    expect(await deleteAccountAction(null, form({ confirm: "delete" }))).toMatchObject({
      error: expect.stringContaining("only manager of Alabaster Nutrition"),
    });
    expect(state.deleted).toEqual([]);
    expect(await emailsIn(1)).toContainEqual(["Lee", "owner@example.com"]);
  });

  it("deletes the login and unlinks the email everywhere, keeping the team rows", async () => {
    await withBusiness(state.db, 2, (tx) =>
      tx.insert(schema.employee).values({ displayName: "Cam", email: "cam@example.com", role: "manager" }),
    );
    state.user = { email: "ava@example.com" };
    await expect(deleteAccountAction(null, form({ confirm: "DELETE" }))).rejects.toThrow("REDIRECT /sign-in?reason=deleted");
    expect(state.deleted).toEqual(["user_ava@example.com"]);
    expect(await emailsIn(1)).toContainEqual(["Ava", null]);
    expect(await emailsIn(2)).toContainEqual(["Ava", null]);
    expect(await emailsIn(2)).toContainEqual(["Cam", "cam@example.com"]);
  });
});

const { inviteEmployeeAction, inviteTeamAction } = await import("./actions");
const { getMyPinAction } = await import("../schedule/actions");

describe("email invites and self-serve PINs", () => {
  const ava = async () => (await employees()).find((e) => e.displayName === "Ava")!;

  it("adds the person without a PIN and emails a sign-up invite", async () => {
    state.user = { email: "owner@example.com" };
    const result = await addEmployeeAction(null, form({ displayName: "Ava", email: "Ava@Example.com", mode: "invite" }));
    expect(result).toMatchObject({ success: expect.stringContaining("Invite emailed to ava@example.com") });
    expect(result?.pin).toBeUndefined();
    expect(state.invited).toEqual([
      expect.objectContaining({ emailAddress: "ava@example.com", redirectUrl: "https://app.example.com/sign-up" }),
    ]);
    expect((await ava()).pinDigest).toBeNull();
  });

  it("needs an email to invite, and adds nobody when the email can't be sent", async () => {
    state.user = { email: "owner@example.com" };
    expect(await addEmployeeAction(null, form({ displayName: "Ava", email: "", mode: "invite" }))).toMatchObject({
      error: expect.stringContaining("email"),
    });
    state.inviteFails = true;
    expect(
      await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com", mode: "invite" })),
    ).toMatchObject({ error: expect.stringContaining("Couldn't send") });
    expect(await ava()).toBeUndefined();
  });

  it("doesn't invite someone who already has a login", async () => {
    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com" }));
    state.clerkUsers = ["ava@example.com"];
    const result = await inviteEmployeeAction(null, form({ id: (await ava()).id }));
    expect(result).toMatchObject({ success: expect.stringContaining("already has a Metzey login") });
    expect(state.invited).toEqual([]);
  });

  it("invites the whole team at once and says who was skipped", async () => {
    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com" }));
    await addEmployeeAction(null, form({ displayName: "Sara", email: "sara@example.com" }));
    await addEmployeeAction(null, form({ displayName: "Kim", email: "" }));
    state.clerkUsers = ["ava@example.com"];

    const result = await inviteTeamAction(null, form({}));
    expect(result?.success).toBe("Invited: Sara. Already signed up: Ava. No email on file: Kim. Add one in their card below.");
    expect(state.invited.map((i) => i.emailAddress)).toEqual(["sara@example.com"]);

    state.inviteFails = true;
    expect((await inviteTeamAction(null, form({})))?.success).toBe(
      "No one new to invite. Already signed up: Ava. No email on file: Kim. Add one in their card below. Couldn't send to Sara. Try again in a minute.",
    );
  });

  it("lets only the signed-in employee get their own PIN, and a new one replaces the old", async () => {
    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com", mode: "invite" }));

    state.user = null;
    await expect(getMyPinAction()).rejects.toThrow("REDIRECT /");
    state.user = { email: "stranger@example.com" };
    await expect(getMyPinAction()).rejects.toThrow("REDIRECT /");
    expect((await ava()).pinDigest).toBeNull();

    state.user = { email: "ava@example.com" };
    const first = await getMyPinAction();
    expect(first?.pin).toMatch(/^\d{4}$/);
    const second = await getMyPinAction();
    expect(second?.pin).toMatch(/^\d{4}$/);
    const digest = (await ava()).pinDigest;
    expect(digest).not.toBeNull();
    expect(digest).not.toBe(second?.pin);
    expect((await employees()).filter((e) => e.pinDigest === digest)).toHaveLength(1);
  });
});

const { addShiftAction, deleteEmployeeAction, deleteShiftAction, notifyScheduleChangesAction, publishAction, resendScheduleAction, setActiveAction } =
  await import("./actions");
const { setNotifyEmailAction } = await import("../schedule/actions");

describe("schedule notices", () => {
  const week = "2026-11-16";
  const idOf = async (name: string) => (await employees()).find((e) => e.displayName === name)!.id;
  const shift = async (name: string, date: string, start = "09:00", end = "13:00") =>
    expect(await addShiftAction(null, form({ employeeId: await idOf(name), date, start, end, position: "" }))).not.toHaveProperty("error");
  const told = (batch: (typeof state.delivered)[number]) => batch.map((n) => [n.name, n.email]).sort();

  beforeEach(async () => {
    state.user = { email: "owner@example.com" };
    await addEmployeeAction(null, form({ displayName: "Ava", email: "ava@example.com" }));
    await addEmployeeAction(null, form({ displayName: "Sam", email: "sam@example.com" }));
    await addEmployeeAction(null, form({ displayName: "Kim", email: "" }));
  });

  it("tells everyone scheduled when a week is published, then only the people a later edit affects", async () => {
    await shift("Ava", "2026-11-17");
    await shift("Sam", "2026-11-18");
    await shift("Kim", "2026-11-18");
    const published = await publishAction(null, form({ weekStart: week, publish: "true" }));
    expect(published?.success).toContain("2 people were notified");
    expect(told(state.delivered[0])).toEqual([["Ava", "ava@example.com"], ["Kim", null], ["Sam", "sam@example.com"]]);
    expect(state.delivered[0].find((n) => n.name === "Ava")?.shifts).toEqual([
      { weekday: "Tue", date: "Nov 17", time: "9:00 AM – 1:00 PM", position: "", calledIn: false, minutes: 240 },
    ]);

    expect(await notifyScheduleChangesAction(null, form({ weekStart: week }))).toMatchObject({ success: expect.stringContaining("No one") });
    expect(state.delivered).toHaveLength(1);

    await shift("Ava", "2026-11-19");
    const [samShift] = await state.db.select().from(schema.shift).where(eq(schema.shift.employeeId, await idOf("Sam")));
    await deleteShiftAction(null, form({ id: samShift.id }));
    const notice = await notifyScheduleChangesAction(null, form({ weekStart: week }));
    expect(notice?.success).toContain("Told");
    expect(told(state.delivered[1])).toEqual([["Ava", "ava@example.com"], ["Sam", "sam@example.com"]]);
    expect(state.delivered[1].every((n) => n.kind === "changed")).toBe(true);
    expect(state.delivered[1].find((n) => n.name === "Sam")?.shifts).toEqual([]);
  });

  it("respects an employee turning schedule emails off", async () => {
    await shift("Ava", "2026-11-17");
    state.user = { email: "ava@example.com" };
    const off = new FormData();
    off.set("on", "false");
    await setNotifyEmailAction(off);
    state.user = { email: "owner@example.com" };
    await publishAction(null, form({ weekStart: week, publish: "true" }));
    expect(told(state.delivered[0])).toEqual([["Ava", null]]);
  });

  it("re-sends the week to everyone scheduled and names who it can't email", async () => {
    await shift("Ava", "2026-11-17");
    await shift("Sam", "2026-11-18");
    await shift("Kim", "2026-11-18");
    await addEmployeeAction(null, form({ displayName: "Cayden", email: "cayden@example.com" }));
    state.user = { email: "sam@example.com" };
    const off = new FormData();
    off.set("on", "false");
    await setNotifyEmailAction(off);
    state.user = { email: "owner@example.com" };
    await publishAction(null, form({ weekStart: week, publish: "true" }));

    const resent = await resendScheduleAction(null, form({ weekStart: week }));
    expect(resent?.success).toBe(
      "Emailed this week's schedule to 1 person. Not emailed: Sam (turned schedule emails off), Kim (no email on file). Not on this week's schedule: Cayden.",
    );
    expect(state.delivered[1].map((n) => [n.name, n.kind, n.noEmail])).toEqual([
      ["Ava", "published", null],
      ["Sam", "published", "turnedOff"],
      ["Kim", "published", "missing"],
    ]);
  });

  it("says so when no one is scheduled to re-send to", async () => {
    await publishAction(null, form({ weekStart: week, publish: "true" }));
    expect(state.delivered).toEqual([[]]);
    expect(await resendScheduleAction(null, form({ weekStart: week }))).toMatchObject({ success: "No one is scheduled this week yet." });
    expect(state.delivered).toEqual([[]]);
  });

  it("deletes someone who never worked, and hides someone who did but keeps their shifts", async () => {
    await shift("Ava", "2026-11-17");
    const kim = await idOf("Kim");
    const ava = await idOf("Ava");

    expect(await deleteEmployeeAction(null, form({ id: kim }))).toMatchObject({ success: "Kim deleted." });
    expect((await employees()).some((e) => e.id === kim)).toBe(false);

    expect(await deleteEmployeeAction(null, form({ id: ava }))).toMatchObject({ success: expect.stringContaining("Ava removed from the team") });
    const kept = (await employees()).find((e) => e.id === ava)!;
    expect(kept).toMatchObject({ active: false, email: null, pinDigest: null });
    expect(kept.removedAt).not.toBeNull();
    expect(await state.db.select().from(schema.shift).where(eq(schema.shift.employeeId, ava))).toHaveLength(1);
    expect(await setActiveAction(null, form({ id: ava, active: "true" }))).toMatchObject({ error: expect.stringContaining("deleted") });
    expect(await deleteEmployeeAction(null, form({ id: ava }))).toMatchObject({ error: "That employee no longer exists." });

    const owner = (await employees()).find((e) => e.role === "manager");
    if (owner) expect(await deleteEmployeeAction(null, form({ id: owner.id }))).toMatchObject({ error: "The manager can't be deleted." });
  });

  it("won't notify about a week that isn't published", async () => {
    await shift("Ava", "2026-11-17");
    expect(await notifyScheduleChangesAction(null, form({ weekStart: week }))).toMatchObject({ error: "Publish the week first." });
    expect(state.delivered).toEqual([]);
  });
});
