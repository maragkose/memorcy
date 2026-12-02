/** Just enough protobuf to walk Cursor's tree nodes: varints and length-delimited fields. */

export type Field = { no: number; wire: 0; value: number } | { no: number; wire: 2; value: Buffer } | { no: number; wire: 1 | 5; value: null };

/** All top-level fields in order. Throws on anything that is not well-formed protobuf. */
export function readFields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): number => {
    let x = 0;
    let scale = 1;
    for (let n = 0; n < 10; n++) {
      if (i >= buf.length) throw new Error("protobuf: truncated varint");
      const c = buf[i++]!;
      x += (c & 0x7f) * scale;
      if (!(c & 0x80)) return x;
      scale *= 128;
    }
    throw new Error("protobuf: varint too long");
  };
  while (i < buf.length) {
    const tag = varint();
    const no = Math.floor(tag / 8);
    const wire = tag % 8;
    if (no === 0) throw new Error("protobuf: field 0");
    if (wire === 0) out.push({ no, wire, value: varint() });
    else if (wire === 2) {
      const n = varint();
      if (i + n > buf.length) throw new Error("protobuf: length past end");
      out.push({ no, wire, value: buf.subarray(i, i + n) });
      i += n;
    } else if (wire === 1 || wire === 5) {
      i += wire === 1 ? 8 : 4;
      if (i > buf.length) throw new Error("protobuf: fixed past end");
      out.push({ no, wire, value: null });
    } else throw new Error(`protobuf: wire type ${wire}`);
  }
  return out;
}
