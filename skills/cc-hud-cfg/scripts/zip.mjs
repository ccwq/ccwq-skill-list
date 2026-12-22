#!/usr/bin/env node
/**
 * 最小 ZIP 读写实现（仅支撑本 Skill 的打包与解包）。
 *
 * 存在的理由：.NET 的 `ZipFile.CreateFromDirectory` 在 Windows 上把条目名写成
 * `references\ignore.md` 这样的反斜杠路径。按 POSIX 路径匹配的解压器在
 * Linux 与 macOS 上找不到这些条目，跨平台分发因此失效。
 *
 * 本模块按 ZIP 规范写条目名，一律用正斜杠。只用 Node 内置的 zlib，不引第三方依赖。
 *
 * 与仓库 scripts/zip.mjs 同源，但本 Skill 需能脱离本仓库单独安装，故自带一份。
 */

import fs from 'node:fs';
import zlib from 'node:zlib';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/** UTF-8 文件名标志位。 */
const FLAG_UTF8 = 0x0800;

// ---------------------------------------------------------------------------
// CRC-32
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// 时间戳
// ---------------------------------------------------------------------------

/** 把 Date 转成 MS-DOS 的时间与日期字段。 */
function dosDateTime(date) {
  const year = Math.max(date.getFullYear(), 1980);
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

/**
 * 把若干文件打包成 zip。
 *
 * @param {Array<{name: string, data: Buffer}>} files 条目名须用正斜杠。
 * @param {string} destinationPath 目标 zip 路径，已存在则覆盖。
 * @returns {{entries: number, bytes: number}} 条目数与文件大小。
 */
export function writeZipFiles(files, destinationPath) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  const stamp = dosDateTime(new Date());

  for (const file of files) {
    const nameBuffer = Buffer.from(file.name, 'utf8');
    const content = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8');
    const deflated = zlib.deflateRawSync(content, { level: 9 });
    // 压缩后反而更大时退回 store，避免体积倒退。
    const useDeflate = deflated.length < content.length;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const payload = useDeflate ? deflated : content;
    const checksum = crc32(content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuffer, payload);

    // 外部属性高 16 位存 Unix 模式。0o100644 表示普通文件。
    centralChunks.push(buildCentralHeader({
      nameBuffer, time: stamp.time, date: stamp.date, method, crc: checksum,
      compressedSize: payload.length, size: content.length, offset,
      externalAttributes: (0o100644 << 16) >>> 0,
    }));
    offset += local.length + nameBuffer.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralChunks);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  fs.writeFileSync(destinationPath, Buffer.concat([...localChunks, centralDirectory, end]));
  return { entries: files.length, bytes: fs.statSync(destinationPath).size };
}

function buildCentralHeader({
  nameBuffer, time, date, method, crc, compressedSize, size, offset, externalAttributes,
}) {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(CENTRAL_SIGNATURE, 0);
  // 高字节 3 表示 Unix，低字节 30 是版本 3.0。
  header.writeUInt16LE(0x031e, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(FLAG_UTF8, 8);
  header.writeUInt16LE(method, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(compressedSize, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(nameBuffer.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(externalAttributes, 38);
  header.writeUInt32LE(offset, 42);
  return Buffer.concat([header, nameBuffer]);
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

/**
 * 读出 zip 内全部文件条目。
 *
 * @param {string} zipPath zip 路径。
 * @returns {Map<string, Buffer>} 条目名到内容，按中央目录顺序。
 */
export function readZipFiles(zipPath) {
  const buffer = fs.readFileSync(zipPath);
  const end = findEndOfCentralDirectory(buffer);
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map();

  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new Error('zip 中央目录损坏');
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const payload = buffer.subarray(dataStart, dataStart + compressedSize);
    files.set(name, method === METHOD_DEFLATE ? zlib.inflateRawSync(payload) : payload);

    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

/** 从尾部向前找 EOCD 记录，容忍归档注释。 */
function findEndOfCentralDirectory(buffer) {
  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) === END_SIGNATURE) return offset;
  }
  throw new Error('不是合法的 zip 文件（找不到中央目录结尾记录）');
}
