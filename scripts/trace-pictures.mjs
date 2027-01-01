/**
 * The pictures of a Playwright trace, and nothing else of it.
 *
 * A trace also keeps what the page logged, the addresses of its failed requests, and
 * what the runner read from it. On a signed-in page each of these can hold what signs
 * in, and a trace is passed on with the rest of the evidence. What stays is named
 * here, so that anything a later Playwright adds stays out. `playwright show-trace`
 * opens the result.
 */
import { gzipSync, inflateRawSync } from "node:zlib";

/** The lines of a trace that stay, and the fields of each. */
const KEPT = {
  "context-options": ["type", "version", "origin", "browserName", "playwrightVersion", "platform", "sdkLanguage", "wallTime", "monotonicTime"],
  "screencast-frame": ["type", "pageId", "sha1", "width", "height", "timestamp", "frameSwapWallTime"],
};

const LINES = "trace.trace";

/**
 * @param {Buffer} trace the zip that Playwright wrote
 * @returns {Buffer} a zip with the pictures and their times
 */
export function keepPictures(trace) {
  const files = new Map(readZip(trace).map(file => [file.name, file]));
  const lines = unpack(files.get(LINES)).toString().split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(({ type }) => Object.hasOwn(KEPT, type))
    .map(line => Object.fromEntries(KEPT[line.type].map(field => [field, line[field]])));
  const pictures = new Set(lines.map(({ sha1 }) => files.get(`resources/${sha1}`)).filter(Boolean));
  return writeZip([pack(LINES, lines.map(line => JSON.stringify(line)).join("\n")), ...pictures]);
}

const DEFLATED = 8;

/** @typedef {{ name: string, method: number, checksum: number, size: number, packed: Buffer }} ZipFile */

/** @param {ZipFile} file */
function unpack({ method, packed }) {
  return method === DEFLATED ? inflateRawSync(packed) : packed;
}

/** @returns {ZipFile} */
function pack(name, text) {
  // Gzip packs as a zip does, and ends with the checksum that a zip needs.
  const gzip = gzipSync(text);
  return { name, method: DEFLATED, checksum: gzip.readUInt32LE(gzip.length - 8), size: Buffer.byteLength(text), packed: gzip.subarray(10, -8) };
}

const FILE = 0x04034b50;
const ENTRY = 0x02014b50;
const END = 0x06054b50;

const u16 = value => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
const u32 = value => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

/**
 * The files of a zip as the list at its end names them. In front of a file its
 * size can be missing.
 *
 * @param {Buffer} zip
 * @returns {ZipFile[]}
 */
function readZip(zip) {
  const end = zip.lastIndexOf(u32(END));
  if (end < 0) throw new Error("Playwright did not write a zip file.");
  let at = zip.readUInt32LE(end + 16);
  return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
    const [nameLength, extraLength, commentLength] = [28, 30, 32].map(offset => zip.readUInt16LE(at + offset));
    const file = zip.readUInt32LE(at + 42);
    const start = file + 30 + zip.readUInt16LE(file + 26) + zip.readUInt16LE(file + 28);
    const entry = {
      name: zip.toString("utf8", at + 46, at + 46 + nameLength),
      method: zip.readUInt16LE(at + 10),
      checksum: zip.readUInt32LE(at + 16),
      size: zip.readUInt32LE(at + 24),
      packed: zip.subarray(start, start + zip.readUInt32LE(at + 20)),
    };
    at += 46 + nameLength + extraLength + commentLength;
    return entry;
  });
}

const NEEDS_VERSION = u16(20);
const NO_FLAGS = u16(0);
/** Midnight of the first day that a zip can name, 1 January 1980. */
const NO_TIME = Buffer.concat([u16(0), u16(0x21)]);

/**
 * @param {ZipFile[]} files
 * @returns {Buffer}
 */
function writeZip(files) {
  const contents = [];
  const entries = [];
  let written = 0;
  for (const { name, method, checksum, size, packed } of files) {
    const path = Buffer.from(name);
    const facts = Buffer.concat([
      NEEDS_VERSION, NO_FLAGS, u16(method), NO_TIME, u32(checksum), u32(packed.length), u32(size), u16(path.length), u16(0),
    ]);
    const content = Buffer.concat([u32(FILE), facts, path, packed]);
    contents.push(content);
    entries.push(u32(ENTRY), NEEDS_VERSION, facts, Buffer.alloc(10), u32(written), path);
    written += content.length;
  }
  const list = Buffer.concat(entries);
  const count = u16(files.length);
  return Buffer.concat([...contents, list, u32(END), u32(0), count, count, u32(list.length), u32(written), u16(0)]);
}
