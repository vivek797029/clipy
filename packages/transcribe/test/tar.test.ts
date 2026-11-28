import { describe, expect, it } from "vitest";
import { readTar } from "../src/tar.js";

const BLOCK = 512;

/** 127 characters: too long for the 100-byte name field of a tar header. */
const LONG_NAME = `${"folder/".repeat(16)}model.int8.onnx`;

/** A tar header block with a valid checksum, so `tar -tvf` reads these archives too. */
function header(name: string, size: number, type: string, opts: { prefix?: string; gnu?: boolean } = {}): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100);
  h.write(type === "5" ? "0000755\0" : "0000644\0", 100); // mode
  h.write("0000000\0", 108); // uid
  h.write("0000000\0", 116); // gid
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("15110762400\0", 136); // mtime
  h.write(type, 156);
  if (opts.gnu) {
    h.write("ustar  ", 257); // GNU tar's magic
  } else {
    h.write("ustar", 257); // POSIX ustar's magic, then its version
    h.write("00", 263);
  }
  if (opts.prefix) h.write(opts.prefix, 345, 155);
  h.fill(" ", 148, 156); // the checksum is summed with its own field read as spaces
  const sum = h.reduce((total, byte) => total + byte, 0);
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

/** One archive member: its header, then its data padded out to whole blocks. */
function member(name: string, data: string | Buffer, type: string, opts?: { prefix?: string; gnu?: boolean }): Buffer {
  const body = Buffer.from(data);
  const padding = Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK);
  return Buffer.concat([header(name, body.length, type, opts), body, padding]);
}

const file = (name: string, data: string | Buffer, opts?: { prefix?: string }) => member(name, data, "0", opts);

const dir = (name: string) => member(name, "", "5");

/** What GNU tar writes before a member whose name does not fit its header. */
const gnuLongName = (name: string) => member("././@LongLink", `${name}\0`, "L", { gnu: true });

/** One pax record, `<length> <key>=<value>\n`, where the length counts its own digits. */
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  const bytes = Buffer.byteLength(rest);
  let length = bytes;
  while (length !== bytes + String(length).length) length = bytes + String(length).length;
  return `${length}${rest}`;
}

/** A pax header: type x applies to the next member, type g to the whole archive. */
function pax(records: Record<string, string>, type: "x" | "g" = "x", name = "PaxHeaders/entry"): Buffer {
  const data = Object.entries(records)
    .map(([key, value]) => paxRecord(key, value))
    .join("");
  return member(name, data, type);
}

/** The members, then the two zero blocks that end an archive. */
const archive = (...members: Buffer[]) => Buffer.concat([...members, Buffer.alloc(2 * BLOCK)]);

/** The name and text of every file readTar returns. */
const read = (buf: Buffer) => [...readTar(buf)].map((entry) => ({ name: entry.name, text: entry.data.toString("utf8") }));

describe("readTar", () => {
  it("reads a plain ustar file", () => {
    expect(read(archive(file("tokens.txt", "hello\n")))).toEqual([{ name: "tokens.txt", text: "hello\n" }]);
  });

  it("steps over the padding that rounds each file's data up to whole blocks", () => {
    const files = [0, 1, 511, 512, 513, 1100].map((size, i) => ({ name: `part${i}.bin`, data: Buffer.alloc(size, 65 + i) }));
    const got = [...readTar(archive(...files.map((f) => file(f.name, f.data))))];
    expect(got).toEqual(files);
  });

  it("strips a leading ./ from the name", () => {
    expect(read(archive(file("./tokens.txt", "tokens")))).toEqual([{ name: "tokens.txt", text: "tokens" }]);
  });

  it("joins the ustar prefix to the name", () => {
    const got = read(archive(file("tokens.txt", "tokens", { prefix: "sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8" })));
    expect(got).toEqual([{ name: "sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8/tokens.txt", text: "tokens" }]);
  });

  it("uses a GNU long name (type L) for the next member only", () => {
    const got = read(archive(gnuLongName(LONG_NAME), file(LONG_NAME.slice(0, 100), "model"), file("tokens.txt", "tokens")));
    expect(got).toEqual([
      { name: LONG_NAME, text: "model" },
      { name: "tokens.txt", text: "tokens" },
    ]);
  });

  it("uses a pax path record (type x) for the next member only", () => {
    const got = read(
      archive(
        pax({ mtime: "1732600000.25", path: LONG_NAME }),
        file(LONG_NAME.slice(0, 100), "model"),
        pax({ mtime: "1732600000.25" }), // no path record, so the header's own name stands
        file("tokens.txt", "tokens"),
      ),
    );
    expect(got).toEqual([
      { name: LONG_NAME, text: "model" },
      { name: "tokens.txt", text: "tokens" },
    ]);
  });

  it("skips a pax global header (type g)", () => {
    const global = pax({ comment: "0123456789abcdef0123456789abcdef01234567" }, "g", "pax_global_header");
    // git archive starts every tarball with one like this.
    expect(read(archive(global, file("tokens.txt", "tokens")))).toEqual([{ name: "tokens.txt", text: "tokens" }]);
    // Skipped entirely: a long name set before it still goes to the next member.
    expect(read(archive(gnuLongName(LONG_NAME), global, file(LONG_NAME.slice(0, 100), "model")))).toEqual([
      { name: LONG_NAME, text: "model" },
    ]);
  });

  it("skips directory entries, along with a long name given to one", () => {
    const longDir = "folder/".repeat(16);
    const got = read(
      archive(
        dir("models/"),
        file("models/tokens.txt", "tokens"),
        gnuLongName(longDir),
        dir(longDir.slice(0, 100)),
        file("vocab.txt", "vocab"),
      ),
    );
    expect(got).toEqual([
      { name: "models/tokens.txt", text: "tokens" },
      { name: "vocab.txt", text: "vocab" },
    ]);
  });

  it("stops at the first zero block", () => {
    const got = read(archive(file("tokens.txt", "tokens"), Buffer.alloc(BLOCK), file("after-the-end.txt", "never read")));
    expect(got).toEqual([{ name: "tokens.txt", text: "tokens" }]);
  });
});
