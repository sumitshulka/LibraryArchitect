import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import InventoryImportPage from "./InventoryImportPage";

vi.mock("@/components/layout/MainLayout", () => ({
  MainLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

describe("InventoryImportPage error downloads", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith("/inventory-import/preview")) {
        return {
          ok: true,
          json: async () => ({
            previewToken: "preview-token",
            mode: "EXISTING_SSN",
            stats: { books: 1, existingBooks: 1, newBooks: 0, copies: 1, libraries: 1, errors: 0, warnings: 0 },
            errors: [],
            sampleRows: [],
            truncatedErrors: false,
          }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          success: false,
          mode: "EXISTING_SSN",
          createdBooks: 0,
          createdCopies: 0,
          failedRows: 1,
          errors: [{ row: 8, message: "Barcode and SSN could not be saved" }],
        }),
      } as Response;
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("downloads commit errors even when the preview has no errors", async () => {
    const createObjectURL = vi.fn<(object: Blob | MediaSource) => string>(() => "blob:inventory-errors");
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL: vi.fn() });

    const user = userEvent.setup();
    render(<InventoryImportPage />);

    await user.click(screen.getByTestId("button-continue-to-upload"));
    await user.upload(
      screen.getByTestId("input-inventory-import-file"),
      new File(["workbook"], "inventory.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
    );
    await user.click(screen.getByTestId("button-preview-inventory-import"));
    await screen.findByText("Validation result");
    await user.click(screen.getByTestId("button-commit-inventory-import"));
    await screen.findByText("Import completed with errors");
    await user.click(screen.getByRole("button", { name: /Download errors/ }));

    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    const csv = await (createObjectURL.mock.calls[0][0] as Blob).text();
    expect(csv).toContain('"Row","Message"');
    expect(csv).toContain('"8","Barcode and SSN could not be saved"');
    expect(anchorClick).toHaveBeenCalled();
  });
});
