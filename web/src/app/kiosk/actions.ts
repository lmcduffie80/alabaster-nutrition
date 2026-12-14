"use server";

import { z } from "zod";
import type { Db } from "@/db";
import { parseQuantity } from "@/lib/domain/inventory";
import { punchKinds, punchVerb } from "@/lib/domain/punches";
import { formatTime } from "@/lib/domain/time";
import { getBusiness } from "@/lib/server/business";
import { UserError } from "@/lib/server/errors";
import {
  addItemToCount,
  enterCountLine,
  finishCount,
  getCount,
  setCountLineNoOrder,
  startOrContinueCount,
  type CountLineView,
} from "@/lib/server/inventory";
import { checkKioskPin, type PinCheck } from "@/lib/server/kiosk";
import { alertLowStock } from "@/lib/server/low-stock";
import { siteOrigin } from "@/lib/server/origin";
import { kioskEmployeeView, type KioskEmployeeView } from "@/lib/server/kiosk-view";
import { recordKioskPunch } from "@/lib/server/punches";
import {
  currentKiosk,
  endCountSession,
  endKioskManagerSession,
  getCountSession,
  startCountSession,
  startKioskManagerSession,
  withKiosk,
} from "@/lib/server/session";

export type PinResult =
  | { kind: "employee"; view: KioskEmployeeView }
  | { kind: "wrong" }
  | { kind: "locked"; secondsLeft: number }
  | { kind: "notKiosk" };

function lockedResult(check: Extract<PinCheck, { kind: "locked" }>, now: Date): PinResult {
  return { kind: "locked", secondsLeft: Math.max(1, Math.ceil((check.lockedUntil.getTime() - now.getTime()) / 1000)) };
}

const pinSchema = z.string().regex(/^\d{4}$/);

export async function enterEmployeePin(pin: string): Promise<PinResult> {
  const kiosk = await currentKiosk();
  if (!kiosk) return { kind: "notKiosk" };
  return withKiosk(kiosk, async (db): Promise<PinResult> => {
    const now = new Date();
    const check = await checkKioskPin(db, { kioskId: kiosk.id, pin: pinSchema.safeParse(pin).data ?? "", expect: "employee", now });
    if (check.kind === "locked") return lockedResult(check, now);
    if (check.kind !== "employee") return { kind: "wrong" };
    return { kind: "employee", view: await kioskEmployeeView(db, { id: check.employeeId, displayName: check.displayName }, now) };
  });
}

export type PunchResult = { kind: "done"; message: string } | { kind: "error"; message: string } | PinResult;

const punchSchema = z.object({ pin: pinSchema, kind: z.enum(punchKinds), requestId: z.uuid() });

/** The PIN is sent again so a punch can't be made for someone without it. */
export async function punch(input: { pin: string; kind: string; requestId: string }): Promise<PunchResult> {
  const kiosk = await currentKiosk();
  if (!kiosk) return { kind: "notKiosk" };
  const parsed = punchSchema.safeParse(input);
  if (!parsed.success) return { kind: "error", message: "Something went wrong. Try again." };
  try {
    return await withKiosk(kiosk, async (db): Promise<PunchResult> => {
      const now = new Date();
      const check = await checkKioskPin(db, { kioskId: kiosk.id, pin: parsed.data.pin, expect: "employee", now });
      if (check.kind === "locked") return lockedResult(check, now);
      if (check.kind !== "employee") return { kind: "wrong" };
      const recorded = await recordKioskPunch(db, {
        employeeId: check.employeeId,
        kind: parsed.data.kind,
        requestId: parsed.data.requestId,
        kioskDeviceId: kiosk.id,
        now,
      });
      const { timeZone } = await getBusiness(db);
      return { kind: "done", message: `${punchVerb[recorded.kind]} at ${formatTime(recorded.at, timeZone)}` };
    });
  } catch (error) {
    if (error instanceof UserError) return { kind: "error", message: error.message };
    throw error;
  }
}

export async function unlockManager(pin: string): Promise<PinResult | { kind: "manager" }> {
  const kiosk = await currentKiosk();
  if (!kiosk) return { kind: "notKiosk" };
  const now = new Date();
  const check = await withKiosk(kiosk, (db) =>
    checkKioskPin(db, { kioskId: kiosk.id, pin: pinSchema.safeParse(pin).data ?? "", expect: "manager", now }),
  );
  if (check.kind === "locked") return lockedResult(check, now);
  if (check.kind !== "manager") return { kind: "wrong" };
  await startKioskManagerSession(kiosk.id, now);
  return { kind: "manager" };
}

export async function lockManager() {
  await endKioskManagerSession();
}

// Inventory count

export type CountScreenView = {
  countId: string;
  lines: Pick<
    CountLineView,
    "itemId" | "name" | "unit" | "spotName" | "reorderAt" | "orderUpTo" | "lastCounted" | "quantity" | "noOrder" | "enteredBy"
  >[];
};

export type CountResult =
  | { kind: "counting"; view: CountScreenView }
  | { kind: "saved"; quantity: number | null }
  | { kind: "noOrderSaved"; noOrder: boolean }
  | { kind: "added"; view: CountScreenView; message: string }
  | { kind: "finished"; skipped: number }
  | { kind: "expired" }
  | { kind: "error"; message: string }
  | PinResult;

async function countScreenView(db: Db, countId: string): Promise<CountScreenView> {
  const count = await getCount(db, countId);
  return {
    countId,
    lines: (count?.lines ?? []).map(({ itemId, name, unit, spotName, reorderAt, orderUpTo, lastCounted, quantity, noOrder, enteredBy }) => ({
      itemId,
      name,
      unit,
      spotName,
      reorderAt,
      orderUpTo,
      lastCounted,
      quantity,
      noOrder,
      enteredBy,
    })),
  };
}

async function asCountResult(work: () => Promise<CountResult>): Promise<CountResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof UserError) return { kind: "error", message: error.message };
    throw error;
  }
}

/** The PIN is checked once; a short count session then covers each entry. */
export async function startCounting(pin: string): Promise<CountResult> {
  const kiosk = await currentKiosk();
  if (!kiosk) return { kind: "notKiosk" };
  const now = new Date();
  const check = await withKiosk(kiosk, (db) =>
    checkKioskPin(db, { kioskId: kiosk.id, pin: pinSchema.safeParse(pin).data ?? "", expect: "employee", now }),
  );
  if (check.kind === "locked") return lockedResult(check, now);
  if (check.kind !== "employee") return { kind: "wrong" };
  return asCountResult(() =>
    withKiosk(kiosk, async (db) => {
      const countId = await startOrContinueCount(db, { employeeId: check.employeeId, now });
      await startCountSession(kiosk.id, check.employeeId, now);
      return { kind: "counting", view: await countScreenView(db, countId) };
    }),
  );
}

const entrySchema = z.object({ countId: z.uuid(), itemId: z.uuid(), quantity: z.string().max(20) });

export async function enterCount(input: { countId: string; itemId: string; quantity: string }): Promise<CountResult> {
  const session = await getCountSession();
  if (!session) return { kind: "expired" };
  const parsed = entrySchema.safeParse(input);
  if (!parsed.success) return { kind: "error", message: "Something went wrong. Try again." };
  let quantity: number | null;
  try {
    quantity = parseQuantity(parsed.data.quantity);
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  return asCountResult(async () => {
    const now = new Date();
    await withKiosk(session.kiosk, (db) => enterCountLine(db, { ...parsed.data, quantity, employeeId: session.employeeId, now }));
    await startCountSession(session.kiosk.id, session.employeeId, now);
    return { kind: "saved", quantity };
  });
}

const noOrderSchema = z.object({ countId: z.uuid(), itemId: z.uuid(), noOrder: z.boolean() });

export async function markNoOrder(input: { countId: string; itemId: string; noOrder: boolean }): Promise<CountResult> {
  const session = await getCountSession();
  if (!session) return { kind: "expired" };
  const parsed = noOrderSchema.safeParse(input);
  if (!parsed.success) return { kind: "error", message: "Something went wrong. Try again." };
  return asCountResult(async () => {
    await withKiosk(session.kiosk, (db) => setCountLineNoOrder(db, parsed.data));
    await startCountSession(session.kiosk.id, session.employeeId, new Date());
    return { kind: "noOrderSaved", noOrder: parsed.data.noOrder };
  });
}

const newItemSchema = z.object({
  countId: z.uuid(),
  code: z.string().max(40),
  name: z.string().max(80),
  unit: z.string().max(40),
  quantity: z.string().max(20),
});

export async function addCountItem(input: z.input<typeof newItemSchema>): Promise<CountResult> {
  const session = await getCountSession();
  if (!session) return { kind: "expired" };
  const parsed = newItemSchema.safeParse(input);
  if (!parsed.success) return { kind: "error", message: "Something went wrong. Try again." };
  return asCountResult(async () => {
    const now = new Date();
    return withKiosk(session.kiosk, async (db) => {
      const { name, added } = await addItemToCount(db, { ...parsed.data, employeeId: session.employeeId, now });
      await startCountSession(session.kiosk.id, session.employeeId, now);
      return {
        kind: "added",
        view: await countScreenView(db, parsed.data.countId),
        message: added ? `${name} added as a new item.` : `${name} added to this count.`,
      };
    });
  });
}

export async function finishCounting(input: { countId: string }): Promise<CountResult> {
  const session = await getCountSession();
  if (!session) return { kind: "expired" };
  if (!z.uuid().safeParse(input.countId).success) return { kind: "error", message: "This count is no longer open." };
  return asCountResult(async () => {
    const origin = await siteOrigin();
    const { skipped } = await withKiosk(session.kiosk, async (db) => {
      const result = await finishCount(db, { countId: input.countId, employeeId: session.employeeId, now: new Date() });
      await alertLowStock(db, { employeeId: session.employeeId, origin });
      return result;
    });
    await endCountSession();
    return { kind: "finished", skipped };
  });
}

export async function stopCounting() {
  await endCountSession();
}
