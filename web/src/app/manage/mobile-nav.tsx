"use client";

import { Ellipsis, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { billingLink, isActive, mainLinks, moreLinks } from "./nav-links";

/** The phone menu: four main tabs along the bottom, everything else under More (plus Lock on the store kiosk). */
export function MobileTabs({ showBilling, account }: { showBilling: boolean; account?: ReactNode }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const more = showBilling ? [...moreLinks, billingLink] : moreLinks;
  const moreActive = more.some(({ href }) => isActive(pathname, href));
  const close = () => setOpen(false);

  const tab = (active: boolean) =>
    `flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
      active ? "text-porcelain" : "text-ink/60"
    }`;

  return (
    <div className="md:hidden print:hidden">
      {open && (
        <>
          <button type="button" aria-label="Close menu" onClick={close} className="fixed inset-0 z-40 bg-ink/30" />
          <div
            id="more-menu"
            className="fixed inset-x-0 bottom-[var(--tabbar-h)] z-50 space-y-1 rounded-t-2xl border-t border-ink/10 bg-white p-3 shadow-xl"
          >
            {more.map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                href={href}
                onClick={close}
                className={`flex items-center gap-3 rounded-lg px-3 py-3 text-base font-medium ${
                  isActive(pathname, href) ? "bg-porcelain-light text-porcelain" : "text-ink/80 active:bg-ink/5"
                }`}
              >
                <Icon className="size-5" />
                {label}
              </Link>
            ))}
            {account && <div className="border-t border-ink/10 px-3 pt-3">{account}</div>}
          </div>
        </>
      )}
      <nav className="fixed inset-x-0 bottom-0 z-50 flex h-[var(--tabbar-h)] border-t border-ink/10 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur">
        {mainLinks.map(({ href, label, icon: Icon }) => {
          const active = !open && isActive(pathname, href);
          return (
            <Link key={href} href={href} onClick={close} aria-current={active ? "page" : undefined} className={tab(active)}>
              <Icon className="size-6" />
              {label}
            </Link>
          );
        })}
        <button
          type="button"
          aria-expanded={open}
          aria-controls="more-menu"
          onClick={() => setOpen(!open)}
          className={tab(open || moreActive)}
        >
          {open ? <X className="size-6" /> : <Ellipsis className="size-6" />}
          More
        </button>
      </nav>
    </div>
  );
}
