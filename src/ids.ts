import { randomBytes } from "node:crypto";

/**
 * A UUIDv7: 48 bits of millisecond time, then randomness.
 *
 * Time-ordered ids keep B-tree inserts at the right edge of the index, and two
 * ids made in the same millisecond still sort in creation order within this
 * process (the 12-bit sequence after the timestamp is a counter, not random).
 */
let lastMs = 0;
let seq = 0;

export function uuidv7(now: number = Date.now()): string {
  if (now === lastMs) {
    seq = (seq + 1) & 0xfff;
    // Counter wrapped inside one millisecond: borrow the next millisecond so
    // ordering still holds rather than repeating a sequence value.
    if (seq === 0) now = lastMs + 1;
  } else {
    seq = randomBytes(2).readUInt16BE(0) & 0x7ff;
  }
  lastMs = now;

  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
