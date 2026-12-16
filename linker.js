// SPDX-License-Identifier: GPL-3.0-only
// Links a relocatable NumWorks EADK `.nwa` ELF object for a fixed K.vnx flash slot.
// This mirrors LibreCalc/kernel/src/nwa.rs so large apps can be linked in the browser and
// streamed straight into external flash.
(function (root) {
  'use strict';

  const STUB_BASE = 0x90020100;
  const STUB_SIZE = 8;
  const EMPTY_DATA_ADDRESS = 0x90020030;
  const NWA_RAM_BASE = 0x24020000;
  const NWA_RAM_SIZE = 160 * 1024;
  const NWA_STATE_SIZE = 0x100;
  const NWA_CODE_OFFSET = 256;
  const NWA_NAME_OFFSET = 128;
  const NWA_NAME_SIZE = 64;
  const NWA_ORIGIN_OFFSET = 72;
  const NWA_ORIGIN_SIZE = 48;
  const NWA_ICON_OFFSET = 224;
  const NWA_META_OFFSET = 40;
  const NWA_META_VERSION = 1;
  const NWA_META_API_LEVEL_OFFSET = 68;
  const MAX_IMAGE_SIZE = 30 * 64 * 1024; // 1 966 080 bytes
  const MAX_SECTIONS = 4096;

  const APP_MAGIC = 0x5041434c; // "LCAP"
  const NWA_META_MAGIC = 0x4d41574e; // "NWAM"
  const NWA_FLAG = 0x0241574e; // "NWA\x02"
  const NWA_ICON_GRAPHITE = (22 | (0xf4e2 << 16)) >>> 0;

  const SHF_WRITE = 1;
  const SHF_ALLOC = 2;
  const SHT_PROGBITS = 1;
  const SHT_SYMTAB = 2;
  const SHT_STRTAB = 3;
  const SHT_RELA = 4;
  const SHT_NOBITS = 8;
  const SHT_REL = 9;
  const SHT_ARM_EXIDX = 0x70000001;

  const LAYOUT_EXCLUDED = 0xffffffff;
  const KIND_RO = 1;
  const KIND_DATA = 2;
  const KIND_BSS = 3;
  const LAYOUT_KIND_SHIFT = 28;
  const LAYOUT_OFFSET_MASK = 0x0fffffff;

  class LinkError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'LinkError';
      this.code = code || 'invalid';
    }
  }

  function invalid(message) {
    return new LinkError(message || 'Fichier .nwa invalide ou incompatible : il faut un objet ELF ARM/Thumb EADK (API level 0).', 'invalid');
  }

  function tooLarge(size) {
    return new LinkError(
      `Fichier trop grand : l’image liée fait ${Math.ceil(size / 1024)} Ko (environ 1,87 Mio maximum).`,
      'too_large'
    );
  }

  function u16(data, offset) {
    if (offset < 0 || offset + 2 > data.length) throw invalid();
    return (data[offset] | (data[offset + 1] << 8)) & 0xffff;
  }

  function u32(data, offset) {
    if (offset < 0 || offset + 4 > data.length) throw invalid();
    return (
      (data[offset] |
        (data[offset + 1] << 8) |
        (data[offset + 2] << 16) |
        (data[offset + 3] << 24)) >>>
      0
    );
  }

  function i32(data, offset) {
    return u32(data, offset) | 0;
  }

  function put16(data, offset, value) {
    if (offset < 0 || offset + 2 > data.length) throw invalid();
    data[offset] = value & 0xff;
    data[offset + 1] = (value >>> 8) & 0xff;
  }

  function put32(data, offset, value) {
    if (offset < 0 || offset + 4 > data.length) throw invalid();
    data[offset] = value & 0xff;
    data[offset + 1] = (value >>> 8) & 0xff;
    data[offset + 2] = (value >>> 16) & 0xff;
    data[offset + 3] = (value >>> 24) & 0xff;
  }

  function add32(a, b) {
    const value = a + b;
    if (value > 0xffffffff) throw invalid();
    return value >>> 0;
  }

  function signExtend(value, bits) {
    const shift = 32 - bits;
    return (value << shift) >> shift;
  }

  function alignUp(value, alignment) {
    if (alignment < 1) alignment = 1;
    if ((alignment & (alignment - 1)) !== 0) throw invalid();
    const mask = alignment - 1;
    const result = value + mask;
    if (result > 0xffffffff) throw invalid();
    return (result & ~mask) >>> 0;
  }

  function checkAlignment(alignment) {
    alignment = alignment >>> 0;
    if (alignment === 0) alignment = 1;
    if ((alignment & (alignment - 1)) !== 0 || alignment > 4096) throw invalid();
    return alignment;
  }

  function readSection(data, shoff, shnum, shstr, index) {
    if (index >= shnum) throw invalid();
    const header = shoff + index * 40;
    if (header + 40 > data.length) throw invalid();
    const nameOffset = u32(data, header);
    if (nameOffset >= shstr.size) throw invalid();
    const nameStart = shstr.offset + nameOffset;
    const tableEnd = shstr.offset + shstr.size;
    let nameEnd = nameStart;
    while (nameEnd < tableEnd && data[nameEnd] !== 0) nameEnd += 1;
    if (nameEnd >= tableEnd) throw invalid();
    let name = '';
    for (let i = nameStart; i < nameEnd; i += 1) name += String.fromCharCode(data[i]);
    return {
      name,
      type: u32(data, header + 4),
      flags: u32(data, header + 8),
      addr: u32(data, header + 12),
      offset: u32(data, header + 16),
      size: u32(data, header + 20),
      link: u32(data, header + 24),
      info: u32(data, header + 28),
      align: u32(data, header + 32),
      entsize: u32(data, header + 36),
    };
  }

  function sectionBytes(data, section) {
    const start = section.offset;
    const end = start + section.size;
    if (start < 0 || end > data.length || end < start) throw invalid();
    return data.subarray(start, end);
  }

  function stringAt(data, strtab, offset) {
    if (offset >= strtab.size) throw invalid();
    const tableStart = strtab.offset;
    const tableEnd = tableStart + strtab.size;
    if (tableEnd > data.length) throw invalid();
    const start = tableStart + offset;
    let end = start;
    while (end < tableEnd && data[end] !== 0) end += 1;
    if (end >= tableEnd) throw invalid();
    let text = '';
    for (let i = start; i < end; i += 1) text += String.fromCharCode(data[i]);
    return text;
  }

  function readSymbol(data, symtabOffset, symtabCount, index) {
    if (index >= symtabCount) throw invalid();
    const offset = symtabOffset + index * 16;
    if (offset + 16 > data.length) throw invalid();
    return {
      nameOffset: u32(data, offset),
      value: u32(data, offset + 4),
      size: u32(data, offset + 8),
      info: data[offset + 12],
      shndx: u16(data, offset + 14),
    };
  }

  function isMetadataSection(name) {
    return (
      name === '.rodata.eadk_app_name' ||
      name === '.rodata.eadk_app_icon' ||
      name === '.rodata.eadk_api_level'
    );
  }

  function decodeThumbCall(h1, h2) {
    const s = (h1 >> 10) & 1;
    const imm10 = h1 & 0x03ff;
    const j1 = (h2 >> 13) & 1;
    const j2 = (h2 >> 11) & 1;
    const imm11 = h2 & 0x07ff;
    const i1 = (~(j1 ^ s)) & 1;
    const i2 = (~(j2 ^ s)) & 1;
    const raw =
      ((s << 24) | (i1 << 23) | (i2 << 22) | (imm10 << 12) | (imm11 << 1)) >>> 0;
    return signExtend(raw, 25);
  }

  function encodeThumbCall(value, isBl) {
    if ((value & 1) !== 0 || value < -0x01000000 || value >= 0x01000000) throw invalid();
    const raw = (value >>> 0) & 0x01ffffff;
    const s = (raw >>> 24) & 1;
    const i1 = (raw >>> 23) & 1;
    const i2 = (raw >>> 22) & 1;
    const j1 = (~(i1 ^ s)) & 1;
    const j2 = (~(i2 ^ s)) & 1;
    const imm10 = (raw >>> 12) & 0x03ff;
    const imm11 = (raw >>> 1) & 0x07ff;
    const h1 = 0xf000 | (s << 10) | imm10;
    const base = isBl ? 0xd000 : 0x9000;
    const h2 = base | (j1 << 13) | (j2 << 11) | imm11;
    return [h1 & 0xffff, h2 & 0xffff];
  }

  function applyRelocation(out, type, symbol, placeImage, place, explicitAddend) {
    switch (type) {
      case 0:
        return;
      case 2:
      case 38: {
        const addend =
          explicitAddend !== null ? explicitAddend >>> 0 : u32(out, placeImage);
        put32(out, placeImage, (symbol + addend) >>> 0);
        return;
      }
      case 3: {
        const addend =
          explicitAddend !== null ? explicitAddend >>> 0 : u32(out, placeImage);
        put32(out, placeImage, (symbol + addend - place) >>> 0);
        return;
      }
      case 10:
      case 30: {
        if (explicitAddend !== null) throw invalid();
        const h1 = u16(out, placeImage);
        const h2 = u16(out, placeImage + 2);
        const addend = decodeThumbCall(h1, h2);
        const value = symbol - (symbol & 1) + addend - place;
        if (value < -0x01000000 || value >= 0x01000000 || (value & 1) !== 0) throw invalid();
        const [n1, n2] = encodeThumbCall(value, type === 10);
        put16(out, placeImage, n1);
        put16(out, placeImage + 2, n2);
        return;
      }
      case 102:
      case 103: {
        const h = u16(out, placeImage);
        let addend;
        if (type === 102) {
          const imm = h & 0x07ff;
          addend = (imm & 0x0400 ? imm - 0x0800 : imm) * 2;
        } else {
          const imm = h & 0x00ff;
          addend = (imm & 0x0080 ? imm - 0x0100 : imm) * 2;
        }
        const value = symbol - (symbol & 1) + addend - place;
        const limit = type === 102 ? 0x0800 : 0x0100;
        if (value < -limit || value >= limit || (value & 1) !== 0) throw invalid();
        const mask = type === 102 ? 0x07ff : 0x00ff;
        const clearMask = type === 102 ? 0xf800 : 0xff00;
        const imm = (value / 2) & mask;
        put16(out, placeImage, (h & clearMask) | imm);
        return;
      }
      case 42: {
        const old = u32(out, placeImage);
        const addend = signExtend(old & 0x7fffffff, 31);
        const value = (symbol + (addend >>> 0) - place) >>> 0;
        put32(out, placeImage, ((old & 0x80000000) | (value & 0x7fffffff)) >>> 0);
        return;
      }
      case 47:
      case 48: {
        const old = u16(out, placeImage);
        const upper = u16(out, placeImage + 2);
        const imm16 = (((upper >> 12) & 0x7) << 8) | (upper & 0xff);
        const imm4 = old & 0xf;
        const i = (old >> 10) & 1;
        const addend = (imm4 << 12) | (i << 11) | imm16;
        let value;
        if (type === 47) {
          value = (symbol + addend) & 0xffff;
        } else {
          value = ((symbol + ((addend << 16) >>> 0)) >>> 16) & 0xffff;
        }
        const newOld =
          ((old & ~0x040f) | ((value >> 12) & 0xf) | (((value >> 11) & 1) << 10)) & 0xffff;
        const newUpper =
          ((upper & ~0x7007) | (((value >> 8) & 0x7) << 12) | (value & 0xff)) & 0xffff;
        put16(out, placeImage, newOld);
        put16(out, placeImage + 2, newUpper);
        return;
      }
      default:
        throw invalid();
    }
  }

  let crcTable = null;

  function crc32(data) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) {
          c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
        }
        crcTable[i] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i += 1) {
      crc = (crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function getStubs() {
    const stubs = root.KVNX_STUBS;
    if (!stubs || !stubs.symbols || stubs.base !== STUB_BASE || stubs.size !== STUB_SIZE) {
      throw new LinkError('Table de stubs EADK absente ou incorrecte.', 'internal');
    }
    return stubs;
  }

  function asciiEqualIgnoreCase(bytes, offset, text) {
    if (offset + text.length > bytes.length) return false;
    for (let i = 0; i < text.length; i += 1) {
      let byte = bytes[offset + i];
      if (byte >= 0x41 && byte <= 0x5a) byte += 0x20;
      if (byte !== text.charCodeAt(i)) return false;
    }
    return true;
  }

  function linkInternal(data, filename, slot) {
    if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
    if (!filename || typeof filename !== 'string') throw invalid();
    const nameBytes = [];
    for (let i = 0; i < filename.length; i += 1) {
      const code = filename.charCodeAt(i);
      if (code > 0x7f) throw invalid();
      nameBytes.push(code);
    }
    if (nameBytes.length === 0 || nameBytes.length > NWA_ORIGIN_SIZE) throw invalid();

    if (data.length < 52) throw invalid();
    if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) throw invalid();
    if (data[4] !== 1 || data[5] !== 1 || data[6] !== 1) throw invalid();
    if (u16(data, 16) !== 1 || u16(data, 18) !== 40) throw invalid();
    const shoff = u32(data, 32);
    const shentsize = u16(data, 46);
    const shnum = u16(data, 48);
    const shstrndx = u16(data, 50);
    if (shentsize !== 40 || shnum === 0 || shnum > MAX_SECTIONS || shstrndx >= shnum) throw invalid();
    if (shoff + shnum * 40 > data.length) throw invalid();

    const shstrRaw = shoff + shstrndx * 40;
    const shstrOffset = u32(data, shstrRaw + 16);
    const shstrSize = u32(data, shstrRaw + 20);
    if (shstrOffset + shstrSize > data.length) throw invalid();
    const shstr = { offset: shstrOffset, size: shstrSize };
    const getSection = (index) => readSection(data, shoff, shnum, shstr, index);

    let apiLevelSection = null;
    let appNameSection = null;
    for (let index = 1; index < shnum; index += 1) {
      const current = getSection(index);
      if (current.name === '.rodata.eadk_api_level') apiLevelSection = current;
      else if (current.name === '.rodata.eadk_app_name') appNameSection = current;
    }
    if (!apiLevelSection) throw invalid();
    const apiLevelBytes = sectionBytes(data, apiLevelSection);
    const apiLevel = u32(apiLevelBytes, 0);
    if (apiLevel !== 0) throw invalid();
    let appName = new Uint8Array(0);
    if (appNameSection) {
      const bytes = sectionBytes(data, appNameSection);
      const end = bytes.indexOf(0);
      appName = bytes.subarray(0, end === -1 ? bytes.length : end);
    }

    let symtabIndex = null;
    for (let index = 1; index < shnum; index += 1) {
      const current = getSection(index);
      if (current.type === SHT_SYMTAB) {
        symtabIndex = index;
        break;
      }
    }
    if (symtabIndex === null) throw invalid();
    const symtab = getSection(symtabIndex);
    if (symtab.entsize !== 0 && symtab.entsize < 16) throw invalid();
    const symtabCount = Math.floor(symtab.size / 16);
    if (symtabCount === 0) throw invalid();
    const symtabBytes = sectionBytes(data, symtab);
    if (symtabBytes.length < symtabCount * 16) throw invalid();
    const strtab = getSection(symtab.link);
    if (strtab.type !== SHT_STRTAB) throw invalid();
    sectionBytes(data, strtab);
    const symtabOffset = symtab.offset;
    const strtabOffset = strtab.offset;
    const symtabName = (symbol) => stringAt(data, strtab, symbol.nameOffset);

    let mainSymbol = null;
    for (let index = 0; index < symtabCount; index += 1) {
      const entry = readSymbol(data, symtabOffset, symtabCount, index);
      if (entry.shndx !== 0) {
        if (symtabName(entry) === 'main') {
          mainSymbol = entry;
          break;
        }
      }
    }
    if (!mainSymbol) throw invalid();

    const layout = new Uint32Array(shnum).fill(LAYOUT_EXCLUDED);
    let roCursor = 0;
    let dataCursor = 0;
    let bssCursor = 0;
    let bssAlign = 1;
    for (let index = 1; index < shnum; index += 1) {
      const current = getSection(index);
      if ((current.flags & SHF_ALLOC) === 0 || isMetadataSection(current.name)) {
        layout[index] = LAYOUT_EXCLUDED;
        continue;
      }
      const alignment = checkAlignment(current.align);
      if (current.type === SHT_NOBITS) {
        bssAlign = Math.max(bssAlign, alignment);
        const offset = alignUp(bssCursor, alignment);
        layout[index] = ((KIND_BSS << LAYOUT_KIND_SHIFT) | offset) >>> 0;
        bssCursor = add32(offset, current.size);
      } else if (current.type === SHT_PROGBITS || current.type === SHT_ARM_EXIDX) {
        sectionBytes(data, current);
        if ((current.flags & SHF_WRITE) !== 0) {
          const offset = alignUp(dataCursor, alignment);
          layout[index] = ((KIND_DATA << LAYOUT_KIND_SHIFT) | offset) >>> 0;
          dataCursor = add32(offset, current.size);
        } else {
          const offset = alignUp(roCursor, alignment);
          layout[index] = ((KIND_RO << LAYOUT_KIND_SHIFT) | offset) >>> 0;
          roCursor = add32(offset, current.size);
        }
      } else {
        layout[index] = LAYOUT_EXCLUDED;
      }
    }

    const bssStart = alignUp(dataCursor, Math.max(bssAlign, 8));
    const bssEnd = add32(bssStart, bssCursor);
    let commonTotal = 0;
    let commonAlign = 1;
    for (let index = 0; index < symtabCount; index += 1) {
      const entry = readSymbol(data, symtabOffset, symtabCount, index);
      if (entry.shndx !== 0xfff2) continue;
      const alignment = checkAlignment(entry.value);
      commonAlign = Math.max(commonAlign, alignment);
      commonTotal = alignUp(commonTotal, alignment);
      commonTotal = add32(commonTotal, entry.size);
    }
    const commonOffset = (target) => {
      let cursor = 0;
      for (let index = 0; index < symtabCount; index += 1) {
        const entry = readSymbol(data, symtabOffset, symtabCount, index);
        if (entry.shndx !== 0xfff2) continue;
        const alignment = checkAlignment(entry.value);
        cursor = alignUp(cursor, alignment);
        if (index === target) return cursor;
        cursor = add32(cursor, entry.size);
      }
      throw invalid();
    };
    const commonBase = alignUp(bssEnd, Math.max(commonAlign, 8));
    const ramUsed = alignUp(add32(commonBase, commonTotal), 8);
    if (ramUsed > NWA_RAM_SIZE - NWA_STATE_SIZE) {
      throw new LinkError(
        'Cette appli .nwa demande trop de RAM (160 Ko maximum).',
        'ram'
      );
    }

    const dataImageOffset = alignUp(roCursor, 4);
    const dataOffset = add32(NWA_CODE_OFFSET, dataImageOffset);
    const imageSize = add32(dataImageOffset, dataCursor);
    const appSize = add32(dataOffset, dataCursor);
    if (appSize > MAX_IMAGE_SIZE) throw tooLarge(appSize);

    if ((mainSymbol.shndx & 0xffff) >= shnum) throw invalid();
    const mainLayout = layout[mainSymbol.shndx];
    if (mainLayout === LAYOUT_EXCLUDED || mainLayout >>> LAYOUT_KIND_SHIFT !== KIND_RO) throw invalid();
    const entry = add32(
      add32(NWA_CODE_OFFSET, mainLayout & LAYOUT_OFFSET_MASK),
      mainSymbol.value
    );
    if ((entry - (entry & 1)) < NWA_CODE_OFFSET || entry >= appSize) throw invalid();

    const out = new Uint8Array(appSize);
    put32(out, 0, APP_MAGIC);
    put32(out, 4, 2);
    put32(out, 8, appSize);
    put32(out, 12, entry);
    put32(out, 16, NWA_NAME_OFFSET);
    put32(out, 20, NWA_ICON_OFFSET);
    put32(out, 24, 0);
    put32(out, 28, NWA_RAM_SIZE);
    put32(out, 32, NWA_FLAG);
    put32(out, 36, APP_MAGIC);

    let validAppName =
      appName.length > 0 &&
      appName.length < NWA_NAME_SIZE &&
      appName.every((byte) => byte >= 0x20 && byte <= 0x7e);
    if (validAppName) {
      out.set(appName, NWA_NAME_OFFSET);
    } else {
      let end = nameBytes.length;
      if (end >= 4 && asciiEqualIgnoreCase(nameBytes, end - 4, '.nwa')) end -= 4;
      let length = 0;
      for (let i = 0; i < end; i += 1) {
        if (length >= NWA_NAME_SIZE - 1) break;
        let byte = nameBytes[i];
        if (byte === 0x5f) byte = 0x20;
        if (length === 0 && byte >= 0x61 && byte <= 0x7a) byte -= 0x20;
        out[NWA_NAME_OFFSET + length] = byte;
        length += 1;
      }
      if (length === 0) out[NWA_NAME_OFFSET] = 0x41;
    }

    put32(out, NWA_META_OFFSET, NWA_META_MAGIC);
    put32(out, NWA_META_OFFSET + 4, NWA_META_VERSION);
    put32(out, NWA_META_OFFSET + 8, nameBytes.length);
    put32(out, NWA_META_OFFSET + 12, dataOffset);
    put32(out, NWA_META_OFFSET + 16, dataCursor);
    put32(out, NWA_META_OFFSET + 20, ramUsed);
    put32(out, NWA_META_OFFSET + 24, imageSize);
    put32(out, NWA_META_OFFSET + 28, apiLevel);
    for (let i = 0; i < NWA_ORIGIN_SIZE; i += 1) out[NWA_ORIGIN_OFFSET + i] = 0;
    for (let i = 0; i < nameBytes.length; i += 1) {
      out[NWA_ORIGIN_OFFSET + i] = nameBytes[i];
    }
    put32(out, NWA_ICON_OFFSET, NWA_ICON_GRAPHITE);

    for (let index = 1; index < shnum; index += 1) {
      const current = getSection(index);
      const entryLayout = layout[index];
      if (entryLayout === LAYOUT_EXCLUDED) continue;
      if (current.type === SHT_NOBITS) continue;
      const bytes = sectionBytes(data, current);
      const offset = entryLayout & LAYOUT_OFFSET_MASK;
      const destination =
        entryLayout >>> LAYOUT_KIND_SHIFT === KIND_RO
          ? NWA_CODE_OFFSET + offset
          : dataOffset + offset;
      if (destination + bytes.length > out.length) throw invalid();
      out.set(bytes, destination);
    }

    const stubInfo = getStubs();
    const unsupportedStub =
      (STUB_BASE + stubInfo.unsupported * STUB_SIZE + 1) >>> 0;

    const resolveUndefined = (name) => {
      if (name === 'eadk_external_data') return add32(NWA_RAM_BASE, 0x08);
      if (name === 'eadk_external_data_size') return add32(NWA_RAM_BASE, 0x0c);
      if (Object.prototype.hasOwnProperty.call(stubInfo.symbols, name)) {
        return add32(STUB_BASE, stubInfo.symbols[name] * STUB_SIZE + 1);
      }
      switch (name) {
        case '_data_section_start_ram':
          return add32(NWA_RAM_BASE, NWA_STATE_SIZE);
        case '_data_section_start_flash':
          return add32(slot, dataOffset);
        case '_data_section_end_ram':
          return add32(add32(NWA_RAM_BASE, NWA_STATE_SIZE), dataCursor);
        case '_bss_section_start_ram':
          return add32(add32(NWA_RAM_BASE, NWA_STATE_SIZE), bssStart);
        case '_bss_section_end_ram':
          return add32(add32(NWA_RAM_BASE, NWA_STATE_SIZE), commonBase);
        case '_heap_start':
          return add32(add32(NWA_RAM_BASE, NWA_STATE_SIZE), ramUsed);
        case '_heap_end':
          return add32(NWA_RAM_BASE, NWA_RAM_SIZE);
        case '_eadk_external_data_start':
          return EMPTY_DATA_ADDRESS;
        case '_eadk_external_data_size':
          return 0;
        case '_userland_trampoline_address':
          return 0;
        default:
          return null;
      }
    };

    const symbolAddress = (index) => {
      const entry = readSymbol(data, symtabOffset, symtabCount, index);
      if (entry.shndx === 0) {
        const name = symtabName(entry);
        const resolved = resolveUndefined(name);
        if (resolved !== null) return resolved;
        if (entry.info >> 4 === 2) {
          return (entry.info & 0xf) === 2 ? unsupportedStub : 0;
        }
        throw invalid();
      }
      if (entry.shndx === 0xfff1) return entry.value >>> 0;
      if (entry.shndx === 0xfff2) {
        return add32(
          add32(NWA_RAM_BASE, NWA_STATE_SIZE),
          add32(commonBase, commonOffset(index))
        );
      }
      if (entry.shndx >= shnum) throw invalid();
      const entryLayout = layout[entry.shndx];
      if (entryLayout === LAYOUT_EXCLUDED) {
        const section = getSection(entry.shndx);
        if (section.name === '.rodata.eadk_app_name') return add32(slot, NWA_NAME_OFFSET);
        if (section.name === '.rodata.eadk_api_level') return add32(slot, NWA_META_API_LEVEL_OFFSET);
        return 0;
      }
      const kind = entryLayout >>> LAYOUT_KIND_SHIFT;
      const offset = entryLayout & LAYOUT_OFFSET_MASK;
      let base;
      if (kind === KIND_RO) {
        base = add32(add32(slot, NWA_CODE_OFFSET), offset);
      } else if (kind === KIND_DATA) {
        base = add32(add32(NWA_RAM_BASE, NWA_STATE_SIZE), offset);
      } else if (kind === KIND_BSS) {
        base = add32(
          add32(add32(NWA_RAM_BASE, NWA_STATE_SIZE), bssStart),
          offset
        );
      } else {
        throw invalid();
      }
      return add32(base, entry.value);
    };

    for (let index = 1; index < shnum; index += 1) {
      const relSection = getSection(index);
      if (relSection.type !== SHT_REL && relSection.type !== SHT_RELA) continue;
      if (relSection.info === 0 || relSection.info >= shnum) throw invalid();
      const targetIndex = relSection.info;
      const targetLayout = layout[targetIndex];
      if (targetLayout === LAYOUT_EXCLUDED) continue;
      const kind = targetLayout >>> LAYOUT_KIND_SHIFT;
      if (kind !== KIND_RO && kind !== KIND_DATA) throw invalid();
      if (relSection.link !== symtabIndex) throw invalid();
      const targetSection = getSection(targetIndex);
      const targetOffset = targetLayout & LAYOUT_OFFSET_MASK;
      let entrySize;
      if (relSection.type === SHT_REL) {
        if (relSection.entsize !== 0 && relSection.entsize < 8) throw invalid();
        entrySize = 8;
      } else {
        if (relSection.entsize !== 0 && relSection.entsize < 12) throw invalid();
        entrySize = 12;
      }
      const relBytes = sectionBytes(data, relSection);
      for (let entryOffset = 0; entryOffset < relBytes.length; entryOffset += entrySize) {
        if (entryOffset + entrySize > relBytes.length) throw invalid();
        const rOffset = u32(relBytes, entryOffset);
        const rInfo = u32(relBytes, entryOffset + 4);
        const explicitAddend = relSection.type === SHT_RELA ? i32(relBytes, entryOffset + 8) : null;
        const relType = rInfo & 0xff;
        const symbolIndex = rInfo >>> 8;
        if (relType === 0) continue;
        if (rOffset >= targetSection.size) throw invalid();
        const width = relType === 102 || relType === 103 ? 2 : 4;
        if (rOffset + width > targetSection.size) throw invalid();
        const symbol = symbolAddress(symbolIndex);
        let placeImage;
        let place;
        if (kind === KIND_RO) {
          const image = add32(add32(NWA_CODE_OFFSET, targetOffset), rOffset);
          placeImage = image;
          place = add32(slot, image);
        } else {
          placeImage = add32(add32(dataOffset, targetOffset), rOffset);
          place = add32(
            add32(NWA_RAM_BASE, NWA_STATE_SIZE),
            add32(targetOffset, rOffset)
          );
        }
        applyRelocation(out, relType, symbol, placeImage, place, explicitAddend);
      }
    }

    return {
      image: out,
      size: appSize,
      blocks: Math.ceil(appSize / (64 * 1024)),
      ramUsed,
      entry,
      dataOffset,
      dataSize: dataCursor,
    };
  }

  function analyze(data, filename) {
    const result = linkInternal(data, filename, 0x901e0000);
    return {
      size: result.size,
      blocks: result.blocks,
      ramUsed: result.ramUsed,
      entry: result.entry,
    };
  }

  function link(data, filename, slot) {
    if (!Number.isInteger(slot) || slot < 0x90000000 || slot >= 0x90400000 || slot % 0x10000 !== 0) {
      throw new LinkError('Adresse de slot invalide.', 'internal');
    }
    return linkInternal(data, filename, slot >>> 0).image;
  }

  root.KVNXLinker = {
    analyze,
    link,
    crc32,
    MAX_IMAGE_SIZE,
    LinkError,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
