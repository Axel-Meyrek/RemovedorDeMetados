'use strict';

/* Contenedor HEIF (ISO-BMFF), común a HEIC y AVIF.
   La caja `meta` lista los elementos del archivo (imágenes, EXIF, XMP…) y apunta a sus datos
   con posiciones absolutas. Por eso nunca se mueve nada: lo que se quita se pone a cero y el
   hueco que deja `meta` se rellena con una caja `free`. */
const Heif = (() => {
  const utf8 = new TextDecoder('utf-8');
  const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'mif2', 'msf1'];
  const AVIF_BRANDS = ['avif', 'avis'];
  const DAMAGED = 'El archivo HEIC/AVIF está dañado o incompleto.';

  const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function detect(bytes) {
    if (bytes.length < 16 || !Bin.startsWith(bytes, 4, 'ftyp')) return null;
    const end = Math.min(viewOf(bytes).getUint32(0), bytes.length);
    const brands = [Bin.ascii(bytes, 8, 4)];
    for (let p = 16; p + 4 <= end; p += 4) brands.push(Bin.ascii(bytes, p, 4));
    if (brands.some((b) => AVIF_BRANDS.includes(b))) return 'avif';
    if (brands.some((b) => HEIC_BRANDS.includes(b))) return 'heic';
    return null;
  }

  /* ---------- Lectura ---------- */

  // Lee la cabecera de una caja; null si ahí no hay una caja válida.
  function readBox(bytes, pos, end) {
    if (pos + 8 > end) return null;
    const view = viewOf(bytes);
    let size = view.getUint32(pos);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) return null;
      size = Number(view.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos; // la caja llega hasta el final
    }
    const type = Bin.ascii(bytes, pos + 4, 4);
    if (size < header || !/^[\x20-\x7E\xA9]{4}$/.test(type)) return null;
    return { type, start: pos, data: pos + header, end: pos + size };
  }

  function children(bytes, start, end) {
    const boxes = [];
    let pos = start;
    while (pos < end) {
      const box = readBox(bytes, pos, end);
      if (!box || box.end > end) throw new Error(DAMAGED);
      boxes.push(box);
      pos = box.end;
    }
    return boxes;
  }

  // Cursor de lectura big-endian que no deja salirse de la caja.
  function reader(bytes, pos, end) {
    const view = viewOf(bytes);
    const r = {
      pos,
      uint(size) {
        if (r.pos + size > end) throw new Error(DAMAGED);
        const p = r.pos;
        r.pos += size;
        switch (size) {
          case 0: return 0;
          case 1: return view.getUint8(p);
          case 2: return view.getUint16(p);
          case 4: return view.getUint32(p);
          case 8: return Number(view.getBigUint64(p));
          default: throw new Error(DAMAGED);
        }
      },
      type() {
        if (r.pos + 4 > end) throw new Error(DAMAGED);
        r.pos += 4;
        return Bin.ascii(bytes, r.pos - 4, 4);
      },
      string() {
        let stop = r.pos;
        while (stop < end && bytes[stop] !== 0) stop++;
        const s = utf8.decode(bytes.subarray(r.pos, stop));
        r.pos = Math.min(stop + 1, end);
        return s;
      },
    };
    return r;
  }

  // Cajas "full": empiezan con versión (1 byte) y opciones (3 bytes).
  function fullBox(bytes, box) {
    const r = reader(bytes, box.data, box.end);
    const word = r.uint(4);
    return { r, version: word >>> 24, flags: word & 0xFFFFFF };
  }

  function readItemInfo(bytes, box) {
    const { r, version } = fullBox(bytes, box);
    r.uint(version === 0 ? 2 : 4);
    return children(bytes, r.pos, box.end).map((infe) => {
      const { r: e, version: v } = fullBox(bytes, infe);
      const item = { id: e.uint(v === 3 ? 4 : 2), box: infe, type: 'mime', contentType: '', encoding: '', extents: [] };
      e.uint(2); // protección
      if (v >= 2) item.type = e.type();
      e.string(); // nombre
      if (item.type === 'mime') {
        item.contentType = e.string();
        item.encoding = e.string();
      }
      return item;
    });
  }

  function readLocations(bytes, box, idat) {
    const { r, version } = fullBox(bytes, box);
    const sizes = r.uint(2);
    const offsetSize = sizes >> 12;
    const lengthSize = (sizes >> 8) & 15;
    const baseSize = (sizes >> 4) & 15;
    const indexSize = version === 0 ? 0 : sizes & 15;
    const idSize = version < 2 ? 2 : 4;
    const count = r.uint(idSize);
    const entries = [];
    for (let i = 0; i < count; i++) {
      const start = r.pos;
      const id = r.uint(idSize);
      const method = version === 0 ? 0 : r.uint(2) & 15;
      const external = r.uint(2) !== 0;
      if (method > 1 || external || (method === 1 && !idat)) {
        throw new Error('Este archivo HEIC/AVIF usa una estructura no compatible.');
      }
      const limit = method === 1 ? idat.end : bytes.length;
      const base = r.uint(baseSize) + (method === 1 ? idat.data : 0);
      const extents = [];
      for (let n = r.uint(2); n > 0; n--) {
        r.uint(indexSize);
        const from = base + r.uint(offsetSize);
        const to = from + r.uint(lengthSize);
        const extent = { start: from, end: to === from ? limit : to }; // longitud 0: hasta el final
        if (extent.end > limit || extent.start > extent.end) throw new Error(DAMAGED);
        extents.push(extent);
      }
      entries.push({ id, extents, start, end: r.pos });
    }
    return { entries, idSize };
  }

  function readReferences(bytes, box) {
    const { r, version } = fullBox(bytes, box);
    const idSize = version === 0 ? 2 : 4;
    return children(bytes, r.pos, box.end).map((ref) => {
      const c = reader(bytes, ref.data, ref.end);
      const from = c.uint(idSize);
      const to = Array.from({ length: c.uint(2) }, () => c.uint(idSize));
      return { type: ref.type, from, to, idSize };
    });
  }

  function readAssociations(bytes, box) {
    const { r, version, flags } = fullBox(bytes, box);
    const idSize = version < 1 ? 2 : 4;
    const wide = (flags & 1) === 1;
    const entries = Array.from({ length: r.uint(4) }, () => ({
      id: r.uint(idSize),
      props: Array.from({ length: r.uint(1) }, () => r.uint(wide ? 2 : 1)),
    }));
    return { box, idSize, wide, entries };
  }

  // Índice de propiedad (desde 1) sin el bit que la marca como esencial.
  const propIndex = (value, wide) => value & (wide ? 0x7FFF : 0x7F);

  function readGroups(bytes, box) {
    return children(bytes, box.data, box.end).map((group) => {
      const { r } = fullBox(bytes, group);
      r.uint(4); // id del grupo
      const ids = Array.from({ length: r.uint(4) }, () => r.uint(4));
      return { box: group, type: group.type, ids, idsEnd: r.pos };
    });
  }

  function parse(bytes) {
    const boxes = [];
    let end = 0;
    while (end < bytes.length) {
      const box = readBox(bytes, end, bytes.length);
      if (box && box.end > bytes.length && ['ftyp', 'meta', 'mdat'].includes(box.type)) throw new Error(DAMAGED);
      if (!box || box.end > bytes.length) break; // lo que queda no son cajas: datos añadidos al final
      boxes.push(box);
      end = box.end;
    }
    if (boxes.some((b) => b.type === 'moov')) throw new Error('Las imágenes HEIC/AVIF animadas no son compatibles.');
    const meta = boxes.find((b) => b.type === 'meta');
    if (!meta) throw new Error(DAMAGED);

    const metaBoxes = children(bytes, meta.data + 4, meta.end);
    const find = (type) => metaBoxes.find((b) => b.type === type);
    const [pitm, iinf, iloc, iprp, iref, grpl] = ['pitm', 'iinf', 'iloc', 'iprp', 'iref', 'grpl'].map(find);
    if (!pitm || !iinf || !iloc) throw new Error(DAMAGED);

    const primaryBox = fullBox(bytes, pitm);
    const primary = primaryBox.r.uint(primaryBox.version === 0 ? 2 : 4);

    const items = new Map(readItemInfo(bytes, iinf).map((item) => [item.id, item]));
    const locations = readLocations(bytes, iloc, find('idat'));
    for (const { id, extents } of locations.entries) {
      if (items.has(id)) items.get(id).extents = extents;
    }
    if (!items.has(primary)) throw new Error(DAMAGED);

    const iprpBoxes = iprp ? children(bytes, iprp.data, iprp.end) : [];
    const ipco = iprpBoxes.find((b) => b.type === 'ipco');
    return {
      boxes, end, meta, metaBoxes, primary, items, locations, iprpBoxes,
      props: ipco ? children(bytes, ipco.data, ipco.end) : [],
      associations: iprpBoxes.filter((b) => b.type === 'ipma').map((b) => readAssociations(bytes, b)),
      refs: iref ? readReferences(bytes, iref) : [],
      groups: grpl ? readGroups(bytes, grpl) : [],
    };
  }

  function propsOf(heif, id) {
    return heif.associations.flatMap(({ entries, wide }) => entries
      .filter((e) => e.id === id)
      .flatMap((e) => e.props.map((p) => heif.props[propIndex(p, wide) - 1]).filter(Boolean)));
  }

  const readItem = (bytes, item) => Bin.concat(item.extents.map((x) => bytes.subarray(x.start, x.end)));

  // Sustituye los datos de un elemento por otros del mismo tamaño.
  function writeItem(bytes, item, data) {
    let pos = 0;
    for (const { start, end } of item.extents) {
      bytes.set(data.subarray(pos, pos + end - start), start);
      pos += end - start;
    }
  }

  /* ---------- Escritura ---------- */

  function uint(value, size) {
    const out = new Uint8Array(size);
    for (let i = size - 1, v = value; i >= 0; i--, v = Math.floor(v / 256)) out[i] = v % 256;
    return out;
  }

  function makeBox(type, ...parts) {
    const body = Bin.concat(parts);
    const name = Uint8Array.from(type, (ch) => ch.charCodeAt(0));
    return Bin.concat([uint(body.length + 8, 4), name, body]);
  }

  // Convierte una caja en espacio libre a cero, sin cambiar su tamaño.
  function blankBox(bytes, box) {
    bytes.fill(0, box.data, box.end);
    bytes.set(Uint8Array.from('free', (ch) => ch.charCodeAt(0)), box.start + 4);
  }

  /* Reescribe `meta` en su sitio sin los elementos (ids) ni las propiedades (cajas) indicados. */
  function rewriteMeta(bytes, heif, removedItems, removedProps) {
    const { meta, items, locations, refs } = heif;
    const raw = (box) => bytes.slice(box.start, box.end);
    const versionFlags = (box) => bytes.slice(box.data, box.data + 4);
    const isKept = (id) => !removedItems.has(id);

    const rebuild = {
      iinf(box) {
        const kept = [...items.values()].filter((i) => isKept(i.id));
        const countSize = bytes[box.data] === 0 ? 2 : 4;
        return makeBox('iinf', versionFlags(box), uint(kept.length, countSize), ...kept.map((i) => raw(i.box)));
      },
      iloc(box) {
        const kept = locations.entries.filter((e) => isKept(e.id));
        return makeBox('iloc', bytes.slice(box.data, box.data + 6), uint(kept.length, locations.idSize), ...kept.map(raw));
      },
      iref(box) {
        const kept = refs.filter((r) => isKept(r.from))
          .map((r) => ({ ...r, to: r.to.filter(isKept) }))
          .filter((r) => r.to.length);
        if (!kept.length) return new Uint8Array(0);
        return makeBox('iref', versionFlags(box), ...kept.map((r) => makeBox(
          r.type, uint(r.from, r.idSize), uint(r.to.length, 2), ...r.to.map((id) => uint(id, r.idSize)),
        )));
      },
      grpl() {
        const kept = heif.groups.map((g) => ({ ...g, left: g.ids.filter(isKept) }))
          .filter((g) => g.left.length === g.ids.length || g.left.length > 1);
        if (!kept.length) return new Uint8Array(0);
        return makeBox('grpl', ...kept.map((g) => makeBox(
          g.type, bytes.slice(g.box.data, g.box.data + 8), uint(g.left.length, 4),
          ...g.left.map((id) => uint(id, 4)), bytes.slice(g.idsEnd, g.box.end),
        )));
      },
      iprp() {
        return makeBox('iprp', ...heif.iprpBoxes.map((b) => {
          if (b.type === 'ipco') {
            // Las propiedades se citan por posición: se deja una caja vacía en el lugar de la quitada.
            return makeBox('ipco', ...heif.props.map((p) => (removedProps.has(p) ? makeBox('free') : raw(p))));
          }
          const table = heif.associations.find((a) => a.box === b);
          if (!table) return raw(b);
          const { idSize, wide } = table;
          const kept = table.entries.filter((e) => isKept(e.id)).map((e) => ({
            id: e.id,
            props: e.props.filter((p) => !removedProps.has(heif.props[propIndex(p, wide) - 1])),
          }));
          return makeBox('ipma', versionFlags(b), uint(kept.length, 4), ...kept.flatMap((e) => [
            uint(e.id, idSize), uint(e.props.length, 1), ...e.props.map((p) => uint(p, wide ? 2 : 1)),
          ]));
        }));
      },
    };

    const rebuilt = makeBox('meta', versionFlags(meta), ...heif.metaBoxes.map((b) => (
      rebuild[b.type] ? rebuild[b.type](b) : raw(b)
    )));
    const gap = meta.end - meta.start - rebuilt.length;
    if (gap < 0 || (gap > 0 && gap < 8)) throw new Error('No se pudo reescribir la estructura del archivo.');
    bytes.set(rebuilt, meta.start);
    if (gap) bytes.set(makeBox('free', new Uint8Array(gap - 8)), meta.start + rebuilt.length);
  }

  return { detect, parse, propsOf, readItem, writeItem, blankBox, rewriteMeta };
})();
