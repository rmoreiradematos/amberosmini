import { describe, expect, test } from "bun:test";
import {
  CHIEF_DOCK_STORAGE_KEY,
  chiefDockClosedRailClassName,
  chiefDockOpenButtonClassName,
  chiefDockPageLabel,
  isChiefDockRoute,
  readChiefDockOpen,
  writeChiefDockOpen,
} from "../web/src/lib/chief-dock";

describe("Chief of Staff dock routes", () => {
  test("Quotes, Negotiations, Orders, Products and Partners (and their detail pages) are eligible", () => {
    expect(isChiefDockRoute("/")).toBe(true);
    expect(isChiefDockRoute("/quotations/q_1")).toBe(true);
    expect(isChiefDockRoute("/negotiations")).toBe(true);
    expect(isChiefDockRoute("/negotiations/n_1")).toBe(true);
    expect(isChiefDockRoute("/purchase-orders")).toBe(true);
    expect(isChiefDockRoute("/purchase-orders/po_1")).toBe(true);
    expect(isChiefDockRoute("/products")).toBe(true);
    expect(isChiefDockRoute("/suppliers")).toBe(true);
  });

  test("/ask is not eligible — it remains its own page", () => {
    expect(isChiefDockRoute("/ask")).toBe(false);
  });
});

describe("Chief of Staff dock page label", () => {
  test("names the page above the composer", () => {
    expect(chiefDockPageLabel("/")).toBe("Quotes");
    expect(chiefDockPageLabel("/quotations/q_1")).toBe("the open file");
    expect(chiefDockPageLabel("/quotations/q_1", { fileName: "quotation_3.xlsx" })).toBe("quotation_3.xlsx");
    expect(chiefDockPageLabel("/negotiations")).toBe("Negotiations");
    expect(chiefDockPageLabel("/negotiations/n_1")).toBe("Negotiations");
    expect(chiefDockPageLabel("/purchase-orders")).toBe("Orders");
    expect(chiefDockPageLabel("/purchase-orders/po_1")).toBe("Orders");
    expect(chiefDockPageLabel("/products")).toBe("Products");
    expect(chiefDockPageLabel("/suppliers")).toBe("Partners");
  });

  test("returns null off eligible routes", () => {
    expect(chiefDockPageLabel("/ask")).toBeNull();
  });
});

describe("Chief of Staff dock preference", () => {
  test("open/closed choice is remembered in storage", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    expect(readChiefDockOpen(storage)).toBe(false);
    writeChiefDockOpen(true, storage);
    expect(store.get(CHIEF_DOCK_STORAGE_KEY)).toBe("open");
    expect(readChiefDockOpen(storage)).toBe(true);
    writeChiefDockOpen(false, storage);
    expect(readChiefDockOpen(storage)).toBe(false);
  });
});

describe("Chief of Staff dock closed chrome", () => {
  test("open control sits in-flow beside the page — never absolute over the 47px Page actions", () => {
    const railTokens = chiefDockClosedRailClassName().split(/\s+/);
    const buttonTokens = chiefDockOpenButtonClassName().split(/\s+/);

    expect(railTokens).toContain("shrink-0");
    expect(railTokens).not.toContain("absolute");

    expect(buttonTokens).not.toContain("absolute");
    for (const token of buttonTokens) {
      expect(token.startsWith("top-")).toBe(false);
      expect(token.startsWith("right-")).toBe(false);
      expect(token.startsWith("z-")).toBe(false);
    }
  });
});
