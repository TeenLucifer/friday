/**
 * Minimal, zero-dependency MessagePack encoder and streaming decoder tailored for
 * Neovim Msgpack-RPC over Unix sockets / Windows Named Pipes.
 */

export type MsgpackExt = {
  __msgpackExt: true;
  type: number;
  data: Buffer;
};

export function isMsgpackExt(value: unknown): value is MsgpackExt {
  return (
    typeof value === 'object'
    && value !== null
    && (value as MsgpackExt).__msgpackExt === true
    && typeof (value as MsgpackExt).type === 'number'
    && Buffer.isBuffer((value as MsgpackExt).data)
  );
}

function encodeValue(value: unknown, chunks: Buffer[]): void {
  if (value === null || value === undefined) {
    chunks.push(Buffer.from([0xc0]));
    return;
  }

  if (typeof value === 'boolean') {
    chunks.push(Buffer.from([value ? 0xc3 : 0xc2]));
    return;
  }

  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      if (value >= 0) {
        if (value <= 0x7f) {
          chunks.push(Buffer.from([value]));
          return;
        }
        if (value <= 0xff) {
          chunks.push(Buffer.from([0xcc, value]));
          return;
        }
        if (value <= 0xffff) {
          const buf = Buffer.allocUnsafe(3);
          buf[0] = 0xcd;
          buf.writeUInt16BE(value, 1);
          chunks.push(buf);
          return;
        }
        if (value <= 0xffffffff) {
          const buf = Buffer.allocUnsafe(5);
          buf[0] = 0xce;
          buf.writeUInt32BE(value, 1);
          chunks.push(buf);
          return;
        }
        const buf = Buffer.allocUnsafe(9);
        buf[0] = 0xcf;
        buf.writeBigUInt64BE(BigInt(value), 1);
        chunks.push(buf);
        return;
      }
      if (value >= -32) {
        chunks.push(Buffer.from([value & 0xff]));
        return;
      }
      if (value >= -128) {
        const buf = Buffer.allocUnsafe(2);
        buf[0] = 0xd0;
        buf.writeInt8(value, 1);
        chunks.push(buf);
        return;
      }
      if (value >= -32768) {
        const buf = Buffer.allocUnsafe(3);
        buf[0] = 0xd1;
        buf.writeInt16BE(value, 1);
        chunks.push(buf);
        return;
      }
      if (value >= -2147483648) {
        const buf = Buffer.allocUnsafe(5);
        buf[0] = 0xd2;
        buf.writeInt32BE(value, 1);
        chunks.push(buf);
        return;
      }
      const buf = Buffer.allocUnsafe(9);
      buf[0] = 0xd3;
      buf.writeBigInt64BE(BigInt(value), 1);
      chunks.push(buf);
      return;
    }

    const buf = Buffer.allocUnsafe(9);
    buf[0] = 0xcb;
    buf.writeDoubleBE(value, 1);
    chunks.push(buf);
    return;
  }

  if (typeof value === 'string') {
    const strBuf = Buffer.from(value, 'utf8');
    const len = strBuf.length;
    if (len <= 31) {
      chunks.push(Buffer.from([0xa0 | len]));
    } else if (len <= 0xff) {
      chunks.push(Buffer.from([0xd9, len]));
    } else if (len <= 0xffff) {
      const header = Buffer.allocUnsafe(3);
      header[0] = 0xda;
      header.writeUInt16BE(len, 1);
      chunks.push(header);
    } else {
      const header = Buffer.allocUnsafe(5);
      header[0] = 0xdb;
      header.writeUInt32BE(len, 1);
      chunks.push(header);
    }
    chunks.push(strBuf);
    return;
  }

  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bin = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const len = bin.length;
    if (len <= 0xff) {
      chunks.push(Buffer.from([0xc4, len]));
    } else if (len <= 0xffff) {
      const header = Buffer.allocUnsafe(3);
      header[0] = 0xc5;
      header.writeUInt16BE(len, 1);
      chunks.push(header);
    } else {
      const header = Buffer.allocUnsafe(5);
      header[0] = 0xc6;
      header.writeUInt32BE(len, 1);
      chunks.push(header);
    }
    chunks.push(bin);
    return;
  }

  if (isMsgpackExt(value)) {
    const len = value.data.length;
    const typeByte = value.type & 0xff;
    if (len === 1) {
      chunks.push(Buffer.from([0xd4, typeByte]), value.data);
      return;
    }
    if (len === 2) {
      chunks.push(Buffer.from([0xd5, typeByte]), value.data);
      return;
    }
    if (len === 4) {
      chunks.push(Buffer.from([0xd6, typeByte]), value.data);
      return;
    }
    if (len === 8) {
      chunks.push(Buffer.from([0xd7, typeByte]), value.data);
      return;
    }
    if (len === 16) {
      chunks.push(Buffer.from([0xd8, typeByte]), value.data);
      return;
    }
    if (len <= 0xff) {
      chunks.push(Buffer.from([0xc7, len, typeByte]), value.data);
      return;
    }
    if (len <= 0xffff) {
      const header = Buffer.allocUnsafe(4);
      header[0] = 0xc8;
      header.writeUInt16BE(len, 1);
      header[3] = typeByte;
      chunks.push(header, value.data);
      return;
    }
    const header = Buffer.allocUnsafe(6);
    header[0] = 0xc9;
    header.writeUInt32BE(len, 1);
    header[5] = typeByte;
    chunks.push(header, value.data);
    return;
  }

  if (Array.isArray(value)) {
    const len = value.length;
    if (len <= 15) {
      chunks.push(Buffer.from([0x90 | len]));
    } else if (len <= 0xffff) {
      const header = Buffer.allocUnsafe(3);
      header[0] = 0xdc;
      header.writeUInt16BE(len, 1);
      chunks.push(header);
    } else {
      const header = Buffer.allocUnsafe(5);
      header[0] = 0xdd;
      header.writeUInt32BE(len, 1);
      chunks.push(header);
    }
    for (const item of value) {
      encodeValue(item, chunks);
    }
    return;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    const len = entries.length;
    if (len <= 15) {
      chunks.push(Buffer.from([0x80 | len]));
    } else if (len <= 0xffff) {
      const header = Buffer.allocUnsafe(3);
      header[0] = 0xde;
      header.writeUInt16BE(len, 1);
      chunks.push(header);
    } else {
      const header = Buffer.allocUnsafe(5);
      header[0] = 0xdf;
      header.writeUInt32BE(len, 1);
      chunks.push(header);
    }
    for (const [key, val] of entries) {
      encodeValue(key, chunks);
      encodeValue(val, chunks);
    }
    return;
  }

  throw new Error(`Unsupported Msgpack value type: ${typeof value}`);
}

/** Encodes a JavaScript value into MessagePack wire bytes. */
export function encodeMsgpack(value: unknown): Buffer {
  const chunks: Buffer[] = [];
  encodeValue(value, chunks);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

class IncompleteMsgpackError extends Error {
  constructor() {
    super('Incomplete msgpack frame');
  }
}

function readOne(buf: Buffer, startOffset: number): { value: unknown; nextOffset: number } {
  const len = buf.length;
  if (startOffset >= len) throw new IncompleteMsgpackError();
  const byte = buf[startOffset];
  let offset = startOffset + 1;

  // Positive fixint (0x00..0x7f)
  if (byte <= 0x7f) {
    return { value: byte, nextOffset: offset };
  }
  // Fixmap (0x80..0x8f)
  if (byte >= 0x80 && byte <= 0x8f) {
    return readMap(buf, offset, byte & 0x0f);
  }
  // Fixarray (0x90..0x9f)
  if (byte >= 0x90 && byte <= 0x9f) {
    return readArray(buf, offset, byte & 0x0f);
  }
  // Fixstr (0xa0..0xbf)
  if (byte >= 0xa0 && byte <= 0xbf) {
    const strLen = byte & 0x1f;
    if (offset + strLen > len) throw new IncompleteMsgpackError();
    return { value: buf.toString('utf8', offset, offset + strLen), nextOffset: offset + strLen };
  }
  // Negative fixint (0xe0..0xff)
  if (byte >= 0xe0) {
    return { value: byte - 256, nextOffset: offset };
  }

  switch (byte) {
    case 0xc0:
      return { value: null, nextOffset: offset };
    case 0xc2:
      return { value: false, nextOffset: offset };
    case 0xc3:
      return { value: true, nextOffset: offset };
    // bin8/16/32
    case 0xc4: {
      if (offset + 1 > len) throw new IncompleteMsgpackError();
      const binLen = buf[offset];
      offset += 1;
      if (offset + binLen > len) throw new IncompleteMsgpackError();
      return { value: Buffer.from(buf.subarray(offset, offset + binLen)), nextOffset: offset + binLen };
    }
    case 0xc5: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      const binLen = buf.readUInt16BE(offset);
      offset += 2;
      if (offset + binLen > len) throw new IncompleteMsgpackError();
      return { value: Buffer.from(buf.subarray(offset, offset + binLen)), nextOffset: offset + binLen };
    }
    case 0xc6: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      const binLen = buf.readUInt32BE(offset);
      offset += 4;
      if (offset + binLen > len) throw new IncompleteMsgpackError();
      return { value: Buffer.from(buf.subarray(offset, offset + binLen)), nextOffset: offset + binLen };
    }
    // ext8/16/32
    case 0xc7: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      const extLen = buf[offset];
      const extType = buf.readInt8(offset + 1);
      offset += 2;
      if (offset + extLen > len) throw new IncompleteMsgpackError();
      return {
        value: { __msgpackExt: true, type: extType, data: Buffer.from(buf.subarray(offset, offset + extLen)) },
        nextOffset: offset + extLen,
      };
    }
    case 0xc8: {
      if (offset + 3 > len) throw new IncompleteMsgpackError();
      const extLen = buf.readUInt16BE(offset);
      const extType = buf.readInt8(offset + 2);
      offset += 3;
      if (offset + extLen > len) throw new IncompleteMsgpackError();
      return {
        value: { __msgpackExt: true, type: extType, data: Buffer.from(buf.subarray(offset, offset + extLen)) },
        nextOffset: offset + extLen,
      };
    }
    case 0xc9: {
      if (offset + 5 > len) throw new IncompleteMsgpackError();
      const extLen = buf.readUInt32BE(offset);
      const extType = buf.readInt8(offset + 4);
      offset += 5;
      if (offset + extLen > len) throw new IncompleteMsgpackError();
      return {
        value: { __msgpackExt: true, type: extType, data: Buffer.from(buf.subarray(offset, offset + extLen)) },
        nextOffset: offset + extLen,
      };
    }
    // float32 / float64
    case 0xca: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      return { value: buf.readFloatBE(offset), nextOffset: offset + 4 };
    }
    case 0xcb: {
      if (offset + 8 > len) throw new IncompleteMsgpackError();
      return { value: buf.readDoubleBE(offset), nextOffset: offset + 8 };
    }
    // uint8/16/32/64
    case 0xcc: {
      if (offset + 1 > len) throw new IncompleteMsgpackError();
      return { value: buf[offset], nextOffset: offset + 1 };
    }
    case 0xcd: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      return { value: buf.readUInt16BE(offset), nextOffset: offset + 2 };
    }
    case 0xce: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      return { value: buf.readUInt32BE(offset), nextOffset: offset + 4 };
    }
    case 0xcf: {
      if (offset + 8 > len) throw new IncompleteMsgpackError();
      const big = buf.readBigUInt64BE(offset);
      return { value: big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString(), nextOffset: offset + 8 };
    }
    // int8/16/32/64
    case 0xd0: {
      if (offset + 1 > len) throw new IncompleteMsgpackError();
      return { value: buf.readInt8(offset), nextOffset: offset + 1 };
    }
    case 0xd1: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      return { value: buf.readInt16BE(offset), nextOffset: offset + 2 };
    }
    case 0xd2: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      return { value: buf.readInt32BE(offset), nextOffset: offset + 4 };
    }
    case 0xd3: {
      if (offset + 8 > len) throw new IncompleteMsgpackError();
      const big = buf.readBigInt64BE(offset);
      return {
        value:
          big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(big)
            : big.toString(),
        nextOffset: offset + 8,
      };
    }
    // fixext1/2/4/8/16
    case 0xd4:
    case 0xd5:
    case 0xd6:
    case 0xd7:
    case 0xd8: {
      const extLen = 1 << (byte - 0xd4);
      if (offset + 1 + extLen > len) throw new IncompleteMsgpackError();
      const extType = buf.readInt8(offset);
      offset += 1;
      return {
        value: { __msgpackExt: true, type: extType, data: Buffer.from(buf.subarray(offset, offset + extLen)) },
        nextOffset: offset + extLen,
      };
    }
    // str8/16/32
    case 0xd9: {
      if (offset + 1 > len) throw new IncompleteMsgpackError();
      const strLen = buf[offset];
      offset += 1;
      if (offset + strLen > len) throw new IncompleteMsgpackError();
      return { value: buf.toString('utf8', offset, offset + strLen), nextOffset: offset + strLen };
    }
    case 0xda: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      const strLen = buf.readUInt16BE(offset);
      offset += 2;
      if (offset + strLen > len) throw new IncompleteMsgpackError();
      return { value: buf.toString('utf8', offset, offset + strLen), nextOffset: offset + strLen };
    }
    case 0xdb: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      const strLen = buf.readUInt32BE(offset);
      offset += 4;
      if (offset + strLen > len) throw new IncompleteMsgpackError();
      return { value: buf.toString('utf8', offset, offset + strLen), nextOffset: offset + strLen };
    }
    // array16/32
    case 0xdc: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      const count = buf.readUInt16BE(offset);
      return readArray(buf, offset + 2, count);
    }
    case 0xdd: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      const count = buf.readUInt32BE(offset);
      return readArray(buf, offset + 4, count);
    }
    // map16/32
    case 0xde: {
      if (offset + 2 > len) throw new IncompleteMsgpackError();
      const count = buf.readUInt16BE(offset);
      return readMap(buf, offset + 2, count);
    }
    case 0xdf: {
      if (offset + 4 > len) throw new IncompleteMsgpackError();
      const count = buf.readUInt32BE(offset);
      return readMap(buf, offset + 4, count);
    }
    default:
      throw new Error(`Unsupported Msgpack format byte: 0x${byte.toString(16)}`);
  }
}

function readArray(buf: Buffer, startOffset: number, count: number): { value: unknown[]; nextOffset: number } {
  const result: unknown[] = [];
  let offset = startOffset;
  for (let i = 0; i < count; i += 1) {
    const decoded = readOne(buf, offset);
    result.push(decoded.value);
    offset = decoded.nextOffset;
  }
  return { value: result, nextOffset: offset };
}

function readMap(
  buf: Buffer,
  startOffset: number,
  count: number,
): { value: Record<string, unknown>; nextOffset: number } {
  const result: Record<string, unknown> = {};
  let offset = startOffset;
  for (let i = 0; i < count; i += 1) {
    const keyDecoded = readOne(buf, offset);
    offset = keyDecoded.nextOffset;
    const valDecoded = readOne(buf, offset);
    offset = valDecoded.nextOffset;
    const key = Buffer.isBuffer(keyDecoded.value)
      ? keyDecoded.value.toString('utf8')
      : String(keyDecoded.value);
    result[key] = valDecoded.value;
  }
  return { value: result, nextOffset: offset };
}

/**
 * Incremental Msgpack stream decoder that buffers incomplete network chunks and
 * emits every complete top-level decoded value.
 */
export class MsgpackDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    let offset = 0;

    while (offset < this.buffer.length) {
      try {
        const decoded = readOne(this.buffer, offset);
        messages.push(decoded.value);
        offset = decoded.nextOffset;
      } catch (err) {
        if (err instanceof IncompleteMsgpackError) {
          break;
        }
        // Reset corrupt stream buffer to avoid infinite loop.
        this.buffer = Buffer.alloc(0);
        throw err;
      }
    }

    this.buffer = offset >= this.buffer.length
      ? Buffer.alloc(0)
      : Buffer.from(this.buffer.subarray(offset));
    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
