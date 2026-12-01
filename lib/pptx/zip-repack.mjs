import { inflateRawSync, deflateRawSync } from "node:zlib";

// Precomputed standard IEEE 802.3 CRC-32 table (works on Node 18+, no native addons).
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const SIG_LFH = 0x04034b50;
const SIG_CDH = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOC = 0x07064b50;

function findEocd(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) return pos;
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory not found");
}

function readUInt64LE(buf, offset) {
  const lo = buf.readUInt32LE(offset);
  const hi = buf.readUInt32LE(offset + 4);
  return hi * 0x100000000 + lo;
}

function parseZip64Extra(extra, needUncomp, needComp, needOffset) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos);
    const dataSize = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (headerId === 0x0001 && pos + dataSize <= extra.length) {
      let cur = pos;
      const out = {};
      if (needUncomp && cur + 8 <= pos + dataSize) { out.uncompressedSize = readUInt64LE(extra, cur); cur += 8; }
      if (needComp && cur + 8 <= pos + dataSize) { out.compressedSize = readUInt64LE(extra, cur); cur += 8; }
      if (needOffset && cur + 8 <= pos + dataSize) { out.localHeaderOffset = readUInt64LE(extra, cur); cur += 8; }
      return out;
    }
    pos += dataSize;
  }
  return {};
}

export function parseZipEntries(inputBuffer) {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer);
  const eocdPos = findEocd(buf);
  let totalEntries = buf.readUInt16LE(eocdPos + 10);
  let cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  const commentLen = buf.readUInt16LE(eocdPos + 20);
  const archiveComment = buf.subarray(eocdPos + 22, eocdPos + 22 + commentLen);

  if ((totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocdPos >= 20) {
    const locPos = eocdPos - 20;
    if (buf.readUInt32LE(locPos) === SIG_ZIP64_LOC) {
      const z64Pos = readUInt64LE(buf, locPos + 8);
      if (z64Pos + 56 <= buf.length && buf.readUInt32LE(z64Pos) === SIG_ZIP64_EOCD) {
        totalEntries = readUInt64LE(buf, z64Pos + 32);
        cdSize = readUInt64LE(buf, z64Pos + 40);
        cdOffset = readUInt64LE(buf, z64Pos + 48);
      }
    }
  }

  const entries = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries && pos < cdEnd; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== SIG_CDH) {
      throw new Error(`Invalid ZIP central directory header at offset ${pos}`);
    }
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const versionNeeded = buf.readUInt16LE(pos + 6);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    const entryCrc = buf.readUInt32LE(pos + 16);
    let compSize = buf.readUInt32LE(pos + 20);
    let uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const entryCommentLen = buf.readUInt16LE(pos + 32);
    const diskStart = buf.readUInt16LE(pos + 34);
    const internalAttr = buf.readUInt16LE(pos + 36);
    const externalAttr = buf.readUInt32LE(pos + 38);
    let localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
    const extraBytes = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    const commentBytes = buf.subarray(pos + 46 + nameLen + extraLen, pos + 46 + nameLen + extraLen + entryCommentLen);
    const cdHeaderRaw = buf.subarray(pos, pos + 46 + nameLen + extraLen + entryCommentLen);

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      const z64 = parseZip64Extra(extraBytes, uncompSize === 0xffffffff, compSize === 0xffffffff, localHeaderOffset === 0xffffffff);
      if (z64.uncompressedSize !== undefined) uncompSize = z64.uncompressedSize;
      if (z64.compressedSize !== undefined) compSize = z64.compressedSize;
      if (z64.localHeaderOffset !== undefined) localHeaderOffset = z64.localHeaderOffset;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== SIG_LFH) {
      throw new Error(`Invalid ZIP local header at offset ${localHeaderOffset}`);
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataOffset + compSize > buf.length) {
      throw new Error(`Truncated ZIP entry payload for ${nameBytes.toString("utf8")}`);
    }

    entries.push({
      name: nameBytes.toString("utf8"),
      nameBytes,
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      modTime,
      modDate,
      crc32: entryCrc,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      extraBytes,
      commentBytes,
      diskStart,
      internalAttr,
      externalAttr,
      localHeaderOffset,
      lfhRaw: buf.subarray(localHeaderOffset, dataOffset),
      compressedData: buf.subarray(dataOffset, dataOffset + compSize),
      cdHeaderRaw,
    });
    pos += 46 + nameLen + extraLen + entryCommentLen;
  }

  return { entries, archiveComment };
}

export function extractZipEntry(entry) {
  if (entry.flags & 0x1) {
    throw new Error(`Encrypted ZIP entry is not supported: ${entry.name}`);
  }
  if (entry.method === 0) return Buffer.from(entry.compressedData);
  if (entry.method === 8) return inflateRawSync(entry.compressedData);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

export function checkZipIntegrity(inputBuffer) {
  const { entries } = parseZipEntries(inputBuffer);
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    try {
      const data = extractZipEntry(entry);
      if (data.length !== entry.uncompressedSize) return entry.name;
      if (crc32(data) !== entry.crc32) return entry.name;
    } catch {
      return entry.name;
    }
  }
  return null;
}

/**
 * Repack a ZIP buffer, replacing only entries present in `replacements` (Map or plain object of name -> Buffer|Uint8Array|string).
 * Every untouched entry keeps its exact original Local File Header, compressed bytes, method, flags, timestamps, extra, and attributes.
 */
export function repackZip(inputBuffer, replacements) {
  const replaceMap = replacements instanceof Map
    ? replacements
    : new Map(Object.entries(replacements || {}));
  const { entries, archiveComment } = parseZipEntries(inputBuffer);

  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const entry of entries) {
    if (entry.flags & 0x1) {
      throw new Error(`Refusing to rewrite archive with encrypted entry: ${entry.name}`);
    }
    const localOffset = offset;

    if (!replaceMap.has(entry.name)) {
      // Untouched: copy LFH + compressed payload verbatim; strip data descriptor flag only if LFH sizes are zero?
      // Wait: if original used data descriptor (bit 3 = 0x08), we must keep data descriptor bytes OR rewrite LFH sizes with bit 3 cleared.
      if (entry.flags & 0x08) {
        const lfh = Buffer.from(entry.lfhRaw);
        lfh.writeUInt16LE(entry.flags & ~0x08, 6);
        lfh.writeUInt32LE(entry.crc32, 14);
        lfh.writeUInt32LE(entry.compressedSize, 18);
        lfh.writeUInt32LE(entry.uncompressedSize, 22);
        localChunks.push(lfh, entry.compressedData);
        offset += lfh.length + entry.compressedData.length;

        const cd = Buffer.from(entry.cdHeaderRaw);
        cd.writeUInt16LE(entry.flags & ~0x08, 8);
        cd.writeUInt32LE(localOffset, 42);
        cdChunks.push(cd);
      } else {
        localChunks.push(entry.lfhRaw, entry.compressedData);
        offset += entry.lfhRaw.length + entry.compressedData.length;

        const cd = Buffer.from(entry.cdHeaderRaw);
        cd.writeUInt32LE(localOffset, 42);
        cdChunks.push(cd);
      }
      continue;
    }

    const replacement = replaceMap.get(entry.name);
    const rawBytes = typeof replacement === "string"
      ? Buffer.from(replacement, "utf8")
      : Buffer.from(replacement);
    const method = entry.method === 0 ? 0 : 8;
    const compressed = method === 0 ? rawBytes : deflateRawSync(rawBytes, { level: 6 });
    const entryCrc = crc32(rawBytes);
    const flags = entry.flags & ~0x08; // sizes written upfront in LFH

    const lfh = Buffer.alloc(30 + entry.nameBytes.length);
    lfh.writeUInt32LE(SIG_LFH, 0);
    lfh.writeUInt16LE(Math.max(entry.versionNeeded, 20), 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(entry.modTime, 10);
    lfh.writeUInt16LE(entry.modDate, 12);
    lfh.writeUInt32LE(entryCrc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(rawBytes.length, 22);
    lfh.writeUInt16LE(entry.nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28);
    entry.nameBytes.copy(lfh, 30);

    localChunks.push(lfh, compressed);
    offset += lfh.length + compressed.length;

    const cd = Buffer.alloc(46 + entry.nameBytes.length + entry.commentBytes.length);
    cd.writeUInt32LE(SIG_CDH, 0);
    cd.writeUInt16LE(entry.versionMadeBy, 4);
    cd.writeUInt16LE(Math.max(entry.versionNeeded, 20), 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(entry.modTime, 12);
    cd.writeUInt16LE(entry.modDate, 14);
    cd.writeUInt32LE(entryCrc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(rawBytes.length, 24);
    cd.writeUInt16LE(entry.nameBytes.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(entry.commentBytes.length, 32);
    cd.writeUInt16LE(entry.diskStart, 34);
    cd.writeUInt16LE(entry.internalAttr, 36);
    cd.writeUInt32LE(entry.externalAttr, 38);
    cd.writeUInt32LE(localOffset, 42);
    entry.nameBytes.copy(cd, 46);
    entry.commentBytes.copy(cd, 46 + entry.nameBytes.length);
    cdChunks.push(cd);
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22 + archiveComment.length);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(archiveComment.length, 20);
  archiveComment.copy(eocd, 22);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}
