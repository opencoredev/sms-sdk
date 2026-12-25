import type { SmsEncoding } from "./adapters.js";

export type { SmsEncoding } from "./adapters.js";

/** Characters of the GSM 03.38 default alphabet. Each costs one septet. */
export const GSM7_BASIC_CHARACTERS: string =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";

/** Characters of the GSM 03.38 extension table. Each costs two septets (escape + character). */
export const GSM7_EXTENSION_CHARACTERS: string = "\f^{}\\[~]|€";

const EURO_CODE = 0x20ac;

/** Septets per UTF-16 code unit, `0` when it is not in GSM-7. The euro sign is the only one past the end. */
const SEPTETS = new Uint8Array(0x400);
for (const character of GSM7_BASIC_CHARACTERS) {
  SEPTETS[character.charCodeAt(0)] = 1;
}
for (const character of GSM7_EXTENSION_CHARACTERS) {
  SEPTETS[character.charCodeAt(0)] = 2;
}

function septets(code: number): number {
  return code < SEPTETS.length ? (SEPTETS[code] ?? 0) : code === EURO_CODE ? 2 : 0;
}

/** Single-message and per-segment capacity for each encoding. */
export const SEGMENT_LIMITS: {
  readonly gsm7: { readonly single: 160; readonly concatenated: 153 };
  readonly ucs2: { readonly single: 70; readonly concatenated: 67 };
} = {
  gsm7: { single: 160, concatenated: 153 },
  ucs2: { single: 70, concatenated: 67 },
};

/**
 * Estimated encoding and segment count for a message body.
 *
 * Counts are estimates of billable units. Carriers, senders (for example some
 * toll-free routes), and provider-side smart encoding can change the real
 * count. Nothing here is a price quote.
 */
export type SegmentPreview = {
  readonly encoding: SmsEncoding;
  /** Estimated number of segments. `0` for an empty body. */
  readonly segments: number;
  /** Septets for GSM-7, UTF-16 code units for UCS-2. */
  readonly units: number;
  /** Capacity of each segment at this length: 160/153 for GSM-7, 70/67 for UCS-2. */
  readonly unitsPerSegment: number;
  /** Units left in the last segment before another segment is needed. */
  readonly remainingInSegment: number;
  /** True when at least one character is outside GSM-7, forcing UCS-2. */
  readonly containsUnicode: boolean;
  /** Distinct characters that forced UCS-2, in order of first appearance. Empty for GSM-7. */
  readonly nonGsmCharacters: readonly string[];
};

/** Returns true when every character is in the GSM-7 basic or extension table. */
export function isGsm7(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (septets(text.charCodeAt(index)) === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Estimates encoding and segments for `body`.
 *
 * GSM-7 is used when every character fits the GSM-7 tables; extension
 * characters cost two septets and are never split across segments. Otherwise
 * UCS-2 is used, counting UTF-16 code units, and surrogate pairs (most emoji)
 * are never split across segments.
 */
export function estimateSegments(body: string): SegmentPreview {
  return estimateGsm7(body) ?? estimateUcs2(body);
}

/** Packs septets in one pass, or returns `undefined` at the first character outside GSM-7. */
function estimateGsm7(body: string): SegmentPreview | undefined {
  const { single, concatenated } = SEGMENT_LIMITS.gsm7;
  let units = 0;
  let segments = 1;
  let used = 0;
  for (let index = 0; index < body.length; index += 1) {
    const cost = septets(body.charCodeAt(index));
    if (cost === 0) {
      return undefined;
    }
    units += cost;
    if (used + cost > concatenated) {
      segments += 1;
      used = 0;
    }
    used += cost;
  }
  return units <= single
    ? preview("gsm7", units === 0 ? 0 : 1, units, single, single - units, [])
    : preview("gsm7", segments, units, concatenated, concatenated - used, []);
}

/** Packs UTF-16 code units, keeping surrogate pairs whole. */
function estimateUcs2(body: string): SegmentPreview {
  const { single, concatenated } = SEGMENT_LIMITS.ucs2;
  const nonGsm = new Set<string>();
  let segments = 1;
  let used = 0;
  for (const character of body) {
    if (character.length > 1 || septets(character.charCodeAt(0)) === 0) {
      nonGsm.add(character);
    }
    if (used + character.length > concatenated) {
      segments += 1;
      used = 0;
    }
    used += character.length;
  }
  const units = body.length;
  return units <= single
    ? preview("ucs2", 1, units, single, single - units, [...nonGsm])
    : preview("ucs2", segments, units, concatenated, concatenated - used, [...nonGsm]);
}

function preview(
  encoding: SmsEncoding,
  segments: number,
  units: number,
  unitsPerSegment: number,
  remainingInSegment: number,
  nonGsmCharacters: readonly string[],
): SegmentPreview {
  return {
    encoding,
    segments,
    units,
    unitsPerSegment,
    remainingInSegment,
    containsUnicode: encoding === "ucs2",
    nonGsmCharacters,
  };
}
