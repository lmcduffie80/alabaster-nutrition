"use client";

import { UserButton } from "@clerk/nextjs";
import { LayoutDashboard, Store } from "lucide-react";

/** The signed-in person's avatar menu, with shortcuts between the manager screens and the platform pages. */
export function AccountMenu({ platform = false, manage = false }: { platform?: boolean; manage?: boolean }) {
  return (
    <UserButton>
      <UserButton.MenuItems>
        {platform && <UserButton.Link label="Platform" labelIcon={<LayoutDashboard className="size-4" />} href="/platform" />}
        {manage && <UserButton.Link label="Manager screens" labelIcon={<Store className="size-4" />} href="/manage" />}
      </UserButton.MenuItems>
    </UserButton>
  );
}
