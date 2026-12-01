/**
 * Pure-JS TrueType/OpenType (TTF/OTF) -> Microsoft Embedded OpenType (EOT v2.2 / .fntdata) encoder.
 *
 * Produces uncompressed Microsoft EOT v2.2 binaries (`Version=0x00020002`, `MagicNumber=0x504C`,
 * `Flags=0x00000000`) by reading SFNT `head`, `OS/2`, and `name` tables, suitable for PowerPoint
 * `ppt/fonts/fontN.fntdata` embedding.
 */

export const EOT_VERSION_2_2 = 0x00020002;
export const EOT_MAGIC_NUMBER = 0x504c;
export const EOT_FLAGS_UNCOMPRESSED = 0x00000000;
export const EOT_EMPTY_ROOT_CHECKSUM = 0x50475342;
export const EOT_DEFAULT_CHARSET = 0x01;
export const EOT_DEFAULT_EUDC_CODEPAGE = 0x000004e4; // 1252

const VALID_SFNT_VERSIONS = new Set([
  0x00010000, // TrueType
  0x4f54544f, // 'OTTO' (OpenType CFF)
  0x74727565, // 'true' (Apple TrueType)
  0x74797031, // 'typ1'
]);

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new TypeError("Font data must be a Buffer, Uint8Array, or ArrayBuffer");
}

function decodeUtf16BE(buf, start, length) {
  const evenLen = length - (length % 2);
  const swapped = Buffer.allocUnsafe(evenLen);
  for (let i = 0; i < evenLen; i += 2) {
    swapped[i] = buf[start + i + 1];
    swapped[i + 1] = buf[start + i];
  }
  return swapped.toString("utf16le").replace(/\0+$/g, "");
}

function encodeEotUtf16Field(text) {
  const strBuf = Buffer.from(String(text || ""), "utf16le");
  const out = Buffer.allocUnsafe(4 + strBuf.length);
  out.writeUInt16LE(0, 0); // Padding (0x0000)
  out.writeUInt16LE(strBuf.length, 2); // Byte length (excluding NUL)
  strBuf.copy(out, 4);
  return out;
}

/**
 * Check whether a buffer is already a valid Microsoft EOT (`.fntdata`) payload.
 */
export function isEotBuffer(input) {
  const buf = toBuffer(input);
  if (buf.length < 82) return false;
  const eotSize = buf.readUInt32LE(0);
  const fontDataSize = buf.readUInt32LE(4);
  const version = buf.readUInt32LE(8);
  const magic = buf.readUInt16LE(34);
  if (magic !== EOT_MAGIC_NUMBER) return false;
  if (version !== 0x00010000 && version !== 0x00020001 && version !== EOT_VERSION_2_2) return false;
  if (eotSize > buf.length || fontDataSize > eotSize) return false;
  return true;
}

/**
 * Parse SFNT (`head`, `OS/2`, `name`) metadata from raw TTF/OTF bytes.
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input
 * @param {{ familyName?: string, preferredFamily?: string }} [options]
 */
export function parseTtfMetadata(input, options = {}) {
  const buf = toBuffer(input);
  if (buf.length < 12) {
    throw new Error(`Invalid TTF/OTF buffer: too short (${buf.length} bytes)`);
  }
  const sfntVersion = buf.readUInt32BE(0);
  if (!VALID_SFNT_VERSIONS.has(sfntVersion)) {
    throw new Error(`Invalid SFNT header signature: 0x${sfntVersion.toString(16).padStart(8, "0")}`);
  }
  const numTables = buf.readUInt16BE(4);
  if (12 + numTables * 16 > buf.length) {
    throw new Error("Invalid TTF/OTF buffer: truncated table directory");
  }

  const tables = new Map();
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = buf.subarray(rec, rec + 4).toString("ascii");
    const offset = buf.readUInt32BE(rec + 8);
    const length = buf.readUInt32BE(rec + 12);
    if (offset + length <= buf.length) {
      tables.set(tag, { offset, length });
    }
  }

  // 1. `head` table
  let checkSumAdjustment = 0;
  let headItalic = false;
  const head = tables.get("head");
  if (head && head.length >= 54) {
    checkSumAdjustment = buf.readUInt32BE(head.offset + 8);
    const macStyle = buf.readUInt16BE(head.offset + 44);
    headItalic = Boolean(macStyle & 0x0002);
  }

  // 2. `OS/2` table
  let weight = 400;
  let fsType = 0;
  const panose = new Uint8Array(10);
  let unicodeRanges = [0, 0, 0, 0];
  let codePageRanges = [0, 0];
  let os2Italic = false;

  const os2 = tables.get("OS/2");
  if (os2 && os2.length >= 68) {
    const version = buf.readUInt16BE(os2.offset);
    weight = buf.readUInt16BE(os2.offset + 4) || 400;
    fsType = buf.readUInt16BE(os2.offset + 8);
    panose.set(buf.subarray(os2.offset + 32, os2.offset + 42));
    unicodeRanges = [
      buf.readUInt32BE(os2.offset + 42),
      buf.readUInt32BE(os2.offset + 46),
      buf.readUInt32BE(os2.offset + 50),
      buf.readUInt32BE(os2.offset + 54),
    ];
    const fsSelection = buf.readUInt16BE(os2.offset + 62);
    os2Italic = Boolean(fsSelection & 0x0001);
    if (version >= 1 && os2.length >= 86) {
      codePageRanges = [
        buf.readUInt32BE(os2.offset + 78),
        buf.readUInt32BE(os2.offset + 82),
      ];
    }
  }

  // 3. `name` table
  const recordsById = new Map();
  const nameTbl = tables.get("name");
  if (nameTbl && nameTbl.length >= 6) {
    const count = buf.readUInt16BE(nameTbl.offset + 2);
    const stringOffset = buf.readUInt16BE(nameTbl.offset + 4);
    const storageStart = nameTbl.offset + stringOffset;
    for (let i = 0; i < count; i += 1) {
      const rec = nameTbl.offset + 6 + i * 12;
      if (rec + 12 > nameTbl.offset + nameTbl.length) break;
      const platformID = buf.readUInt16BE(rec);
      const encodingID = buf.readUInt16BE(rec + 2);
      const languageID = buf.readUInt16BE(rec + 4);
      const nameID = buf.readUInt16BE(rec + 6);
      const len = buf.readUInt16BE(rec + 8);
      const strOff = buf.readUInt16BE(rec + 10);
      if (nameID !== 1 && nameID !== 2 && nameID !== 4 && nameID !== 5 && nameID !== 16 && nameID !== 17) {
        continue;
      }
      const absStart = storageStart + strOff;
      if (absStart + len > buf.length || len === 0) continue;

      let text = "";
      let rank = 99;
      if (platformID === 3 && (encodingID === 1 || encodingID === 10)) {
        text = decodeUtf16BE(buf, absStart, len);
        rank = languageID === 0x0409 ? 1 : 2;
      } else if (platformID === 0) {
        text = decodeUtf16BE(buf, absStart, len);
        rank = 3;
      } else if (platformID === 1 && encodingID === 0) {
        text = buf.subarray(absStart, absStart + len).toString("latin1").replace(/\0+$/g, "");
        rank = languageID === 0 ? 4 : 5;
      } else {
        continue;
      }
      if (!text) continue;
      if (!recordsById.has(nameID)) recordsById.set(nameID, []);
      recordsById.get(nameID).push({ platformID, languageID, rank, text });
    }
  }

  let preferredLang = null;
  const preferredFamily = typeof options.preferredFamily === "string" ? options.preferredFamily.trim() : "";
  if (preferredFamily) {
    const familyRecs = [...(recordsById.get(1) || []), ...(recordsById.get(16) || [])];
    const matched = familyRecs.find((r) => r.text === preferredFamily)
      || familyRecs.find((r) => r.text.toLowerCase() === preferredFamily.toLowerCase());
    if (matched) preferredLang = { platformID: matched.platformID, languageID: matched.languageID };
  }

  const pickName = (id) => {
    const list = recordsById.get(id);
    if (!list || list.length === 0) return "";
    if (preferredLang) {
      const langHit = list.find(
        (r) => r.platformID === preferredLang.platformID && r.languageID === preferredLang.languageID,
      );
      if (langHit) return langHit.text;
    }
    const sorted = [...list].sort((a, b) => a.rank - b.rank);
    return sorted[0].text;
  };

  const rawFamily = pickName(1) || pickName(16) || "Unknown";
  const familyName = (typeof options.familyName === "string" && options.familyName.trim())
    ? options.familyName.trim()
    : rawFamily;
  const styleName = pickName(2) || pickName(17) || "Regular";
  const versionName = pickName(5) || "Version 1.0";
  const pickedFull = pickName(4);
  const fullName = pickedFull || (styleName && styleName !== "Regular" ? `${familyName} ${styleName}` : familyName);

  return {
    familyName,
    styleName,
    versionName,
    fullName,
    weight,
    italic: os2Italic || headItalic,
    fsType,
    panose,
    unicodeRanges,
    codePageRanges,
    checkSumAdjustment,
    charset: EOT_DEFAULT_CHARSET,
  };
}

/**
 * Encode raw TTF/OTF bytes into an uncompressed Microsoft EOT v2.2 (`.fntdata`) Uint8Array.
 * If the input is already a valid EOT buffer, returns a copy without re-wrapping.
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input
 * @param {{ familyName?: string, preferredFamily?: string }} [options]
 * @returns {Uint8Array}
 */
export function ttfToEot(input, options = {}) {
  const fontBuf = toBuffer(input);
  if (isEotBuffer(fontBuf)) {
    return new Uint8Array(fontBuf);
  }

  const meta = parseTtfMetadata(fontBuf, options);

  const familyField = encodeEotUtf16Field(meta.familyName);
  const styleField = encodeEotUtf16Field(meta.styleName);
  const versionField = encodeEotUtf16Field(meta.versionName);
  const fullNameField = encodeEotUtf16Field(meta.fullName);
  const rootField = encodeEotUtf16Field(""); // empty RootString -> allowed anywhere

  // EOT v2.2 tail after RootString:
  // RootStringCheckSum (4) + EUDCCodePage (4) + Padding6 (2) + SignatureSize (2) + EUDCFlags (4) + EUDCFontSize (4) = 20 bytes
  const v22Tail = Buffer.alloc(20);
  v22Tail.writeUInt32LE(EOT_EMPTY_ROOT_CHECKSUM, 0);
  v22Tail.writeUInt32LE(EOT_DEFAULT_EUDC_CODEPAGE, 4);
  v22Tail.writeUInt16LE(0, 8); // Padding6
  v22Tail.writeUInt16LE(0, 10); // SignatureSize
  v22Tail.writeUInt32LE(0, 12); // EUDCFlags
  v22Tail.writeUInt32LE(0, 16); // EUDCFontSize

  const fixedHeader = Buffer.alloc(80);
  const variableHeaderLen = familyField.length + styleField.length + versionField.length
    + fullNameField.length + rootField.length + v22Tail.length;
  const headerLen = fixedHeader.length + variableHeaderLen;
  const eotSize = headerLen + fontBuf.length;

  fixedHeader.writeUInt32LE(eotSize, 0);
  fixedHeader.writeUInt32LE(fontBuf.length, 4);
  fixedHeader.writeUInt32LE(EOT_VERSION_2_2, 8);
  fixedHeader.writeUInt32LE(EOT_FLAGS_UNCOMPRESSED, 12);
  Buffer.from(meta.panose).copy(fixedHeader, 16);
  fixedHeader.writeUInt8(meta.charset, 26);
  fixedHeader.writeUInt8(meta.italic ? 1 : 0, 27);
  fixedHeader.writeUInt32LE(meta.weight >>> 0, 28);
  fixedHeader.writeUInt16LE(meta.fsType & 0xffff, 32);
  fixedHeader.writeUInt16LE(EOT_MAGIC_NUMBER, 34);
  fixedHeader.writeUInt32LE(meta.unicodeRanges[0] >>> 0, 36);
  fixedHeader.writeUInt32LE(meta.unicodeRanges[1] >>> 0, 40);
  fixedHeader.writeUInt32LE(meta.unicodeRanges[2] >>> 0, 44);
  fixedHeader.writeUInt32LE(meta.unicodeRanges[3] >>> 0, 48);
  fixedHeader.writeUInt32LE(meta.codePageRanges[0] >>> 0, 52);
  fixedHeader.writeUInt32LE(meta.codePageRanges[1] >>> 0, 56);
  fixedHeader.writeUInt32LE(meta.checkSumAdjustment >>> 0, 60);
  // Reserved1..4 at bytes 64..79 are already zero-filled by Buffer.alloc(80).

  const combined = Buffer.concat([
    fixedHeader,
    familyField,
    styleField,
    versionField,
    fullNameField,
    rootField,
    v22Tail,
    fontBuf,
  ]);
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
}

/**
 * Parse a Microsoft EOT (`.fntdata`) header for inspection and verification.
 */
export function parseEotHeader(input) {
  const buf = toBuffer(input);
  if (buf.length < 82) throw new Error("EOT buffer too short");
  const eotSize = buf.readUInt32LE(0);
  const fontDataSize = buf.readUInt32LE(4);
  const version = buf.readUInt32LE(8);
  const flags = buf.readUInt32LE(12);
  const panose = [...buf.subarray(16, 26)];
  const charset = buf.readUInt8(26);
  const italic = Boolean(buf.readUInt8(27));
  const weight = buf.readUInt32LE(28);
  const fsType = buf.readUInt16LE(32);
  const magicNumber = buf.readUInt16LE(34);
  const unicodeRanges = [
    buf.readUInt32LE(36),
    buf.readUInt32LE(40),
    buf.readUInt32LE(44),
    buf.readUInt32LE(48),
  ];
  const codePageRanges = [buf.readUInt32LE(52), buf.readUInt32LE(56)];
  const checkSumAdjustment = buf.readUInt32LE(60);

  let offset = 80;
  const readUtf16Field = () => {
    if (offset + 4 > buf.length) throw new Error("Truncated EOT string field");
    offset += 2; // padding
    const byteLen = buf.readUInt16LE(offset);
    offset += 2;
    if (offset + byteLen > buf.length) throw new Error("Truncated EOT string payload");
    const str = buf.subarray(offset, offset + byteLen).toString("utf16le");
    offset += byteLen;
    return str;
  };

  const familyName = readUtf16Field();
  const styleName = readUtf16Field();
  const versionName = readUtf16Field();
  const fullName = readUtf16Field();

  let rootString = "";
  let rootStringCheckSum = 0;
  let eudcCodePage = 0;
  if (version === 0x00020001 || version === EOT_VERSION_2_2) {
    rootString = readUtf16Field();
  }
  if (version === EOT_VERSION_2_2) {
    rootStringCheckSum = buf.readUInt32LE(offset); offset += 4;
    eudcCodePage = buf.readUInt32LE(offset); offset += 4;
    offset += 2; // Padding6
    const sigSize = buf.readUInt16LE(offset); offset += 2 + sigSize;
    offset += 4; // EUDCFlags
    const eudcFontSize = buf.readUInt32LE(offset); offset += 4 + eudcFontSize;
  }

  return {
    eotSize,
    fontDataSize,
    version,
    flags,
    panose,
    charset,
    italic,
    weight,
    fsType,
    magicNumber,
    unicodeRanges,
    codePageRanges,
    checkSumAdjustment,
    familyName,
    styleName,
    versionName,
    fullName,
    rootString,
    rootStringCheckSum,
    eudcCodePage,
    headerLength: offset,
  };
}
