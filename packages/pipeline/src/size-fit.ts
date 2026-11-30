/**
 * Too big to bid (Dec 1 2026): a 40-person EPC firm can't bid on a ₹4,299 Cr railway tender, though it can sell to the
 * winner. A public tender's value (₹ crore, read from the tender card, the headline and what happened) is checked
 * against the bidder's size band; a firm of unknown size is never held back.
 */

/** ₹ crore named in a text ("₹1,600 crore", "Rs 868 cr", "INR 300 Cr"); 0 when none (pure; exported for tests). */
export const crores = (text: string) => { const m = text.match(/(?:₹|rs\.?|inr)\s?([\d,]+(?:\.\d+)?)\s?(?:crore|cr)\b/i); return m ? Number(m[1]!.replace(/,/g, "")) : 0; };

/** the largest tender (₹ crore) a firm of this many people can bid on as the main contractor */
export const BID_CAP_CRORE: [number, number][] = [[10, 50], [50, 300], [200, 1500], [500, 5000]];

/** The most people a size band allows ("11-50" -> 50, "1001+" -> Infinity); null when unknown (pure; exported for tests). */
export function bandMax(band: string | null | undefined): number | null {
  if (!band) return null;
  const m = band.match(/(\d[\d,]*)\s*(?:-|–|to)\s*(\d[\d,]*)/);
  if (m) return Number(m[2]!.replace(/,/g, ""));
  return /\+$/.test(band.trim()) ? Infinity : null;
}

/** A tender too large for this firm to bid on (pure; exported for tests). */
export function tooBigToBid(crore: number, sizeBand: string | null | undefined): boolean {
  const max = bandMax(sizeBand);
  if (!crore || max == null) return false;
  const cap = BID_CAP_CRORE.find(([people]) => max <= people)?.[1];
  return cap != null && crore > cap;
}
