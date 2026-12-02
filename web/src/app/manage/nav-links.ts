import { CalendarDays, CreditCard, FileSpreadsheet, Package, Settings, Sun, Users, type LucideIcon } from "lucide-react";

export type NavItem = { href: string; label: string; icon: LucideIcon };

export const mainLinks: NavItem[] = [
  { href: "/manage", label: "Today", icon: Sun },
  { href: "/manage/schedule", label: "Schedule", icon: CalendarDays },
  { href: "/manage/timesheets", label: "Timesheets", icon: FileSpreadsheet },
  { href: "/manage/inventory", label: "Inventory", icon: Package },
];

export const moreLinks: NavItem[] = [
  { href: "/manage/team", label: "Team", icon: Users },
  { href: "/manage/settings", label: "Settings", icon: Settings },
];

export const billingLink: NavItem = { href: "/manage/billing", label: "Billing", icon: CreditCard };

export function isActive(pathname: string, href: string, exact = false) {
  return exact || href === "/manage" ? pathname === href : pathname.startsWith(href);
}
