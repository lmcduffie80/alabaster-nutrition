import type { Metadata } from "next";
import Link from "next/link";
import { AccountMenu } from "@/components/account-menu";
import { Wordmark } from "@/components/ui";
import { trialDaysLeft } from "@/lib/domain/billing";
import { getBusiness } from "@/lib/server/business";
import { platformOwnerEmails } from "@/lib/server/invites";
import { planFor, requireManager, withManager } from "@/lib/server/session";
import { normalizeEmail } from "@/lib/server/team";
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
  const kiosk = manager.via === "kiosk";
  const account = kiosk ? null : <AccountMenu platform={platformOwnerEmails().has(normalizeEmail(manager.actor))} />;
  return (
    <div className="flex min-h-screen flex-col [--tabbar-h:calc(3.75rem+env(safe-area-inset-bottom))] md:flex-row md:[--tabbar-h:0px]">
      <header className="flex items-center justify-between gap-3 border-b border-ink/10 bg-white/80 px-4 py-2 md:hidden print:hidden">
        <Wordmark business={name} />
        {account}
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
        {kiosk && (
          <div className="mt-auto">
            <KioskLock />
          </div>
        )}
      </nav>
      <MobileTabs showBilling={showBilling} account={kiosk ? <KioskLock /> : null} />
      <main className="flex-1 px-4 py-6 pb-[calc(var(--tabbar-h)+1.5rem)] md:px-8 md:py-6 print:p-0">
        {account && <div className="mb-2 hidden justify-end md:flex print:hidden">{account}</div>}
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
