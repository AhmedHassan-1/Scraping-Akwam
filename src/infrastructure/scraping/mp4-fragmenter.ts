/**
 * Pure-TypeScript ISO-BMFF (MP4) moov parser and on-demand fMP4 (CMAF/HLS) segment builder.
 *
 * Parses only the ftyp + moov metadata boxes via bounded HTTP Range requests, builds a
 * keyframe-aligned timeline of ~N-second segments, and synthesizes valid init.mp4 and
 * styp+moof+mdat (.m4s) fragments on demand without downloading the full video or spawning
 * external transcoders.
 */

export type RangeFetcher = (start: number, endInclusive: number) => Promise<Buffer>;

export interface RleRun {
  count: number;
  value: number;
  startSample: number;
  endSample: number;
  startAccum: number;
  endAccum: number;
}

export interface ParsedTrack {
  trackId: number;
  handlerType: 'vide' | 'soun';
  timescale: number;
  duration: number;
  rawTkhd: Buffer;
  rawMdhd: Buffer;
  rawHdlr: Buffer;
  rawMediaHeader: Buffer; // vmhd or smhd
  rawStsd: Buffer;
  sampleCount: number;
  sampleSizes: Uint32Array;
  sampleOffsets: Float64Array;
  sttsRuns: RleRun[];
  cttsRuns: RleRun[];
  hasCtts: boolean;
  hasNegativeCtts: boolean;
  keyframes: Uint32Array; // 0-based sorted sync sample indices (for video)
  totalDtsDuration: number;
}

export interface SegmentSpec {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  videoStartSample: number;
  videoEndSample: number; // exclusive
  videoBaseDecodeTime: number;
  audioStartSample: number;
  audioEndSample: number; // exclusive
  audioBaseDecodeTime: number;
}

export interface Mp4SegmentPlan {
  movieTimescale: number;
  movieDuration: number;
  durationSec: number;
  videoTrack: ParsedTrack;
  audioTrack: ParsedTrack | null;
  initSegment: Buffer;
  segments: SegmentSpec[];
  targetDurationSec: number;
  estimatedSizeBytes: number;
}

export class Mp4ParseError extends Error {
  constructor(
    message: string,
    public readonly fallbackRecommended = true,
  ) {
    super(message);
    this.name = 'Mp4ParseError';
  }
}

interface BoxSlice {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

const MAX_MOOV_BYTES = 24 * 1024 * 1024; // 24 MB safety limit
const MAX_TOP_LEVEL_BOXES = 64;
const MERGE_GAP_BYTES = 64 * 1024; // Merge remote reads separated by <= 64 KB
const MAX_SPAN_BYTES = 20 * 1024 * 1024; // Safety cap for a single remote range fetch

function box(type: string, ...parts: Buffer[]): Buffer {
  let payloadLen = 0;
  for (const part of parts) payloadLen += part.length;
  const out = Buffer.allocUnsafe(8 + payloadLen);
  out.writeUInt32BE(8 + payloadLen, 0);
  out.write(type, 4, 4, 'ascii');
  let cursor = 8;
  for (const part of parts) {
    part.copy(out, cursor);
    cursor += part.length;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  const header = Buffer.allocUnsafe(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...parts);
}

function u32Buf(val: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(val >>> 0, 0);
  return b;
}

function u64Buf(val: number): Buffer {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(val))), 0);
  return b;
}

function iterBoxes(buf: Buffer, start = 0, end = buf.length): BoxSlice[] {
  const result: BoxSlice[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const rawSize = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    let headerSize = 8;
    let size = rawSize;

    if (rawSize === 1) {
      if (offset + 16 > end) break;
      size = Number(buf.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (rawSize === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) break;
    result.push({ type, offset, size, headerSize });
    offset += size;
  }
  return result;
}

function findChildBox(buf: Buffer, start: number, end: number, targetType: string): BoxSlice | null {
  let offset = start;
  while (offset + 8 <= end) {
    const rawSize = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    let headerSize = 8;
    let size = rawSize;
    if (rawSize === 1) {
      if (offset + 16 > end) break;
      size = Number(buf.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (rawSize === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;
    if (type === targetType) {
      return { type, offset, size, headerSize };
    }
    offset += size;
  }
  return null;
}

function findAllChildBoxes(buf: Buffer, start: number, end: number, targetType: string): BoxSlice[] {
  return iterBoxes(buf, start, end).filter((b) => b.type === targetType);
}

/**
 * Fetches ftyp and moov boxes from a remote MP4 using minimal HTTP Range requests.
 */
export async function fetchMoovAndFtyp(
  fetchRange: RangeFetcher,
  initialChunk: Buffer,
  totalSize: number,
): Promise<{ ftypBuf: Buffer | null; moovBuf: Buffer }> {
  let windowStart = 0;
  let windowBuf = initialChunk;
  let ftypBuf: Buffer | null = null;

  const ensureBytes = async (offset: number, needed: number): Promise<Buffer> => {
    if (offset >= windowStart && offset + needed <= windowStart + windowBuf.length) {
      return windowBuf.subarray(offset - windowStart, offset - windowStart + needed);
    }
    const remaining = totalSize - offset;
    const fetchLen = Math.min(remaining, Math.max(needed, 65536));
    const endInclusive = offset + fetchLen - 1;
    windowBuf = await fetchRange(offset, endInclusive);
    windowStart = offset;
    if (windowBuf.length < needed) {
      throw new Mp4ParseError('Truncated MP4 box header while scanning container');
    }
    return windowBuf.subarray(0, needed);
  };

  let pos = 0;
  let hops = 0;
  while (pos + 8 <= totalSize && hops < MAX_TOP_LEVEL_BOXES) {
    hops++;
    const hdr = await ensureBytes(pos, Math.min(16, totalSize - pos));
    const rawSize = hdr.readUInt32BE(0);
    const type = hdr.toString('ascii', 4, 8);
    let headerSize = 8;
    let size = rawSize;

    if (rawSize === 1) {
      if (hdr.length < 16) {
        throw new Mp4ParseError('Truncated 64-bit MP4 box header');
      }
      size = Number(hdr.readBigUInt64BE(8));
      headerSize = 16;
    } else if (rawSize === 0) {
      size = totalSize - pos;
    }

    if (!Number.isFinite(size) || size < headerSize || pos + size > totalSize) {
      throw new Mp4ParseError(`Invalid MP4 top-level box "${type}" (size=${size})`);
    }

    if (type === 'ftyp' && !ftypBuf && size <= 1024) {
      ftypBuf = Buffer.from(await ensureBytes(pos, size));
    }

    if (type === 'moov') {
      if (size > MAX_MOOV_BYTES) {
        throw new Mp4ParseError(`MP4 moov atom (${size} bytes) exceeds safety limit`);
      }

      // Reuse already-buffered prefix inside windowBuf if aligned
      let moovBuf: Buffer;
      if (pos >= windowStart && pos + size <= windowStart + windowBuf.length) {
        moovBuf = Buffer.from(windowBuf.subarray(pos - windowStart, pos - windowStart + size));
      } else if (pos >= windowStart && pos < windowStart + windowBuf.length) {
        const prefix = windowBuf.subarray(pos - windowStart);
        const restStart = pos + prefix.length;
        const restEnd = pos + size - 1;
        const suffix = await fetchRange(restStart, restEnd);
        moovBuf = Buffer.concat([prefix, suffix]);
      } else {
        moovBuf = await fetchRange(pos, pos + size - 1);
      }

      if (moovBuf.length < size) {
        throw new Mp4ParseError('Incomplete moov box returned by upstream');
      }
      return { ftypBuf, moovBuf };
    }

    pos += size;
  }

  throw new Mp4ParseError('MP4 moov box not found');
}

function parseRleTable(
  boxBuf: Buffer,
  signedValues = false,
): { runs: RleRun[]; totalCount: number; totalAccum: number; hasNegative: boolean } {
  if (boxBuf.length < 16) {
    return { runs: [], totalCount: 0, totalAccum: 0, hasNegative: false };
  }
  const entryCount = boxBuf.readUInt32BE(12);
  const maxEntries = Math.floor((boxBuf.length - 16) / 8);
  const safeCount = Math.min(entryCount, maxEntries);
  const runs: RleRun[] = new Array(safeCount);
  let totalCount = 0;
  let totalAccum = 0;
  let hasNegative = false;

  for (let i = 0; i < safeCount; i++) {
    const off = 16 + i * 8;
    const count = boxBuf.readUInt32BE(off);
    const rawVal = signedValues ? boxBuf.readInt32BE(off + 4) : boxBuf.readUInt32BE(off + 4);
    if (rawVal < 0) hasNegative = true;
    const startSample = totalCount;
    const endSample = startSample + count;
    const startAccum = totalAccum;
    const endAccum = startAccum + count * rawVal;
    runs[i] = { count, value: rawVal, startSample, endSample, startAccum, endAccum };
    totalCount = endSample;
    totalAccum = endAccum;
  }

  return { runs, totalCount, totalAccum, hasNegative };
}

function parseTrack(moovBuf: Buffer, trakBox: BoxSlice): ParsedTrack | null {
  const trakStart = trakBox.offset + trakBox.headerSize;
  const trakEnd = trakBox.offset + trakBox.size;

  const tkhdBox = findChildBox(moovBuf, trakStart, trakEnd, 'tkhd');
  const mdiaBox = findChildBox(moovBuf, trakStart, trakEnd, 'mdia');
  if (!tkhdBox || !mdiaBox) return null;

  const tkhdBuf = moovBuf.subarray(tkhdBox.offset, tkhdBox.offset + tkhdBox.size);
  if (tkhdBuf.length < 32) return null;
  const tkhdVer = tkhdBuf[8];
  const trackId = tkhdBuf.readUInt32BE(tkhdVer === 0 ? 20 : 28);

  const mdiaStart = mdiaBox.offset + mdiaBox.headerSize;
  const mdiaEnd = mdiaBox.offset + mdiaBox.size;
  const mdhdBox = findChildBox(moovBuf, mdiaStart, mdiaEnd, 'mdhd');
  const hdlrBox = findChildBox(moovBuf, mdiaStart, mdiaEnd, 'hdlr');
  const minfBox = findChildBox(moovBuf, mdiaStart, mdiaEnd, 'minf');
  if (!mdhdBox || !hdlrBox || !minfBox) return null;

  const hdlrBuf = moovBuf.subarray(hdlrBox.offset, hdlrBox.offset + hdlrBox.size);
  if (hdlrBuf.length < 24) return null;
  const handlerType = hdlrBuf.toString('ascii', 16, 20);
  if (handlerType !== 'vide' && handlerType !== 'soun') {
    return null;
  }

  const mdhdBuf = moovBuf.subarray(mdhdBox.offset, mdhdBox.offset + mdhdBox.size);
  if (mdhdBuf.length < 28) return null;
  const mdhdVer = mdhdBuf[8];
  const timescale = mdhdBuf.readUInt32BE(mdhdVer === 0 ? 20 : 28);
  const mdhdDuration =
    mdhdVer === 0 ? mdhdBuf.readUInt32BE(24) : Number(mdhdBuf.readBigUInt64BE(32));
  if (!timescale) return null;

  const minfStart = minfBox.offset + minfBox.headerSize;
  const minfEnd = minfBox.offset + minfBox.size;
  const vmhdOrSmhdBox = findChildBox(
    moovBuf,
    minfStart,
    minfEnd,
    handlerType === 'vide' ? 'vmhd' : 'smhd',
  );
  const stblBox = findChildBox(moovBuf, minfStart, minfEnd, 'stbl');
  if (!stblBox) return null;

  const stblStart = stblBox.offset + stblBox.headerSize;
  const stblEnd = stblBox.offset + stblBox.size;

  const stsdBox = findChildBox(moovBuf, stblStart, stblEnd, 'stsd');
  const sttsBox = findChildBox(moovBuf, stblStart, stblEnd, 'stts');
  const cttsBox = findChildBox(moovBuf, stblStart, stblEnd, 'ctts');
  const stssBox = findChildBox(moovBuf, stblStart, stblEnd, 'stss');
  const stscBox = findChildBox(moovBuf, stblStart, stblEnd, 'stsc');
  const stszBox = findChildBox(moovBuf, stblStart, stblEnd, 'stsz');
  const stz2Box = !stszBox ? findChildBox(moovBuf, stblStart, stblEnd, 'stz2') : null;
  const stcoBox = findChildBox(moovBuf, stblStart, stblEnd, 'stco');
  const co64Box = !stcoBox ? findChildBox(moovBuf, stblStart, stblEnd, 'co64') : null;

  if (!stsdBox || !sttsBox || !stscBox || (!stszBox && !stz2Box) || (!stcoBox && !co64Box)) {
    return null;
  }

  // Parse sample sizes
  let sampleCount = 0;
  let sampleSizes: Uint32Array;
  if (stszBox) {
    const b = moovBuf.subarray(stszBox.offset, stszBox.offset + stszBox.size);
    if (b.length < 20) return null;
    const uniformSize = b.readUInt32BE(12);
    sampleCount = b.readUInt32BE(16);
    if (sampleCount === 0) return null;
    sampleSizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sampleSizes.fill(uniformSize);
    } else {
      const avail = Math.min(sampleCount, Math.floor((b.length - 20) / 4));
      for (let i = 0; i < avail; i++) {
        sampleSizes[i] = b.readUInt32BE(20 + i * 4);
      }
      sampleCount = avail;
      if (avail < sampleSizes.length) sampleSizes = sampleSizes.subarray(0, avail);
    }
  } else {
    const b = moovBuf.subarray(stz2Box!.offset, stz2Box!.offset + stz2Box!.size);
    if (b.length < 20) return null;
    const fieldSize = b[15];
    sampleCount = b.readUInt32BE(16);
    if (sampleCount === 0) return null;
    sampleSizes = new Uint32Array(sampleCount);
    if (fieldSize === 16) {
      for (let i = 0; i < sampleCount && 20 + i * 2 + 2 <= b.length; i++) {
        sampleSizes[i] = b.readUInt16BE(20 + i * 2);
      }
    } else if (fieldSize === 8) {
      for (let i = 0; i < sampleCount && 20 + i < b.length; i++) {
        sampleSizes[i] = b[20 + i];
      }
    } else if (fieldSize === 4) {
      for (let i = 0; i < sampleCount && 20 + (i >> 1) < b.length; i++) {
        const byte = b[20 + (i >> 1)];
        sampleSizes[i] = i % 2 === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
      }
    }
  }

  // Parse chunk offsets (stco or co64)
  let chunkOffsets: Float64Array;
  if (stcoBox) {
    const b = moovBuf.subarray(stcoBox.offset, stcoBox.offset + stcoBox.size);
    if (b.length < 16) return null;
    const chunkCount = Math.min(b.readUInt32BE(12), Math.floor((b.length - 16) / 4));
    chunkOffsets = new Float64Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = b.readUInt32BE(16 + i * 4);
    }
  } else {
    const b = moovBuf.subarray(co64Box!.offset, co64Box!.offset + co64Box!.size);
    if (b.length < 16) return null;
    const chunkCount = Math.min(b.readUInt32BE(12), Math.floor((b.length - 16) / 8));
    chunkOffsets = new Float64Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = Number(b.readBigUInt64BE(16 + i * 8));
    }
  }

  // Parse stsc (sample-to-chunk) and compute exact byte offset per sample
  const stscBuf = moovBuf.subarray(stscBox.offset, stscBox.offset + stscBox.size);
  if (stscBuf.length < 16) return null;
  const stscCount = Math.min(stscBuf.readUInt32BE(12), Math.floor((stscBuf.length - 16) / 12));
  if (stscCount === 0 || chunkOffsets.length === 0) return null;

  const stscEntries: { firstChunk: number; samplesPerChunk: number }[] = [];
  for (let i = 0; i < stscCount; i++) {
    const off = 16 + i * 12;
    stscEntries.push({
      firstChunk: stscBuf.readUInt32BE(off),
      samplesPerChunk: stscBuf.readUInt32BE(off + 4),
    });
  }

  const sampleOffsets = new Float64Array(sampleCount);
  let sampleIdx = 0;
  let stscIdx = 0;
  for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
    const oneBasedChunk = c + 1;
    while (stscIdx + 1 < stscEntries.length && oneBasedChunk >= stscEntries[stscIdx + 1].firstChunk) {
      stscIdx++;
    }
    const samplesInChunk = stscEntries[stscIdx].samplesPerChunk;
    let fileOffset = chunkOffsets[c];
    for (let j = 0; j < samplesInChunk && sampleIdx < sampleCount; j++) {
      sampleOffsets[sampleIdx] = fileOffset;
      fileOffset += sampleSizes[sampleIdx];
      sampleIdx++;
    }
  }
  if (sampleIdx < sampleCount) {
    sampleCount = sampleIdx;
    sampleSizes = sampleSizes.subarray(0, sampleCount);
  }

  // Parse stts (sample durations)
  const sttsBuf = moovBuf.subarray(sttsBox.offset, sttsBox.offset + sttsBox.size);
  const parsedStts = parseRleTable(sttsBuf, false);
  if (!parsedStts.runs.length || parsedStts.totalCount === 0) return null;

  // Parse ctts (optional B-frame composition offsets)
  let cttsRuns: RleRun[] = [];
  let hasCtts = false;
  let hasNegativeCtts = false;
  if (cttsBox) {
    const cttsBuf = moovBuf.subarray(cttsBox.offset, cttsBox.offset + cttsBox.size);
    const cttsVer = cttsBuf[8];
    const parsedCtts = parseRleTable(cttsBuf, cttsVer === 1);
    if (parsedCtts.runs.length > 0 && parsedCtts.runs.some((r) => r.value !== 0)) {
      cttsRuns = parsedCtts.runs;
      hasCtts = true;
      hasNegativeCtts = parsedCtts.hasNegative;
    }
  }

  // Parse stss (keyframes)
  let keyframes: Uint32Array = new Uint32Array(0);
  if (handlerType === 'vide') {
    if (stssBox) {
      const stssBuf = moovBuf.subarray(stssBox.offset, stssBox.offset + stssBox.size);
      const count = stssBuf.length >= 16
        ? Math.min(stssBuf.readUInt32BE(12), Math.floor((stssBuf.length - 16) / 4))
        : 0;
      const list: number[] = [];
      let prev = -1;
      for (let i = 0; i < count; i++) {
        const idx = stssBuf.readUInt32BE(16 + i * 4) - 1;
        if (idx >= 0 && idx < sampleCount && idx > prev) {
          list.push(idx);
          prev = idx;
        }
      }
      if (list.length === 0 || list[0] !== 0) {
        list.unshift(0);
      }
      keyframes = new Uint32Array(list);
    } else {
      // No stss box => all samples are sync samples (intra-only); generate split candidates every ~2s
      const avgDelta = Math.max(1, Math.round(parsedStts.totalAccum / parsedStts.totalCount));
      const step = Math.max(1, Math.round((timescale * 2) / avgDelta));
      const list: number[] = [];
      for (let i = 0; i < sampleCount; i += step) list.push(i);
      keyframes = new Uint32Array(list);
    }
  }

  // Build clean vmhd / smhd fallback if absent
  const rawMediaHeader = vmhdOrSmhdBox
    ? Buffer.from(moovBuf.subarray(vmhdOrSmhdBox.offset, vmhdOrSmhdBox.offset + vmhdOrSmhdBox.size))
    : handlerType === 'vide'
      ? fullBox('vmhd', 0, 1, Buffer.alloc(8))
      : fullBox('smhd', 0, 0, Buffer.alloc(4));

  return {
    trackId,
    handlerType,
    timescale,
    duration: mdhdDuration || parsedStts.totalAccum,
    rawTkhd: Buffer.from(tkhdBuf),
    rawMdhd: Buffer.from(mdhdBuf),
    rawHdlr: Buffer.from(hdlrBuf),
    rawMediaHeader,
    rawStsd: Buffer.from(moovBuf.subarray(stsdBox.offset, stsdBox.offset + stsdBox.size)),
    sampleCount,
    sampleSizes,
    sampleOffsets: sampleOffsets.subarray(0, sampleCount),
    sttsRuns: parsedStts.runs,
    cttsRuns,
    hasCtts,
    hasNegativeCtts,
    keyframes,
    totalDtsDuration: parsedStts.totalAccum,
  };
}

class RleCursor {
  private runIdx = 0;

  constructor(
    private readonly runs: RleRun[],
    private readonly fallbackValue = 0,
  ) {}

  seek(sampleIndex: number): void {
    let lo = 0;
    let hi = this.runs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const run = this.runs[mid];
      if (sampleIndex < run.startSample) {
        hi = mid - 1;
      } else if (sampleIndex >= run.endSample) {
        lo = mid + 1;
      } else {
        this.runIdx = mid;
        return;
      }
    }
    this.runIdx = this.runs.length;
  }

  getAccumAt(sampleIndex: number): number {
    if (sampleIndex <= 0 || this.runs.length === 0) return 0;
    let lo = 0;
    let hi = this.runs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const run = this.runs[mid];
      if (sampleIndex < run.startSample) {
        hi = mid - 1;
      } else if (sampleIndex >= run.endSample) {
        lo = mid + 1;
      } else {
        return run.startAccum + (sampleIndex - run.startSample) * run.value;
      }
    }
    const last = this.runs[this.runs.length - 1];
    return last.endAccum;
  }

  getAt(sampleIndex: number): number {
    while (this.runIdx < this.runs.length && sampleIndex >= this.runs[this.runIdx].endSample) {
      this.runIdx++;
    }
    if (this.runIdx >= this.runs.length || sampleIndex < this.runs[this.runIdx].startSample) {
      return this.fallbackValue;
    }
    return this.runs[this.runIdx].value;
  }
}

function findAudioSampleAtTime(audio: ParsedTrack, targetSec: number): number {
  const targetDts = targetSec * audio.timescale;
  const runs = audio.sttsRuns;
  if (targetDts <= 0 || runs.length === 0) return 0;

  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const run = runs[mid];
    if (targetDts < run.startAccum) {
      hi = mid - 1;
    } else if (targetDts >= run.endAccum) {
      lo = mid + 1;
    } else {
      const offsetInRun = run.value > 0 ? Math.floor((targetDts - run.startAccum) / run.value) : 0;
      return Math.min(audio.sampleCount, run.startSample + offsetInRun);
    }
  }
  return audio.sampleCount;
}

function buildInitTrak(track: ParsedTrack): Buffer {
  // Copy tkhd, ensure track enabled flags (0x000007), zero duration
  const tkhd = Buffer.from(track.rawTkhd);
  tkhd[9] = 0x00;
  tkhd[10] = 0x00;
  tkhd[11] = 0x07;
  if (tkhd[8] === 0 && tkhd.length >= 32) {
    tkhd.writeUInt32BE(0, 28);
  } else if (tkhd[8] === 1 && tkhd.length >= 44) {
    tkhd.writeBigUInt64BE(0n, 36);
  }

  // Copy mdhd, zero duration
  const mdhd = Buffer.from(track.rawMdhd);
  if (mdhd[8] === 0 && mdhd.length >= 28) {
    mdhd.writeUInt32BE(0, 24);
  } else if (mdhd[8] === 1 && mdhd.length >= 40) {
    mdhd.writeBigUInt64BE(0n, 32);
  }

  const dinf = box(
    'dinf',
    fullBox('dref', 0, 0, u32Buf(1), fullBox('url ', 0, 1)),
  );

  const stbl = box(
    'stbl',
    track.rawStsd,
    fullBox('stts', 0, 0, u32Buf(0)),
    fullBox('stsc', 0, 0, u32Buf(0)),
    fullBox('stsz', 0, 0, u32Buf(0), u32Buf(0)),
    fullBox('stco', 0, 0, u32Buf(0)),
  );

  const minf = box('minf', track.rawMediaHeader, dinf, stbl);
  const mdia = box('mdia', mdhd, track.rawHdlr, minf);
  return box('trak', tkhd, mdia);
}

function buildInitSegment(
  rawMvhd: Buffer,
  videoTrack: ParsedTrack,
  audioTrack: ParsedTrack | null,
  movieDuration: number,
): Buffer {
  const ftyp = box(
    'ftyp',
    Buffer.from('isom', 'ascii'),
    u32Buf(0x200),
    Buffer.from('isomiso5iso6mp41', 'ascii'),
  );

  // Copy mvhd with zero duration (since duration moves into mehd / HLS #EXTINF)
  const mvhd = Buffer.from(rawMvhd);
  if (mvhd[8] === 0 && mvhd.length >= 28) {
    mvhd.writeUInt32BE(0, 24);
  } else if (mvhd[8] === 1 && mvhd.length >= 40) {
    mvhd.writeBigUInt64BE(0n, 32);
  }

  const tracks: Buffer[] = [buildInitTrak(videoTrack)];
  const trexBoxes: Buffer[] = [
    fullBox('trex', 0, 0, u32Buf(videoTrack.trackId), u32Buf(1), u32Buf(0), u32Buf(0), u32Buf(0)),
  ];

  if (audioTrack) {
    tracks.push(buildInitTrak(audioTrack));
    trexBoxes.push(
      fullBox('trex', 0, 0, u32Buf(audioTrack.trackId), u32Buf(1), u32Buf(0), u32Buf(0), u32Buf(0)),
    );
  }

  const mvex = box('mvex', fullBox('mehd', 1, 0, u64Buf(movieDuration)), ...trexBoxes);
  const moov = box('moov', mvhd, ...tracks, mvex);

  return Buffer.concat([ftyp, moov]);
}

/**
 * Parses a complete moov box and computes keyframe-aligned HLS fMP4 segments + init.mp4.
 */
export function buildMp4SegmentPlan(
  moovBuf: Buffer,
  targetSegmentSec = 6,
  totalFileSize = 0,
): Mp4SegmentPlan {
  const moovStart = moovBuf.length >= 8 && moovBuf.readUInt32BE(0) === 1 ? 16 : 8;
  const moovEnd = moovBuf.length;

  if (findChildBox(moovBuf, moovStart, moovEnd, 'mvex')) {
    throw new Mp4ParseError('MP4 is already fragmented (contains mvex)');
  }

  const mvhdBox = findChildBox(moovBuf, moovStart, moovEnd, 'mvhd');
  if (!mvhdBox) {
    throw new Mp4ParseError('MP4 mvhd box missing');
  }
  const mvhdBuf = moovBuf.subarray(mvhdBox.offset, mvhdBox.offset + mvhdBox.size);
  if (mvhdBuf.length < 28) {
    throw new Mp4ParseError('MP4 mvhd box truncated');
  }
  const mvhdVer = mvhdBuf[8];
  const movieTimescale = mvhdBuf.readUInt32BE(mvhdVer === 0 ? 20 : 28);
  const movieDuration =
    mvhdVer === 0 ? mvhdBuf.readUInt32BE(24) : Number(mvhdBuf.readBigUInt64BE(32));
  if (!movieTimescale) {
    throw new Mp4ParseError('Invalid MP4 movie timescale');
  }

  const trakBoxes = findAllChildBoxes(moovBuf, moovStart, moovEnd, 'trak');
  let videoTrack: ParsedTrack | null = null;
  let audioTrack: ParsedTrack | null = null;

  for (const trakBox of trakBoxes) {
    const parsed = parseTrack(moovBuf, trakBox);
    if (!parsed) continue;
    if (parsed.handlerType === 'vide') {
      if (!videoTrack || parsed.sampleCount > videoTrack.sampleCount) {
        videoTrack = parsed;
      }
    } else if (parsed.handlerType === 'soun') {
      if (!audioTrack || parsed.sampleCount > audioTrack.sampleCount) {
        audioTrack = parsed;
      }
    }
  }

  if (!videoTrack || videoTrack.sampleCount === 0) {
    throw new Mp4ParseError('No playable video track found in MP4');
  }

  const clampedTargetSec = Math.max(3, Math.min(15, targetSegmentSec));
  const videoDtsCursor = new RleCursor(videoTrack.sttsRuns, 1);
  const audioDtsCursor = audioTrack ? new RleCursor(audioTrack.sttsRuns, 1) : null;

  const keyframes = videoTrack.keyframes;
  const segments: SegmentSpec[] = [];
  let segStartKfIdx = 0;
  let prevAudioEnd = 0;

  while (segStartKfIdx < keyframes.length) {
    const vStart = keyframes[segStartKfIdx];
    const startDts = videoDtsCursor.getAccumAt(vStart);
    const startSec = startDts / videoTrack.timescale;

    let segEndKfIdx = segStartKfIdx + 1;
    while (segEndKfIdx < keyframes.length) {
      const nextVSample = keyframes[segEndKfIdx];
      const nextSec = videoDtsCursor.getAccumAt(nextVSample) / videoTrack.timescale;
      if (nextSec - startSec >= clampedTargetSec) {
        break;
      }
      segEndKfIdx++;
    }

    const isLast = segEndKfIdx >= keyframes.length;
    const vEnd = isLast ? videoTrack.sampleCount : keyframes[segEndKfIdx];
    const endDts = isLast
      ? videoTrack.totalDtsDuration
      : videoDtsCursor.getAccumAt(vEnd);
    const endSec = endDts / videoTrack.timescale;
    const durationSec = Math.max(0.04, endSec - startSec);

    let aStart = 0;
    let aEnd = 0;
    let audioBaseDts = 0;
    if (audioTrack && audioDtsCursor) {
      aStart = prevAudioEnd;
      aEnd = isLast ? audioTrack.sampleCount : findAudioSampleAtTime(audioTrack, endSec);
      if (aEnd < aStart) aEnd = aStart;
      audioBaseDts = audioDtsCursor.getAccumAt(aStart);
      prevAudioEnd = aEnd;
    }

    segments.push({
      index: segments.length,
      startSec,
      endSec,
      durationSec,
      videoStartSample: vStart,
      videoEndSample: vEnd,
      videoBaseDecodeTime: startDts,
      audioStartSample: aStart,
      audioEndSample: aEnd,
      audioBaseDecodeTime: audioBaseDts,
    });

    segStartKfIdx = segEndKfIdx;
  }

  const totalDurationSec = videoTrack.totalDtsDuration / videoTrack.timescale;
  const maxSegDur = segments.reduce((acc, s) => Math.max(acc, s.durationSec), clampedTargetSec);
  const effectiveMovieDuration =
    movieDuration > 0 ? movieDuration : Math.round(totalDurationSec * movieTimescale);

  const initSegment = buildInitSegment(
    mvhdBuf,
    videoTrack,
    audioTrack,
    effectiveMovieDuration,
  );

  return {
    movieTimescale,
    movieDuration: effectiveMovieDuration,
    durationSec: totalDurationSec,
    videoTrack,
    audioTrack,
    initSegment,
    segments,
    targetDurationSec: Math.max(1, Math.ceil(maxSegDur)),
    estimatedSizeBytes: totalFileSize,
  };
}

interface ByteSpan {
  start: number;
  endInclusive: number;
}

function collectMergedSpans(
  videoTrack: ParsedTrack,
  audioTrack: ParsedTrack | null,
  seg: SegmentSpec,
): ByteSpan[] {
  const rawSpans: ByteSpan[] = [];

  for (let s = seg.videoStartSample; s < seg.videoEndSample; s++) {
    const len = videoTrack.sampleSizes[s];
    if (len <= 0) continue;
    const off = videoTrack.sampleOffsets[s];
    rawSpans.push({ start: off, endInclusive: off + len - 1 });
  }

  if (audioTrack) {
    for (let s = seg.audioStartSample; s < seg.audioEndSample; s++) {
      const len = audioTrack.sampleSizes[s];
      if (len <= 0) continue;
      const off = audioTrack.sampleOffsets[s];
      rawSpans.push({ start: off, endInclusive: off + len - 1 });
    }
  }

  if (rawSpans.length === 0) return [];
  rawSpans.sort((a, b) => a.start - b.start);

  const merged: ByteSpan[] = [{ ...rawSpans[0] }];
  for (let i = 1; i < rawSpans.length; i++) {
    const cur = rawSpans[i];
    const last = merged[merged.length - 1];
    const combinedLen = Math.max(last.endInclusive, cur.endInclusive) - last.start + 1;
    if (cur.start <= last.endInclusive + 1 + MERGE_GAP_BYTES && combinedLen <= MAX_SPAN_BYTES) {
      if (cur.endInclusive > last.endInclusive) last.endInclusive = cur.endInclusive;
    } else {
      merged.push({ ...cur });
    }
  }

  return merged;
}

function copySampleDataFromSpans(
  spans: { span: ByteSpan; buf: Buffer }[],
  sampleOffsets: Float64Array,
  sampleSizes: Uint32Array,
  startSample: number,
  endSample: number,
  dest: Buffer,
  destOffset: number,
): number {
  let cursor = destOffset;
  let spanIdx = 0;

  for (let s = startSample; s < endSample; s++) {
    const size = sampleSizes[s];
    if (size === 0) continue;
    const off = sampleOffsets[s];

    // Fast path when current span matches; otherwise binary/linear lookup
    let entry = spans[spanIdx];
    if (!entry || off < entry.span.start || off + size - 1 > entry.span.endInclusive) {
      entry = spans.find(
        (candidate) =>
          off >= candidate.span.start && off + size - 1 <= candidate.span.endInclusive,
      )!;
      if (!entry) {
        throw new Mp4ParseError(`Missing fetched byte range for sample ${s} at offset ${off}`);
      }
      spanIdx = spans.indexOf(entry);
    }

    const relStart = off - entry.span.start;
    entry.buf.copy(dest, cursor, relStart, relStart + size);
    cursor += size;
  }

  return cursor - destOffset;
}

function buildKeyframesLookupSet(keyframes: Uint32Array, start: number, end: number): Set<number> {
  const set = new Set<number>();
  // Binary search first keyframe >= start
  let lo = 0;
  let hi = keyframes.length - 1;
  let idx = keyframes.length;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (keyframes[mid] >= start) {
      idx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  while (idx < keyframes.length && keyframes[idx] < end) {
    set.add(keyframes[idx]);
    idx++;
  }
  return set;
}

function buildTrackFragment(
  track: ParsedTrack,
  startSample: number,
  endSample: number,
  baseDecodeTime: number,
  isVideo: boolean,
): { traf: Buffer; trunDataOffsetPosInTraf: number; totalBytes: number } {
  const count = endSample - startSample;
  const tfhd = fullBox('tfhd', 0, 0x020000, u32Buf(track.trackId)); // default-base-is-moof
  const tfdt = fullBox('tfdt', 1, 0, u64Buf(baseDecodeTime));

  const includeCtts = isVideo && track.hasCtts;
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | 0x000400 | (includeCtts ? 0x000800 : 0);
  const trunVersion = includeCtts && track.hasNegativeCtts ? 1 : 0;

  const entrySize = includeCtts ? 16 : 12;
  const trunPayload = Buffer.allocUnsafe(8 + count * entrySize);
  trunPayload.writeUInt32BE(count, 0);
  trunPayload.writeInt32BE(0, 4); // data_offset placeholder

  const sttsCursor = new RleCursor(track.sttsRuns, 1);
  sttsCursor.seek(startSample);
  const cttsCursor = includeCtts ? new RleCursor(track.cttsRuns, 0) : null;
  cttsCursor?.seek(startSample);
  const syncSet = isVideo ? buildKeyframesLookupSet(track.keyframes, startSample, endSample) : null;

  let totalBytes = 0;
  let pos = 8;
  for (let s = startSample; s < endSample; s++) {
    const dur = Math.max(1, sttsCursor.getAt(s));
    const size = track.sampleSizes[s];
    totalBytes += size;
    const isSync = !isVideo || syncSet!.has(s);
    const flags = isSync ? 0x02000000 : 0x01010000;

    trunPayload.writeUInt32BE(dur >>> 0, pos);
    trunPayload.writeUInt32BE(size >>> 0, pos + 4);
    trunPayload.writeUInt32BE(flags >>> 0, pos + 8);
    if (includeCtts && cttsCursor) {
      const cttsVal = cttsCursor.getAt(s);
      if (trunVersion === 1) {
        trunPayload.writeInt32BE(cttsVal, pos + 12);
      } else {
        trunPayload.writeUInt32BE(Math.max(0, cttsVal) >>> 0, pos + 12);
      }
    }
    pos += entrySize;
  }

  const trun = fullBox('trun', trunVersion, trunFlags, trunPayload);
  const trunOffsetInTraf = 8 + tfhd.length + tfdt.length;
  const traf = box('traf', tfhd, tfdt, trun);

  // trun data_offset sits at +16 inside trun (8 box hdr + 4 fullbox + 4 sample_count)
  return {
    traf,
    trunDataOffsetPosInTraf: trunOffsetInTraf + 16,
    totalBytes,
  };
}

/**
 * Fetches only the minimal byte ranges for segment `segIndex` and produces a CMAF .m4s fragment.
 */
export async function buildMediaSegment(
  plan: Mp4SegmentPlan,
  segIndex: number,
  fetchRange: RangeFetcher,
): Promise<Buffer> {
  const seg = plan.segments[segIndex];
  if (!seg) {
    throw new Mp4ParseError(`Segment ${segIndex} out of bounds`, false);
  }

  const spans = collectMergedSpans(plan.videoTrack, plan.audioTrack, seg);
  const fetched = await Promise.all(
    spans.map(async (span) => ({
      span,
      buf: await fetchRange(span.start, span.endInclusive),
    })),
  );

  const mfhd = fullBox('mfhd', 0, 0, u32Buf(segIndex + 1));

  const trafParts: Buffer[] = [];
  const videoFrag = buildTrackFragment(
    plan.videoTrack,
    seg.videoStartSample,
    seg.videoEndSample,
    seg.videoBaseDecodeTime,
    true,
  );
  const videoTrafOffsetInMoof = 8 + mfhd.length;
  trafParts.push(videoFrag.traf);

  let audioFrag: ReturnType<typeof buildTrackFragment> | null = null;
  let audioTrafOffsetInMoof = 0;
  if (plan.audioTrack && seg.audioEndSample > seg.audioStartSample) {
    audioFrag = buildTrackFragment(
      plan.audioTrack,
      seg.audioStartSample,
      seg.audioEndSample,
      seg.audioBaseDecodeTime,
      false,
    );
    audioTrafOffsetInMoof = videoTrafOffsetInMoof + videoFrag.traf.length;
    trafParts.push(audioFrag.traf);
  }

  const moof = box('moof', mfhd, ...trafParts);

  // Patch data_offset values (relative to start of moof, pointing past mdat's 8-byte header)
  moof.writeInt32BE(moof.length + 8, videoTrafOffsetInMoof + videoFrag.trunDataOffsetPosInTraf);
  if (audioFrag) {
    moof.writeInt32BE(
      moof.length + 8 + videoFrag.totalBytes,
      audioTrafOffsetInMoof + audioFrag.trunDataOffsetPosInTraf,
    );
  }

  const totalPayload = videoFrag.totalBytes + (audioFrag?.totalBytes || 0);
  const mdat = Buffer.allocUnsafe(8 + totalPayload);
  mdat.writeUInt32BE(8 + totalPayload, 0);
  mdat.write('mdat', 4, 4, 'ascii');

  let mdatPos = 8;
  mdatPos += copySampleDataFromSpans(
    fetched,
    plan.videoTrack.sampleOffsets,
    plan.videoTrack.sampleSizes,
    seg.videoStartSample,
    seg.videoEndSample,
    mdat,
    mdatPos,
  );
  if (audioFrag && plan.audioTrack) {
    copySampleDataFromSpans(
      fetched,
      plan.audioTrack.sampleOffsets,
      plan.audioTrack.sampleSizes,
      seg.audioStartSample,
      seg.audioEndSample,
      mdat,
      mdatPos,
    );
  }

  const styp = box(
    'styp',
    Buffer.from('msdh', 'ascii'),
    u32Buf(0),
    Buffer.from('msdhmsix', 'ascii'),
  );

  return Buffer.concat([styp, moof, mdat]);
}
