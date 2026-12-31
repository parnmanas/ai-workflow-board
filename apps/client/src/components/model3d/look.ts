/** What somebody does to a model while looking at it. A changed look is a new object. */
export interface Look {
  /** Parts that are not shown, by their number. */
  hidden: ReadonlySet<number>;
  /** How far the parts are from their places: 0 is put together, 1 all free of each other. */
  apart: number;
  /** Cut open from the right, the front or above; `depth` 0 takes nothing away, 1 everything. */
  cut: { side: 'width' | 'depth' | 'height'; depth: number } | null;
}

export const APART_MOST = 1.6;
export const PLAIN_LOOK: Look = { hidden: new Set(), apart: 0, cut: null };
