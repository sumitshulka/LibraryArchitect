import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Router } from "wouter";
import { bookCopiesApi, librariesApi } from "@/lib/api";
import LibraryResourcesPage from "./LibraryResourcesPage";

vi.mock("@/lib/api", () => ({
  librariesApi: { getById: vi.fn(), getResources: vi.fn() },
  bookCopiesApi: { getByBookAndLibrary: vi.fn(), getCirculationHistory: vi.fn(), update: vi.fn() },
}));

vi.mock("@/components/layout/MainLayout", () => ({
  MainLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/SearchAttributesFilter", () => ({
  SearchAttributesFilter: () => <div />,
}));

vi.mock("@/lib/useCurrency", () => ({
  useCurrency: () => ({ currency: { symbol: "$" }, format: (value: number) => `$${(value / 100).toFixed(2)}` }),
}));

const mockedGetLibrary = vi.mocked(librariesApi.getById);
const mockedGetResources = vi.mocked(librariesApi.getResources);
const resources = Array.from({ length: 51 }, (_, index) => ({
  bookId: index + 1,
  isbn: `978000000${String(index + 1).padStart(4, "0")}`,
  title: `Book ${index + 1}`,
  author: "Test Author",
  publisher: null,
  publishedYear: null,
  category: "General",
  format: "PHYSICAL",
  coverUrl: null,
  searchAttributes: [],
  totalCopies: 1,
  available: 1,
  checkedOut: 0,
  reserved: 0,
  damaged: 0,
  lost: 0,
  inTransit: 0,
}));

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const path = "/organizations/libraries/5/resources";

  return render(
    <QueryClientProvider client={queryClient}>
      <Router hook={() => [path, vi.fn()]}>
        <Route path="/organizations/libraries/:libraryId/resources">
          <LibraryResourcesPage />
        </Route>
      </Router>
    </QueryClientProvider>,
  );
}

describe("LibraryResourcesPage pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetLibrary.mockResolvedValue({ id: 5, name: "Central Library" } as any);
    mockedGetResources.mockImplementation(async (_libraryId, params) => {
      const offset = params?.offset ?? 0;
      const limit = params?.limit ?? 50;
      return {
        resources: resources.slice(offset, offset + limit),
        total: resources.length,
        categories: ["General"],
      };
    });
    vi.mocked(bookCopiesApi.getByBookAndLibrary).mockResolvedValue([]);
    vi.mocked(bookCopiesApi.getCirculationHistory).mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the true total and lets staff open resources beyond the first page", async () => {
    const user = userEvent.setup();
    renderPage();

    await screen.findByTestId("resource-card-1");
    expect(screen.getByTestId("text-result-count")).toHaveTextContent("Showing 1–50 of 51 resources");
    expect(screen.queryByTestId("resource-card-51")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("button-resource-next-page"));
    await screen.findByTestId("resource-card-51");
    expect(screen.getByTestId("text-result-count")).toHaveTextContent("Showing 51–51 of 51 resources");
    expect(mockedGetResources).toHaveBeenLastCalledWith(5, expect.objectContaining({ limit: 50, offset: 50 }));

    await user.click(screen.getByTestId("button-resource-previous-page"));
    await waitFor(() => expect(screen.getByTestId("resource-card-1")).toBeInTheDocument());
    expect(screen.getByTestId("text-result-count")).toHaveTextContent("Showing 1–50 of 51 resources");
  });
});
