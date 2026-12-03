import { InstrumentRef, SEGMENT_BY_CODE } from '../../contracts/instrument-ref';
import { DepthLevel, MarketTick } from '../../contracts/tick';

/**
 * Parser for DhanHQ Live Market Feed binary packets.
 *
 * Dhan sends market data as packed little-endian binary rather than JSON, so
 * nothing can consume the feed without this. It is pure and synchronous — no
 * network, no credentials — which is deliberate: the riskiest part of the
 * WebSocket integration is byte-offset arithmetic, and this way it is fully
 * verifiable before a live connection ever exists.
 *
 * Layouts are transcribed from the DhanHQ v2 "Live Market Feed" documentation.
 * Every packet starts with the same 8-byte header:
 *
 *   byte 0     : feed response code
 *   bytes 1-2  : int16  message length
 *   byte 3     : exchange segment code
 *   bytes 4-7  : int32  security id
 */

export const FEED_CODE = {
  TICKER: 2,
  QUOTE: 4,
  OI: 5,
  PREV_CLOSE: 6,
  FULL: 8,
  DISCONNECT: 50,
} as const;

export const HEADER_BYTES = 8;

export interface PacketHeader {
  code: number;
  messageLength: number;
  segmentCode: number;
  securityId: string;
}

export type ParsedPacket =
  | {
      kind: 'tick';
      tick: MarketTick;
      /**
       * The raw last-trade-time this packet carried, before any encoding was
       * applied, or undefined for a packet type that carries none.
       *
       * Surfaced so the connection layer can latch the vendor's encoding
       * without re-walking the frame, and without this module acquiring state
       * or a logger of its own. See `LttLatch`.
       */
      lttEpochSeconds?: number;
    }
  | { kind: 'disconnect'; code: number; securityId: string }
  | { kind: 'unknown'; header: PacketHeader };

export function readHeader(buf: Buffer, offset = 0): PacketHeader {
  return {
    code: buf.readUInt8(offset),
    messageLength: buf.readInt16LE(offset + 1),
    segmentCode: buf.readUInt8(offset + 3),
    securityId: String(buf.readInt32LE(offset + 4)),
  };
}

function refFor(header: PacketHeader): InstrumentRef {
  const segment = SEGMENT_BY_CODE[header.segmentCode];
  return {
    // The wire carries no symbol — only (segment, securityId). Resolving that
    // to a platform symbol is the ingestor's job via the Instrument table, so
    // symbol is left empty here rather than guessed.
    symbol: '',
    securityId: header.securityId,
    exchangeSegment: segment === 'IDX_I' ? 'IDX_I' : segment,
  };
}

/**
 * IST is UTC+05:30 and India observes no daylight saving, so a fixed offset is
 * genuinely correct here — unlike most zones, where a constant would be a bug
 * waiting for a DST boundary.
 */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/**
 * How far ahead of our own clock a last-trade-time may legitimately land.
 *
 * A trade cannot be printed in the future, so anything meaningfully ahead of
 * receipt is an encoding artefact rather than an observation. The tolerance
 * only has to absorb ordinary clock skew and network delay; it is nowhere near
 * the 5h30m it is used to distinguish.
 */
const LTT_FUTURE_SKEW_MS = 60_000;

/**
 * How Dhan encoded the last-trade-time in a given packet.
 *
 * `utc-epoch` is what the documentation says and what the feed is currently
 * observed to send. `ist-wall-clock` counts seconds from the Unix epoch as
 * though IST wall clock were UTC, which lands a tick 5h30m in the future when
 * read directly.
 */
export type LttEncoding = 'utc-epoch' | 'ist-wall-clock';

/**
 * Which encoding this LTT must be in, decided from the packet itself.
 *
 * ── THE DEFECT THIS EXISTS TO END ─────────────────────────────────────────
 *
 * This decode used to subtract `IST_OFFSET_MS` unconditionally, on the basis
 * of a reading taken in August against the then-live feed. The feed later sent
 * true UTC epochs, so every tick was stamped a constant 5h30m in the past. The
 * execution freshness gate is allowed 15 *seconds*, so it correctly refused
 * every entry — the gate was right and its input was wrong, which is the worst
 * shape a data bug can take, because nothing in the system looks broken.
 *
 * ── WHY IT STAYED HIDDEN FOR MONTHS, AND SURFACED WITHOUT A CODE CHANGE ───
 *
 * The subtraction dates from 2026-08-11 and this file was not touched between
 * 2026-09-03 and the outage, so nothing here changed when trading stopped.
 * What changed was upstream, in the bridge that publishes `updatedAt`:
 *
 *   BEFORE: each quote was built from a SINGLE tick and replaced wholesale,
 *           stamping `updatedAt` from whatever packet arrived last. Open-
 *           interest and previous-close packets carry no trade time, so this
 *           parser stamps them with RECEIPT time — and indices receive them
 *           constantly. Every one of them washed the offset straight out, so
 *           the freshness gate saw a current stamp and passed.
 *
 *   AFTER:  `mergeObservation` advances the stored instant only when a valid
 *           PRICE arrives. The receipt-stamped packets no longer refresh it,
 *           so only LTT-stamped ticks set it — and those carry the offset, on
 *           every instrument, permanently.
 *
 * That merge rule is correct and fixed a real defect (a closed market reporting
 * a price of 0.00). It simply removed the accident that had been masking this
 * one. Worth stating plainly: a latent bug surfaced because an unrelated fix
 * stopped hiding it, which is why the decode is made self-checking here rather
 * than merely corrected to the other constant.
 *
 * ── WHY A CONSTANT CANNOT BE CORRECT HERE ─────────────────────────────────
 *
 * Both readings were accurate when taken. A constant encodes whichever one was
 * measured last and fails silently when the vendor changes, which is exactly
 * what happened. So the packet is asked rather than assumed, using the one
 * constraint that holds for every venue and every instrument: **a trade cannot
 * have happened in the future.**
 *
 *   · raw LTT more than the skew tolerance ahead of receipt
 *        → only explicable as IST-wall-clock; subtract the offset.
 *   · raw LTT at or behind receipt
 *        → a true UTC instant; use it as-is.
 *
 * The test is unambiguous for any real staleness short of 5h30m: a genuinely
 * old trade under `utc-epoch` sits *behind* receipt, while the same trade under
 * `ist-wall-clock` still sits hours *ahead* of it. An index in session is stale
 * by milliseconds, and even a thin option leg is stale by minutes, so the two
 * cases never overlap in practice.
 *
 * Deliberately NOT a freshness decision. This function only recovers the
 * instant the venue reported; whether that instant is recent enough to trade
 * on belongs to the execution gate, which must keep refusing a genuinely old
 * tick. Nothing here may substitute receipt time for a populated LTT — that
 * would convert a stale quote into a fresh-looking one and defeat the gate.
 *
 * Returns null when the packet carries no trade time at all (Dhan sends 0),
 * which is an absence rather than an encoding.
 *
 * Do NOT factor this together with the REST conversion in the historical
 * backfill: `/v2/charts/historical` genuinely is a UTC epoch (09:15 IST opens
 * at 03:45:00Z, verified). Those packets carry no receipt time to test against.
 */
export function classifyLtt(epochSeconds: number, receivedAt: Date): LttEncoding | null {
  if (epochSeconds <= 0) return null;
  const raw = epochSeconds * 1000;
  return raw > receivedAt.getTime() + LTT_FUTURE_SKEW_MS ? 'ist-wall-clock' : 'utc-epoch';
}

/**
 * How close behind receipt a stamp must sit to prove it is a UTC epoch.
 *
 * Under IST-wall-clock encoding the raw value is always 5h30m AHEAD of the
 * instant it describes, so a raw value only lands behind receipt if the trade
 * itself is more than 5h30m old. Anything within this window of receipt
 * therefore cannot be IST-encoded, and is decisive.
 */
const LTT_RECENT_MS = 5 * 60_000;

/**
 * Does this packet prove its own encoding, rather than merely permit a reading?
 *
 * Decisive in exactly two cases: a stamp ahead of receipt (only IST can do
 * that) and a stamp close behind receipt (only UTC can do that). A stamp far
 * behind receipt is ambiguous and proves nothing — though it is old under
 * either reading, so the freshness gate refuses it either way and no decision
 * rests on guessing.
 */
export function isLttDecisive(epochSeconds: number, receivedAt: Date): boolean {
  if (epochSeconds <= 0) return false;
  const raw = epochSeconds * 1000;
  const now = receivedAt.getTime();
  return raw > now + LTT_FUTURE_SKEW_MS || raw >= now - LTT_RECENT_MS;
}

/** Apply a known encoding to a raw LTT. Pure arithmetic; no validation. */
export function decodeLtt(epochSeconds: number, encoding: LttEncoding): Date {
  const raw = epochSeconds * 1000;
  return new Date(encoding === 'ist-wall-clock' ? raw - IST_OFFSET_MS : raw);
}

/**
 * Last-trade-time -> Date. Dhan sends 0 when a trade time is unavailable.
 *
 * `encoding` lets a caller that has latched the answer for a connection (see
 * `LttLatch`) impose it, so one freak packet cannot flip the interpretation
 * mid-session. Without it, every packet is classified on its own, which is the
 * safe default and is correct for the whole observed range.
 */
function tradeTime(epochSeconds: number, fallback: Date, encoding?: LttEncoding): Date {
  const observed = classifyLtt(epochSeconds, fallback);
  if (observed === null) return fallback;
  // A stamp AHEAD of receipt can only be IST-wall-clock — no trade happens in
  // the future — so it overrides whatever the connection latched. Without this
  // line a latch that resolved to `utc-epoch` would stamp such a tick 5h30m
  // into the FUTURE, which reads as permanently fresh and is strictly worse
  // than the bug this replaces: a stale quote would pass the gate instead of
  // failing it.
  if (observed === 'ist-wall-clock') return decodeLtt(epochSeconds, 'ist-wall-clock');
  return decodeLtt(epochSeconds, encoding ?? observed);
}

/**
 * The encoding in force for one connection, latched from the first packet that
 * carries a trade time.
 *
 * Stateful, and deliberately kept out of the parser so `parsePacket` stays
 * pure: byte-offset arithmetic is the riskiest part of this integration and is
 * worth being able to verify without a connection.
 *
 * Its second job is the one that would have turned this outage into a
 * five-minute diagnosis: it reports the decision **once per connection**, not
 * once per tick. A per-tick log is unreadable and so goes unread; a single line
 * at connect naming the interpretation makes a vendor change visible the first
 * time anyone opens the log.
 */
export class LttLatch {
  private latched: LttEncoding | null = null;
  private disagreements = 0;

  /**
   * The encoding to decode with, after folding in this observation.
   *
   * Only a DECISIVE packet may latch. A stamp well behind receipt is genuinely
   * ambiguous — it is either a UTC stamp of an old trade or an IST stamp of a
   * trade more than 5h30m old — and latching from one would fix the wrong
   * interpretation for the whole connection. That is a real case, not a
   * theoretical one: connect before the open and the first stamp carried is
   * the previous session's last trade.
   */
  observe(epochSeconds: number, receivedAt: Date): LttEncoding | undefined {
    const observed = classifyLtt(epochSeconds, receivedAt);
    if (observed === null || !isLttDecisive(epochSeconds, receivedAt)) {
      return this.latched ?? undefined;
    }
    if (this.latched === null) this.latched = observed;
    else if (observed !== this.latched) this.disagreements += 1;
    return this.latched;
  }

  get encoding(): LttEncoding | null {
    return this.latched;
  }

  /** How many packets disagreed with the latched reading. Non-zero means the
   *  feed is mixing encodings and the latch is masking it — worth surfacing. */
  get disagreementCount(): number {
    return this.disagreements;
  }

  reset(): void {
    this.latched = null;
    this.disagreements = 0;
  }
}

/**
 * Parse a single packet beginning at `offset`.
 *
 * Returns null when the buffer is too short for the declared packet — a normal
 * condition on a stream boundary, not an error.
 */
export function parsePacket(
  buf: Buffer,
  offset = 0,
  now: Date = new Date(),
  encoding?: LttEncoding,
): ParsedPacket | null {
  if (buf.length - offset < HEADER_BYTES) return null;
  const header = readHeader(buf, offset);
  const ref = refFor(header);

  switch (header.code) {
    case FEED_CODE.TICKER: {
      if (buf.length - offset < 16) return null;
      const ltp = buf.readFloatLE(offset + 8);
      const ltt = buf.readInt32LE(offset + 12);
      return {
        kind: 'tick',
        lttEpochSeconds: ltt,
        tick: { ref, at: tradeTime(ltt, now, encoding), source: 'dhan', ltp: price(ltp) },
      };
    }

    case FEED_CODE.PREV_CLOSE: {
      if (buf.length - offset < 16) return null;
      return {
        kind: 'tick',
        tick: {
          ref,
          at: now,
          source: 'dhan',
          previousClose: price(buf.readFloatLE(offset + 8)),
          openInterest: buf.readInt32LE(offset + 12),
        },
      };
    }

    case FEED_CODE.OI: {
      if (buf.length - offset < 12) return null;
      return { kind: 'tick', tick: { ref, at: now, source: 'dhan', openInterest: buf.readInt32LE(offset + 8) } };
    }

    case FEED_CODE.QUOTE: {
      if (buf.length - offset < 50) return null;
      const ltt = buf.readInt32LE(offset + 14);
      return {
        kind: 'tick',
        lttEpochSeconds: ltt,
        tick: {
          ref,
          at: tradeTime(ltt, now, encoding),
          source: 'dhan',
          ltp: price(buf.readFloatLE(offset + 8)),
          lastTradedQuantity: buf.readInt16LE(offset + 12),
          averageTradePrice: price(buf.readFloatLE(offset + 18)),
          volume: buf.readInt32LE(offset + 22),
          totalSellQuantity: buf.readInt32LE(offset + 26),
          totalBuyQuantity: buf.readInt32LE(offset + 30),
          open: price(buf.readFloatLE(offset + 34)),
          close: price(buf.readFloatLE(offset + 38)),
          high: price(buf.readFloatLE(offset + 42)),
          low: price(buf.readFloatLE(offset + 46)),
        },
      };
    }

    case FEED_CODE.FULL: {
      if (buf.length - offset < 162) return null;
      const ltt = buf.readInt32LE(offset + 14);
      const depth = readDepth(buf, offset + 62);
      return {
        kind: 'tick',
        lttEpochSeconds: ltt,
        tick: {
          ref,
          at: tradeTime(ltt, now, encoding),
          source: 'dhan',
          ltp: price(buf.readFloatLE(offset + 8)),
          lastTradedQuantity: buf.readInt16LE(offset + 12),
          averageTradePrice: price(buf.readFloatLE(offset + 18)),
          volume: buf.readInt32LE(offset + 22),
          totalSellQuantity: buf.readInt32LE(offset + 26),
          totalBuyQuantity: buf.readInt32LE(offset + 30),
          openInterest: buf.readInt32LE(offset + 34),
          dayHighOpenInterest: buf.readInt32LE(offset + 38),
          dayLowOpenInterest: buf.readInt32LE(offset + 42),
          open: price(buf.readFloatLE(offset + 46)),
          close: price(buf.readFloatLE(offset + 50)),
          high: price(buf.readFloatLE(offset + 54)),
          low: price(buf.readFloatLE(offset + 58)),
          // A depth ladder with no resting order carries a 0 price, which is
          // "no bid" and not a bid of nothing. `price()` keeps that out of the
          // tick; the raw ladder below is left verbatim as the wire sent it.
          bid: price(depth[0]?.bidPrice ?? 0),
          ask: price(depth[0]?.askPrice ?? 0),
          depth,
        },
      };
    }

    case FEED_CODE.DISCONNECT: {
      if (buf.length - offset < 10) return null;
      return { kind: 'disconnect', code: buf.readInt16LE(offset + 8), securityId: header.securityId };
    }

    default:
      return { kind: 'unknown', header };
  }
}

/** 5 depth levels of 20 bytes each. */
function readDepth(buf: Buffer, offset: number): DepthLevel[] {
  const levels: DepthLevel[] = [];
  for (let i = 0; i < 5; i++) {
    const o = offset + i * 20;
    if (buf.length < o + 20) break;
    levels.push({
      bidQuantity: buf.readInt32LE(o),
      askQuantity: buf.readInt32LE(o + 4),
      bidOrders: buf.readInt16LE(o + 8),
      askOrders: buf.readInt16LE(o + 10),
      bidPrice: roundPrice(buf.readFloatLE(o + 12)),
      askPrice: roundPrice(buf.readFloatLE(o + 16)),
    });
  }
  return levels;
}

/**
 * A single WebSocket frame can carry several packets back to back. Walking by
 * the header's declared length rather than assuming one packet per frame is
 * what keeps multi-packet frames from being silently truncated.
 */
export function parseFrame(buf: Buffer, now: Date = new Date(), encoding?: LttEncoding): ParsedPacket[] {
  const out: ParsedPacket[] = [];
  let offset = 0;
  while (offset + HEADER_BYTES <= buf.length) {
    const header = readHeader(buf, offset);
    const parsed = parsePacket(buf, offset, now, encoding);
    if (!parsed) break;
    out.push(parsed);
    // Guard against a zero/negative declared length, which would spin forever.
    const advance = header.messageLength > 0 ? header.messageLength : knownPacketSize(header.code);
    if (advance <= 0) break;
    offset += advance;
  }
  return out;
}

function knownPacketSize(code: number): number {
  switch (code) {
    case FEED_CODE.TICKER:
      return 16;
    case FEED_CODE.PREV_CLOSE:
      return 16;
    case FEED_CODE.OI:
      return 12;
    case FEED_CODE.QUOTE:
      return 50;
    case FEED_CODE.FULL:
      return 162;
    case FEED_CODE.DISCONNECT:
      return 10;
    default:
      return 0;
  }
}

/**
 * Prices arrive as float32, which carries only ~7 significant decimal digits —
 * an index near 80,000.00 sits exactly at that boundary, so the raw value can
 * be off by a fraction of a paisa. Rounding to 2dp on ingest keeps the value
 * consistent with the Decimal(12,2) column it lands in.
 */
function roundPrice(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * A price field off the wire: rounded, with zero read as ABSENT.
 *
 * Dhan encodes "this packet carries no value for this field" as 0.0. That is
 * not a rare edge: outside session hours the exchange has no live values to
 * send, so a Quote packet for a closed market arrives with LTP, open, high and
 * low all zero. Reading those as real observations is where the dashboard's
 * "NIFTY 50 — 0.00" came from, and this is the boundary at which it stops:
 * every consumer downstream (the live-feed bridge's last-price store, the
 * ingestor's Quote writes, Sentinel's signal inputs) reads `undefined` and
 * keeps whatever it last knew.
 *
 * The MarketTick contract has always required this — "A consumer must be able
 * to tell 'not sent in this mode' from 'sent as zero', so absent fields are
 * `undefined` rather than defaulted" — but only the day-close field honoured
 * it. No legitimate observation is lost: every instrument on NSE, BSE and MCX,
 * indices and option premiums included, trades strictly above zero.
 *
 * Counts (volume, open interest, traded quantity) are deliberately NOT put
 * through this: a genuine zero there means "nothing has traded", which is a
 * fact worth carrying.
 */
function price(n: number): number | undefined {
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return roundPrice(n);
}
