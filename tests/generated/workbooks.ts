/**
 * Adversarial quotation workbooks built in code (docs/PLAN.md, docs/BACKLOG.md).
 * Each builder returns XLSX bytes; nothing is checked into fixtures/.
 */
import { buildXlsx } from "./build";

/** Header on row 6 after a letterhead and blank rows. */
export const headerMovedDown = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["Valden Apparel Co.", null, null],
        ["Date: 2024-01-15", null, null],
        [null, null, null],
        [null, null, null],
        [null, null, null],
        ["SKU", "Qty", "Unit price"],
        ["AB001-RED-M", 1000, 12.5],
        ["AB002-RED-M", 1000, 9],
      ],
    },
  ]);

/** Columns out of the usual SKU / Qty / Price order. */
export const columnsShuffled = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["Unit price", "SKU", "Qty"],
        [8.5, "AB001-RED-M", 500],
        [7.25, "AB002-RED-M", 500],
      ],
    },
  ]);

/** Spanish headers and key–value terms above the table. */
export const spanishHeaders = () =>
  buildXlsx([
    {
      name: "Hoja1",
      rows: [
        ["Proveedor: Textiles del Sur S.A.", null, null, null],
        ["Moneda: USD", null, null, null],
        ["Condiciones de pago", "30/70", null, null],
        ["Plazo de entrega", "60 días", null, null],
        [null, null, null, null],
        ["Precio unitario", "Descripción", "Cantidad", "Código"],
        [12.5, "Chaqueta", 1000, "AB001-RED-M"],
        [11, "Chaqueta", 5000, "AB001-RED-M"],
      ],
    },
  ]);

/** Notes and thank-you rows interleaved above and below the table. */
export const extraNotesRows = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["Confidential — for Valden only", null, null],
        ["Please confirm MOQ before production.", null, null],
        [null, null, null],
        ["SKU", "Qty", "Price"],
        ["AB001-RED-M", 2000, 6.5],
        ["AB002-RED-M", 2000, 4.2],
        [null, null, null],
        ["Notes: prices are FOB Shanghai", null, null],
        ["Thank you for your business", null, null],
      ],
    },
  ]);

/** Same SKU at two quantities → tiers stacked as rows. */
export const tiersAsRows = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["SKU", "Description", "Qty", "Unit price"],
        ["PHS001-OBS-XL", "Contour Jr", 500, 7.92],
        ["PHS001-OBS-XL", "Contour Jr", 5000, 7],
        ["AB001-RED-M", "Jacket", 500, 10],
        ["AB001-RED-M", "Jacket", 5000, 8.5],
      ],
    },
  ]);

/** Tier quantities live in the price headers. */
export const tiersAsColumns = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["SKU", "Unit FOB Price - Qty 1000", "Unit FOB Price - Qty 5000"],
        ["OB006-ICB-S", 49, 45],
        ["OJ3008-SRD-XL", 60, null],
      ],
    },
  ]);

/** Tiers split across two sheets, merged by SKU. */
export const tiersAsSheets = () =>
  buildXlsx([
    {
      name: "Quote 1",
      rows: [
        ["SKU", "Qty", "Price"],
        ["AB001-RED-M", 1000, 45],
        ["AB002-RED-M", 1000, 12],
      ],
    },
    {
      name: "Quote 2",
      rows: [
        ["SKU", "Qty", "Price"],
        ["AB001-RED-M", 5000, 40],
        ["AB002-RED-M", 5000, 10],
      ],
    },
  ]);

/** Prices typed as text with currency symbols. */
export const currencySymbolsInCells = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["SKU", "Qty", "Unit price"],
        ["AB001-RED-M", 1000, "$ 12.50"],
        ["AB002-RED-M", 1000, "US$9.00"],
        ["AB003-RED-M", 5000, "$8"],
      ],
    },
  ]);

/**
 * Mislabelled columns: the "Unit price" column holds round quantities and
 * "Qty" holds decimal prices (quotation_4 pattern).
 */
export const swappedPriceAndQuantity = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["SKU", "Unit price", "Qty"],
        ["A", 1000, 45],
        ["B", 500, 78.5],
        ["C", 350, 12.75],
      ],
    },
  ]);

/** Explicit non-USD currency; amounts must stay as quoted, not converted. */
export const nonUsdFile = () =>
  buildXlsx([
    {
      name: "Quote",
      rows: [
        ["Currency: EUR", null, null],
        ["SKU", "Qty", "Unit price (EUR)"],
        ["AB001-RED-M", 1000, 12.5],
        ["AB002-RED-M", 1000, 9],
      ],
    },
  ]);

/** Every adversarial builder, for a smoke pass that none throw. */
export const allAdversarial = {
  headerMovedDown,
  columnsShuffled,
  spanishHeaders,
  extraNotesRows,
  tiersAsRows,
  tiersAsColumns,
  tiersAsSheets,
  currencySymbolsInCells,
  swappedPriceAndQuantity,
  nonUsdFile,
} as const;
