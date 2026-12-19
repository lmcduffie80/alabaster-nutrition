import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MobileTabs } from "./mobile-nav";

const nav = vi.hoisted(() => ({ pathname: "/manage/schedule" }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname }));

describe("MobileTabs", () => {
  it("shows the four main tabs and marks the current one", () => {
    render(<MobileTabs showBilling={false} account={null} />);
    for (const label of ["Today", "Schedule", "Timesheets", "Inventory"]) {
      expect(screen.getByRole("link", { name: label })).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: "Schedule" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("link", { name: "Team" })).toBeNull();
  });

  it("opens More with the rest of the menu and closes when a link is tapped", () => {
    render(<MobileTabs showBilling account={<button type="button">Lock</button>} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("link", { name: "Team" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Billing" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lock" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Team" }));
    expect(screen.queryByRole("link", { name: "Team" })).toBeNull();
  });

  it("leaves Billing out when the business doesn't pay", () => {
    render(<MobileTabs showBilling={false} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("link", { name: "Billing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Lock" })).toBeNull();
  });
});
