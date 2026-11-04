'use strict';

/* Lectura y edición de EXIF (estructura TIFF).
   La limpieza es "en el sitio": se quitan entradas de los directorios (IFD) y se
   ponen a cero sus datos, sin mover nada más. Así el resto del EXIF sigue siendo válido
   (por ejemplo, la orientación) y el tamaño del bloque no cambia. */
const Exif = (() => {
  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
  const PTR_EXIF = 0x8769;
  const PTR_GPS = 0x8825;
  const PTR_INTEROP = 0xA005;

  // Categorías que viven dentro del EXIF. Si se eligen todas, el bloque se quita entero.
  const CATEGORIES = ['gps', 'dates', 'device', 'author', 'settings', 'thumbnail', 'orientation', 'ai'];

  // Rastros típicos de herramientas de IA generativa en textos de metadatos.
  const AI_PATTERN = /stable[\s-]?diffusion|novelai|midjourney|dall[\s·-]?e|firefly|comfyui|invokeai|automatic1111|fooocus|negative prompt|sampler:|cfg scale|trainedAlgorithmicMedia|c2pa|contentauth|ai[\s-]generated|generated (by|with) ai|generad[oa] (con|por) ia/i;
  const looksLikeAi = (text) => AI_PATTERN.test(text);

  // Etiquetas de texto libre donde algunas herramientas de IA guardan el prompt o su nombre.
  const TEXT_TAGS = new Set([0x010E, 0x0131, 0x9286, 0x9C9B, 0x9C9C, 0x9C9F]);

  const CATEGORY_TAGS = {
    dates: [0x0132, 0x9003, 0x9004, 0x9010, 0x9011, 0x9012, 0x9290, 0x9291, 0x9292],
    device: [0x010F, 0x0110, 0x0131, 0x013C, 0x927C, 0xA420, 0xA430, 0xA431, 0xA432, 0xA433, 0xA434, 0xA435],
    author: [0x010D, 0x010E, 0x013B, 0x8298, 0x9286, 0x9C9B, 0x9C9C, 0x9C9D, 0x9C9E, 0x9C9F],
    orientation: [0x0112],
    xmp: [0x02BC],
    iptc: [0x83BB],
    icc: [0x8773],
  };
  const TAG_CATEGORY = new Map();
  for (const [category, tags] of Object.entries(CATEGORY_TAGS)) {
    for (const tag of tags) TAG_CATEGORY.set(tag, category);
  }

  // Etiquetas del IFD Exif que describen la estructura de la imagen y no son personales.
  const STRUCTURAL = new Set([0x9000, 0x9101, 0xA000, 0xA001, 0xA002, 0xA003, 0xA500, PTR_INTEROP]);

  const TAG_NAMES = {
    0x010D: 'Nombre del documento', 0x010E: 'Descripción', 0x010F: 'Fabricante', 0x0110: 'Modelo',
    0x0112: 'Orientación', 0x0131: 'Software', 0x0132: 'Fecha de modificación', 0x013B: 'Autor',
    0x013C: 'Equipo', 0x02BC: 'XMP incrustado', 0x8298: 'Copyright', 0x829A: 'Tiempo de exposición',
    0x829D: 'Apertura', 0x83BB: 'IPTC incrustado', 0x8773: 'Perfil ICC incrustado',
    0x8822: 'Programa de exposición', 0x8827: 'ISO', 0x8830: 'Tipo de sensibilidad',
    0x8832: 'Índice de exposición', 0x9003: 'Fecha de captura', 0x9004: 'Fecha de digitalización',
    0x9010: 'Zona horaria', 0x9011: 'Zona horaria (captura)', 0x9012: 'Zona horaria (digitalización)',
    0x9201: 'Velocidad de obturación', 0x9202: 'Apertura (APEX)', 0x9203: 'Brillo',
    0x9204: 'Compensación de exposición', 0x9205: 'Apertura máxima', 0x9206: 'Distancia al sujeto',
    0x9207: 'Modo de medición', 0x9208: 'Fuente de luz', 0x9209: 'Flash', 0x920A: 'Distancia focal',
    0x9214: 'Área del sujeto', 0x927C: 'Nota del fabricante', 0x9286: 'Comentario',
    0x9290: 'Subsegundos', 0x9291: 'Subsegundos (captura)', 0x9292: 'Subsegundos (digitalización)',
    0xA217: 'Tipo de sensor', 0xA300: 'Origen', 0xA301: 'Tipo de escena',
    0xA401: 'Procesado personalizado', 0xA402: 'Modo de exposición', 0xA403: 'Balance de blancos',
    0xA404: 'Zoom digital', 0xA405: 'Focal equivalente 35 mm', 0xA406: 'Tipo de captura',
    0xA420: 'ID único de imagen', 0xA430: 'Propietario de la cámara', 0xA431: 'Número de serie',
    0xA432: 'Especificación del objetivo', 0xA433: 'Fabricante del objetivo',
    0xA434: 'Modelo del objetivo', 0xA435: 'Nº de serie del objetivo',
    0x9C9B: 'Título (Windows)', 0x9C9C: 'Comentario (Windows)', 0x9C9D: 'Autor (Windows)',
    0x9C9E: 'Palabras clave (Windows)', 0x9C9F: 'Asunto (Windows)',
  };

  const ORIENTATION = {
    1: 'Normal', 2: 'Volteada en horizontal', 3: 'Girada 180°', 4: 'Volteada en vertical',
    5: 'Girada 90° y volteada', 6: 'Girada 90° a la derecha', 7: 'Girada 90° a la izquierda y volteada',
    8: 'Girada 90° a la izquierda',
  };

  const utf8 = new TextDecoder('utf-8');

  function categoryOf(ifdName, tag) {
    if (ifdName === 'gps') return 'gps';
    if (ifdName === 'ifd1') return 'thumbnail';
    if (ifdName === 'interop') return null;
    if (tag === PTR_GPS) return 'gps';
    const category = TAG_CATEGORY.get(tag);
    if (category) return category;
    if (ifdName === 'exif' && !STRUCTURAL.has(tag)) return 'settings';
    return null;
  }

  // Como categoryOf, pero mira el contenido de los textos para detectar datos de IA.
  function entryCategory(ctx, ifdName, e) {
    const category = categoryOf(ifdName, e.tag);
    if (category && TEXT_TAGS.has(e.tag) && looksLikeAi(formatEntry(ctx, e))) return 'ai';
    return category;
  }

  function parse(tiff) {
    if (tiff.length < 8) throw new Error('EXIF demasiado corto');
    const order = Bin.ascii(tiff, 0, 2);
    if (order !== 'II' && order !== 'MM') throw new Error('EXIF sin orden de bytes válido');
    const le = order === 'II';
    const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const u16 = (o) => view.getUint16(o, le);
    const u32 = (o) => view.getUint32(o, le);
    if (u16(2) !== 42) throw new Error('EXIF sin cabecera TIFF');

    const ifds = [];
    const seen = new Set();

    function readIfd(offset, name) {
      if (!offset || seen.has(offset) || offset + 2 > tiff.length) return null;
      seen.add(offset);
      const count = u16(offset);
      if (offset + 2 + count * 12 + 4 > tiff.length) throw new Error('IFD fuera de rango');
      const entries = [];
      for (let i = 0; i < count; i++) {
        const pos = offset + 2 + i * 12;
        const type = u16(pos + 2);
        const cnt = u32(pos + 4);
        const size = (TYPE_SIZE[type] || 1) * cnt;
        entries.push({ tag: u16(pos), type, count: cnt, size, pos, dataOffset: size <= 4 ? pos + 8 : u32(pos + 8) });
      }
      const ifd = { name, offset, entries, nextOffset: u32(offset + 2 + count * 12) };
      ifds.push(ifd);
      return ifd;
    }

    const ifd0 = readIfd(u32(4), 'ifd0');
    if (ifd0) {
      for (const e of ifd0.entries) {
        if (e.tag === PTR_EXIF) {
          const exif = readIfd(u32(e.pos + 8), 'exif');
          const interop = exif && exif.entries.find((x) => x.tag === PTR_INTEROP);
          if (interop) readIfd(u32(interop.pos + 8), 'interop');
        }
        if (e.tag === PTR_GPS) readIfd(u32(e.pos + 8), 'gps');
      }
      if (ifd0.nextOffset) readIfd(ifd0.nextOffset, 'ifd1');
    }

    return { tiff, view, le, ifds, ifd: (name) => ifds.find((i) => i.name === name) };
  }

  function readValue(ctx, e) {
    const { tiff, view, le } = ctx;
    const o = e.dataOffset;
    if (o + e.size > tiff.length) return null;
    const list = (n, read) => (n === 1 ? read(0) : Array.from({ length: Math.min(n, 16) }, (_, i) => read(i)));
    switch (e.type) {
      case 2: return utf8.decode(tiff.subarray(o, o + e.size)).replace(/\0[\s\S]*$/, '').trim();
      case 3: return list(e.count, (i) => view.getUint16(o + i * 2, le));
      case 4: return list(e.count, (i) => view.getUint32(o + i * 4, le));
      case 8: return list(e.count, (i) => view.getInt16(o + i * 2, le));
      case 9: return list(e.count, (i) => view.getInt32(o + i * 4, le));
      case 5:
      case 10: return list(e.count, (i) => {
        const p = o + i * 8;
        const num = e.type === 5 ? view.getUint32(p, le) : view.getInt32(p, le);
        const den = e.type === 5 ? view.getUint32(p + 4, le) : view.getInt32(p + 4, le);
        return den ? num / den : 0;
      });
      case 1:
      case 6:
      case 7: return tiff.subarray(o, o + e.size);
      default: return null;
    }
  }

  const round = (n) => (typeof n === 'number' ? Math.round(n * 10000) / 10000 : n);

  function printable(bytes) {
    if (bytes.length > 64) return null;
    const trimmed = bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0));
    if (!trimmed.length || trimmed.some((b) => b < 0x20 || b > 0x7E)) return null;
    return Bin.ascii(trimmed, 0, trimmed.length);
  }

  function decodeUserComment(bytes, le) {
    if (bytes.length <= 8) return '';
    const code = Bin.ascii(bytes, 0, 8);
    const body = bytes.subarray(8);
    if (!code.startsWith('UNICODE')) return utf8.decode(body).replace(/\0/g, '').trim();
    // Cada programa elige un orden de bytes distinto: en texto latino, el byte nulo delata cuál es.
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < Math.min(body.length, 64); i++) {
      if (body[i] === 0) i % 2 ? oddZeros++ : evenZeros++;
    }
    const bigEndian = evenZeros === oddZeros ? !le : evenZeros > oddZeros;
    const text = new TextDecoder(bigEndian ? 'utf-16be' : 'utf-16le').decode(body);
    return text.replace(/\0/g, '').trim();
  }

  function formatEntry(ctx, e) {
    const v = readValue(ctx, e);
    if (v == null) return '';
    switch (e.tag) {
      case 0x0112: return ORIENTATION[v] || String(v);
      case 0x829A: return v > 0 && v < 1 ? `1/${Math.round(1 / v)} s` : `${round(v)} s`;
      case 0x829D: return `f/${round(v)}`;
      case 0x920A: return `${round(v)} mm`;
      case 0x927C: return `${Bin.formatSize(e.size)} de datos privados`;
      case 0x9286: return decodeUserComment(v, ctx.le);
      case 0x9C9B: case 0x9C9C: case 0x9C9D: case 0x9C9E: case 0x9C9F:
        return new TextDecoder('utf-16le').decode(v).replace(/\0/g, '').trim();
    }
    if (v instanceof Uint8Array) return printable(v) ?? Bin.formatSize(v.length);
    if (Array.isArray(v)) return v.map(round).join(', ') + (e.count > v.length ? '…' : '');
    if (typeof v === 'number') return String(round(v));
    return v;
  }

  function toDegrees(dms, ref) {
    if (!Array.isArray(dms) || dms.length < 3) return null;
    let deg = dms[0] + dms[1] / 60 + dms[2] / 3600;
    if (!Number.isFinite(deg)) return null;
    if (ref === 'S' || ref === 'W') deg = -deg;
    return Math.round(deg * 1e6) / 1e6;
  }

  function describeGps(ctx, ifd) {
    const get = (tag) => {
      const e = ifd.entries.find((x) => x.tag === tag);
      return e ? readValue(ctx, e) : null;
    };
    const items = [];
    const lat = toDegrees(get(2), get(1));
    const lon = toDegrees(get(4), get(3));
    if (lat != null && lon != null) {
      items.push({
        category: 'gps',
        label: 'Coordenadas',
        value: `${lat.toFixed(6)}, ${lon.toFixed(6)}`,
        link: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`,
      });
    }
    const alt = get(6);
    if (typeof alt === 'number') {
      const ref = get(5);
      const below = ref instanceof Uint8Array && ref[0] === 1;
      items.push({ category: 'gps', label: 'Altitud', value: `${below ? '-' : ''}${round(alt)} m` });
    }
    const date = get(0x1D);
    if (typeof date === 'string' && date) items.push({ category: 'gps', label: 'Fecha GPS', value: date });
    if (!items.length && ifd.entries.length) {
      items.push({ category: 'gps', label: 'Datos GPS', value: `${ifd.entries.length} etiqueta(s)` });
    }
    return items;
  }

  function thumbnailRange(ctx, ifd1) {
    const offset = ifd1.entries.find((e) => e.tag === 0x0201);
    const length = ifd1.entries.find((e) => e.tag === 0x0202);
    if (!offset || !length) return null;
    return { start: readValue(ctx, offset), length: readValue(ctx, length) };
  }

  function describe(tiff) {
    const ctx = parse(tiff);
    const items = [];
    for (const ifd of ctx.ifds) {
      if (ifd.name === 'interop') continue;
      if (ifd.name === 'gps') {
        items.push(...describeGps(ctx, ifd));
        continue;
      }
      if (ifd.name === 'ifd1') {
        const thumb = thumbnailRange(ctx, ifd);
        const value = thumb ? `Imagen JPEG de ${Bin.formatSize(thumb.length)}` : 'Presente';
        items.push({ category: 'thumbnail', label: 'Miniatura', value });
        continue;
      }
      for (const e of ifd.entries) {
        if (e.tag === PTR_EXIF || e.tag === PTR_GPS) continue;
        const category = entryCategory(ctx, ifd.name, e);
        if (!category) continue;
        const value = formatEntry(ctx, e);
        if (value === '') continue;
        const label = TAG_NAMES[e.tag] || `Etiqueta 0x${e.tag.toString(16).toUpperCase().padStart(4, '0')}`;
        items.push({ category, label, value: Bin.truncate(value) });
      }
    }
    return items;
  }

  function zero(tiff, start, length) {
    const s = Math.max(0, start);
    const e = Math.min(tiff.length, start + length);
    if (e > s) tiff.fill(0, s, e);
  }

  // Borra un IFD completo: sus datos y su propia estructura.
  function wipeIfd(ctx, ifd) {
    for (const e of ifd.entries) if (e.size > 4) zero(ctx.tiff, e.dataOffset, e.size);
    if (ifd.name === 'ifd1') {
      const thumb = thumbnailRange(ctx, ifd);
      if (thumb) zero(ctx.tiff, thumb.start, thumb.length);
    }
    zero(ctx.tiff, ifd.offset, 2 + ifd.entries.length * 12 + 4);
  }

  // Quita entradas de un IFD compactando las que quedan en el mismo lugar.
  function removeEntries(ctx, ifd, remove) {
    const { tiff, view, le } = ctx;
    for (const e of remove) if (e.size > 4) zero(tiff, e.dataOffset, e.size);
    const keep = ifd.entries.filter((e) => !remove.includes(e));
    const saved = keep.map((e) => tiff.slice(e.pos, e.pos + 12));
    zero(tiff, ifd.offset, 2 + ifd.entries.length * 12 + 4);
    view.setUint16(ifd.offset, keep.length, le);
    saved.forEach((entry, i) => tiff.set(entry, ifd.offset + 2 + i * 12));
    view.setUint32(ifd.offset + 2 + keep.length * 12, ifd.nextOffset, le);
  }

  // Modifica `tiff` en el sitio quitando las categorías elegidas.
  function clean(tiff, selected) {
    const ctx = parse(tiff);
    const ifd0 = ctx.ifd('ifd0');
    if (!ifd0) return;

    const ifd1 = ctx.ifd('ifd1');
    if (ifd1 && selected.has('thumbnail')) {
      wipeIfd(ctx, ifd1);
      ifd0.nextOffset = 0;
      ctx.view.setUint32(ifd0.offset + 2 + ifd0.entries.length * 12, 0, ctx.le);
    }
    const gps = ctx.ifd('gps');
    if (gps && selected.has('gps')) wipeIfd(ctx, gps);

    for (const ifd of [ifd0, ctx.ifd('exif')]) {
      if (!ifd) continue;
      const remove = ifd.entries.filter((e) => {
        const category = entryCategory(ctx, ifd.name, e);
        return category && selected.has(category);
      });
      if (remove.length) removeEntries(ctx, ifd, remove);
    }
  }

  return { CATEGORIES, looksLikeAi, describe, clean };
})();
