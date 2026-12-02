import { UserButton } from "@clerk/nextjs";
import type { Metadata } from "next";
import Link from "next/link";
import { Wordmark } from "@/components/ui";
import { trialDaysLeft } from "@/lib/domain/billing";
import { getBusiness } from "@/lib/server/business";
import { planFor, requireManager, withManager } from "@/lib/server/session";
import { KioskLock, NavLink } from "./forms";
import { MobileTabs } from "./mobile-nav";
import { billingLink, mainLinks, moreLinks } from "./nav-links";

export const metadata: Metadata = { title: "Manager · Metzey" };

export default async function ManageLayout({ children }: LayoutProps<"/manage">) {
  const manager = await requireManager();
  const [{ name }, { billing, access }] = await Promise.all([
    withManager(getBusiness, { anyPlan: true }),
    planFor(manager.businessId),
  ]);
  const daysLeft = trialDaysLeft(billing, new Date());
  const showBilling = access !== "exempt";
  const account = (
    <div className="flex items-center gap-2 text-xs text-ink/60">
      <UserButton />
      <span>Signed in</span>
    </div>
  );
  return (
    <div className="flex min-h-screen flex-col [--tabbar-h:calc(3.75rem+env(safe-area-inset-bottom))] md:flex-row md:[--tabbar-h:0px]">
      <header className="border-b border-ink/10 bg-white/80 px-4 py-2 md:hidden print:hidden">
        <Wordmark business={name} />
      </header>
      <nav className="hidden w-44 shrink-0 flex-col gap-1 border-r border-ink/10 bg-white/80 p-3 pt-8 md:flex print:hidden">
        <div className="mb-4">
          <Wordmark business={name} />
        </div>
        {[...mainLinks, ...moreLinks, ...(showBilling ? [billingLink] : [])].map(({ href, label, icon: Icon }) => (
          <NavLink key={href} href={href}>
            <Icon className="size-4" />
            {label}
          </NavLink>
        ))}
        <div className="mt-auto">{manager.via === "kiosk" ? <KioskLock /> : <div className="px-2">{account}</div>}</div>
      </nav>
      <MobileTabs showBilling={showBilling} account={manager.via === "kiosk" ? <KioskLock /> : account} />
      <main className="flex-1 px-4 py-6 pb-[calc(var(--tabbar-h)+1.5rem)] md:px-8 md:py-8 print:p-0">
        {access === "trial" && (
          <p className="mb-4 rounded-xl bg-porcelain-light px-4 py-2 text-sm print:hidden">
            Free trial: {daysLeft} {daysLeft === 1 ? "day" : "days"} left.{" "}
            <Link href="/manage/billing" className="font-semibold text-porcelain hover:underline">
              Billing
            </Link>
          </p>
        )}
        {children}
      </main>
    </div>
  );
}
