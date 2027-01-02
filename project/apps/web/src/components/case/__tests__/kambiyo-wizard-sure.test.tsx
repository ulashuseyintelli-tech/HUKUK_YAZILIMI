/** S46 (owner 31.12.2026): kambiyo haczinde ödeme süresi 10, itiraz ve şikâyet süresi 5 gündür (İİK m. 168); sihirbaz ikisini karıştırmaz. */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { KambiyoWizard } from "../KambiyoWizard";

afterEach(cleanup);

it.each(["Bono", "Poliçe", "Çek"])("%s: ekranda ve sonuç uyarısında ödeme 10, itiraz 5 gün yazar", (senet) => {
  const onComplete = vi.fn();
  const { container } = render(<KambiyoWizard onComplete={onComplete} onSkip={() => undefined} />);
  expect(container.textContent).not.toMatch(/5 gün(lük)? ödeme/);
  expect(container.textContent).toMatch(/Ödeme süresi 10 gün, itiraz ve şikâyet süresi 5 gündür/);
  fireEvent.click(screen.getAllByRole("button").find((b) => b.textContent?.includes(senet))!);
  expect(container.textContent).not.toMatch(/5 gün(lük)? ödeme/);
  fireEvent.click(screen.getByText("Haciz Yoluyla Takip"));
  expect(onComplete.mock.calls[0][0].warnings).toContain("Ödeme süresi 10 gün, itiraz ve şikâyet süresi 5 gündür (İİK m. 168)");
});
