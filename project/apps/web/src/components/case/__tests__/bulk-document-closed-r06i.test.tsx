import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import { BulkDocumentGenerator } from "../bulk-document-generator";

/** Toplu belge ucu sunucuda yoktur: pencere nedeni ve yolu söyler, hiçbir istek göndermez. */
describe("toplu belge penceresi", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("belge üretiyormuş gibi davranmaz: nedeni yazar, istek göndermez, kapanır", () => {
    const post = vi.spyOn(api, "post");
    const get = vi.spyOn(api, "get");
    const onClose = vi.fn();
    render(<BulkDocumentGenerator selectedCaseIds={["d1", "d2"]} isOpen onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: /Toplu Belge Oluştur\s*\(2 dosya seçili\)/ })).toBeTruthy();
    expect(screen.getByText("Toplu belge oluşturma şu anda kullanılamıyor.")).toBeTruthy();
    expect(screen.getByText(/Belgeyi ilgili dosyanın sayfasından alın/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Belgeleri Oluştur|İndir/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect([post.mock.calls.length, get.mock.calls.length]).toEqual([0, 0]);
  });

  it("kapalıyken hiçbir şey çizmez", () => {
    const { container } = render(<BulkDocumentGenerator selectedCaseIds={[]} isOpen={false} onClose={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });
});
