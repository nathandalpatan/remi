export interface PageSpec {
  widthMm: number;
  heightMm: number;
  marginMm: number;
  /** Space kept between receipts. */
  gapMm: number;
  /** Narrowest a receipt may be printed. ~60 mm keeps till-roll text readable. */
  minReceiptWidthMm: number;
  /** Space above each receipt for its number, which maps it to the cover page row. */
  labelHeightMm: number;
}

export const A4_PORTRAIT: PageSpec = {
  widthMm: 210,
  heightMm: 297,
  marginMm: 10,
  gapMm: 5,
  minReceiptWidthMm: 60,
  labelHeightMm: 5,
};

/** One placed piece of a receipt. Coordinates are in mm from the page's top-left. */
export interface Tile {
  receiptId: string;
  /** 1-based position in the input; printed on the page and on the cover sheet. */
  number: number;
  /** 1-based part index; `partCount` > 1 means the receipt was split. */
  part: number;
  partCount: number;
  pageIndex: number;
  xMm: number;
  yMm: number;
  widthMm: number;
  /** Includes the label; `imageHeightMm` is the photo slice alone. */
  heightMm: number;
  imageHeightMm: number;
  /** Vertical slice of the source photo shown in this tile, as fractions 0..1 from the top. */
  sourceTop: number;
  sourceBottom: number;
  /** Below ~150 the print will look soft. */
  effectiveDpi: number;
  /** True when the user moved the tile. */
  pinned: boolean;
}
