'use strict';

/* Lectura y limpieza de metadatos por formato (JPEG, PNG, WebP, HEIC y AVIF).
   Solo se quitan o editan los bloques de metadatos: los datos de la imagen se copian
   byte a byte, sin decodificar ni recomprimir, así que la calidad no cambia. */
const Formats = (() => {
  const utf8 = new TextDecoder('utf-8');
  const latin1 = new TextDecoder('latin1');

  /* ---------- Compartido ---------- */

  function describeExif(tiff) {
    try {
      return Exif.describe(tiff);
    } catch {
      return [{ category: 'other', label: 'EXIF', value: 'Bloque EXIF dañado o no estándar' }];
    }
  }

  // Devuelve el bloque con el EXIF limpiado en su sitio, o null si hay que quitarlo entero.
  function cleanExifBlock(block, tiffOffset, selected) {
    if (Exif.CATEGORIES.every((c) => selected.has(c))) return null;
    if (!Exif.CATEGORIES.some((c) => selected.has(c))) return block;
    try {
      Exif.clean(block.subarray(tiffOffset), selected);
      return block;
    } catch {
      return null; // si no se puede editar con seguridad, se quita completo
    }
  }

  // Algunos programas anteponen "Exif\0\0" al TIFF también en PNG y WebP.
  const tiffStart = (data) => (Bin.startsWith(data, 0, 'Exif\0\0') ? 6 : 0);

  function xmpSummary(text, size) {
    const hints = [Bin.formatSize(size)];
    const tool = text.match(/CreatorTool(?:="|>)([^"<]+)/);
    if (tool) hints.push(`software: ${tool[1]}`);
    if (/GPSLatitude/.test(text)) hints.push('incluye ubicación');
    if (/xmpMM:History/.test(text)) hints.push('historial de edición');
    if (Exif.looksLikeAi(text)) hints.push('marcas de IA');
    return hints.join(' · ');
  }

  function trailingItem(tail) {
    let hasImage = false;
    for (let i = 0; i + 2 < tail.length && !hasImage; i++) {
      hasImage = tail[i] === 0xFF && tail[i + 1] === 0xD8 && tail[i + 2] === 0xFF;
    }
    const value = Bin.formatSize(tail.length) + (hasImage ? ' · contiene otra imagen' : '');
    return { category: 'other', label: 'Datos tras el final de la imagen', value };
  }

  /* ---------- JPEG ---------- */

  const XMP_SIG = 'http://ns.adobe.com/xap/1.0/\0';
  const XMP_EXT_SIG = 'http://ns.adobe.com/xmp/extension/\0';

  // Recorre los datos comprimidos hasta el marcador de fin de imagen (EOI).
  function findEoi(bytes, pos) {
    while (pos < bytes.length - 1) {
      if (bytes[pos] !== 0xFF) { pos++; continue; }
      const next = bytes[pos + 1];
      if (next === 0xFF) { pos++; continue; }
      if (next === 0x00 || (next >= 0xD0 && next <= 0xD7)) { pos += 2; continue; }
      if (next === 0xD9) return pos + 2;
      pos += 2 + ((bytes[pos + 2] << 8) | bytes[pos + 3]); // segmento entre barridos (JPEG progresivo)
    }
    return bytes.length;
  }

  const jpeg = {
    parse(bytes) {
      const segments = [];
      let pos = 2;
      while (pos < bytes.length) {
        if (bytes[pos] !== 0xFF) throw new Error('El archivo JPEG está dañado.');
        let m = pos + 1;
        while (bytes[m] === 0xFF) m++;
        const marker = bytes[m];
        if (marker === 0xD9) break;
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
          segments.push({ marker, start: pos, data: m + 1, end: m + 1 });
          pos = m + 1;
          continue;
        }
        const end = m + 1 + ((bytes[m + 1] << 8) | bytes[m + 2]);
        if (end > bytes.length) throw new Error('El archivo JPEG está incompleto.');
        if (marker === 0xDA) return { segments, imageStart: pos, imageEnd: findEoi(bytes, end) };
        segments.push({ marker, start: pos, data: m + 3, end });
        pos = end;
      }
      throw new Error('El JPEG no contiene datos de imagen.');
    },

    category(bytes, s) {
      const { marker, data } = s;
      if (marker === 0xE1) {
        if (Bin.startsWith(bytes, data, 'Exif\0\0')) return 'exif';
        if (Bin.startsWith(bytes, data, XMP_SIG) || Bin.startsWith(bytes, data, XMP_EXT_SIG)) {
          return Exif.looksLikeAi(utf8.decode(bytes.subarray(data, s.end))) ? 'ai' : 'xmp';
        }
        return 'other';
      }
      if (marker === 0xE2) return Bin.startsWith(bytes, data, 'ICC_PROFILE\0') ? 'icc' : 'other';
      if (marker === 0xEB && Bin.startsWith(bytes, data, 'JP')) return 'ai'; // JUMBF: credenciales C2PA
      if (marker === 0xED) return 'iptc';
      if (marker === 0xFE) return 'comments';
      // APP0 (JFIF) y APP14 (Adobe) son necesarios para decodificar bien la imagen.
      if (marker === 0xE0 || marker === 0xEE) return null;
      if (marker >= 0xE3 && marker <= 0xEF) return 'other';
      return null;
    },

    describeSegment(category, marker, payload) {
      switch (category) {
        case 'xmp': return { category, label: 'Paquete XMP', value: xmpSummary(utf8.decode(payload), payload.length) };
        case 'ai': return { category, label: 'XMP con marcas de IA', value: xmpSummary(utf8.decode(payload), payload.length) };
        case 'iptc': return { category, label: 'Bloque IPTC / Photoshop', value: Bin.formatSize(payload.length) };
        case 'comments': return { category, label: 'Comentario', value: Bin.truncate(utf8.decode(payload).replace(/\0/g, '').trim()) || '(vacío)' };
        case 'icc': return { category, label: 'Perfil de color ICC', value: Bin.formatSize(payload.length) };
        default: {
          const nul = payload.indexOf(0);
          const id = Bin.ascii(payload, 0, Math.min(nul < 0 ? 0 : nul, 24)).replace(/[^\x20-\x7E]/g, '');
          const extra = id === 'MPF' ? ' · imágenes adicionales' : '';
          return { category, label: `Segmento APP${marker - 0xE0}${id ? ` (${id})` : ''}`, value: Bin.formatSize(payload.length) + extra };
        }
      }
    },

    describe(bytes) {
      const { segments, imageEnd } = jpeg.parse(bytes);
      const items = [];
      let c2paSize = 0; // C2PA suele repartirse en varios segmentos APP11: se muestra como uno solo
      for (const s of segments) {
        const category = jpeg.category(bytes, s);
        if (!category) continue;
        const payload = bytes.subarray(s.data, s.end);
        if (category === 'exif') items.push(...describeExif(payload.subarray(6)));
        else if (s.marker === 0xEB) c2paSize += payload.length;
        else items.push(jpeg.describeSegment(category, s.marker, payload));
      }
      if (c2paSize) items.push({ category: 'ai', label: 'Credenciales de contenido (C2PA)', value: Bin.formatSize(c2paSize) });
      if (imageEnd < bytes.length) items.push(trailingItem(bytes.subarray(imageEnd)));
      return items;
    },

    clean(bytes, selected) {
      const { segments, imageStart, imageEnd } = jpeg.parse(bytes);
      const parts = [bytes.subarray(0, 2)];
      for (const s of segments) {
        const category = jpeg.category(bytes, s);
        if (category === 'exif') {
          const block = cleanExifBlock(bytes.slice(s.start, s.end), s.data - s.start + 6, selected);
          if (block) parts.push(block);
        } else if (!category || !selected.has(category)) {
          parts.push(bytes.subarray(s.start, s.end));
        }
      }
      parts.push(bytes.subarray(imageStart, imageEnd));
      if (imageEnd < bytes.length && !selected.has('other')) parts.push(bytes.subarray(imageEnd));
      return Bin.concat(parts);
    },
  };

  /* ---------- PNG ---------- */

  const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';

  // Bloques auxiliares que no contienen datos personales y afectan a cómo se ve la imagen.
  const PNG_KEEP = new Set(['tRNS', 'pHYs', 'sBIT', 'bKGD', 'hIST', 'sPLT', 'gAMA', 'cHRM', 'sRGB', 'cICP', 'mDCv', 'cLLi', 'acTL', 'fcTL', 'fdAT']);

  const PNG_TEXT_CATEGORY = {
    Author: 'author', Copyright: 'author', Title: 'author', Description: 'author',
    Software: 'device', Source: 'device', 'Creation Time': 'dates',
  };

  // Claves donde Stable Diffusion (A1111/Forge), ComfyUI, InvokeAI o Fooocus guardan prompts y parámetros.
  const PNG_AI_KEYWORDS = new Set(['parameters', 'prompt', 'workflow', 'Dream', 'sd-metadata', 'invokeai_metadata', 'invokeai_graph', 'generation_data', 'fooocus_scheme']);

  const png = {
    parse(bytes) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const chunks = [];
      let pos = 8;
      while (pos + 12 <= bytes.length) {
        const length = view.getUint32(pos);
        const end = pos + 12 + length;
        if (end > bytes.length) throw new Error('El archivo PNG está incompleto.');
        const type = Bin.ascii(bytes, pos + 4, 4);
        chunks.push({ type, start: pos, data: pos + 8, length, end });
        pos = end;
        if (type === 'IEND') break;
      }
      return { chunks, end: pos };
    },

    text(bytes, c) {
      const data = bytes.subarray(c.data, c.data + c.length);
      const nul = data.indexOf(0);
      if (nul < 0) return { keyword: latin1.decode(data), text: '' };
      const keyword = latin1.decode(data.subarray(0, nul));
      if (c.type === 'tEXt') return { keyword, text: latin1.decode(data.subarray(nul + 1)) };
      if (c.type === 'zTXt') return { keyword, text: `(texto comprimido, ${Bin.formatSize(data.length)})` };
      // iTXt: palabra clave \0 compresión método idioma \0 palabra traducida \0 texto
      const compressed = data[nul + 1] === 1;
      const lang = data.indexOf(0, nul + 3);
      const translated = lang < 0 ? -1 : data.indexOf(0, lang + 1);
      if (compressed || translated < 0) return { keyword, text: `(texto comprimido, ${Bin.formatSize(data.length)})` };
      return { keyword, text: utf8.decode(data.subarray(translated + 1)) };
    },

    category(bytes, c) {
      if ((bytes[c.start + 4] & 0x20) === 0) return null; // bloque crítico: forma parte de la imagen
      if (c.type === 'eXIf') return 'exif';
      if (c.type === 'caBX') return 'ai';
      if (c.type === 'tEXt' || c.type === 'zTXt' || c.type === 'iTXt') {
        const { keyword, text } = png.text(bytes, c);
        if (PNG_AI_KEYWORDS.has(keyword) || Exif.looksLikeAi(text)) return 'ai';
        if (keyword === 'XML:com.adobe.xmp') return 'xmp';
        return PNG_TEXT_CATEGORY[keyword] || 'comments';
      }
      if (c.type === 'tIME') return 'dates';
      if (c.type === 'iCCP') return 'icc';
      if (PNG_KEEP.has(c.type)) return null;
      return 'other';
    },

    describeChunk(bytes, c, category) {
      const data = bytes.subarray(c.data, c.data + c.length);
      if (c.type === 'tIME') {
        const pad = (n) => String(n).padStart(2, '0');
        const year = (data[0] << 8) | data[1];
        return { category, label: 'Fecha de modificación', value: `${year}-${pad(data[2])}-${pad(data[3])} ${pad(data[4])}:${pad(data[5])}:${pad(data[6])}` };
      }
      if (c.type === 'iCCP') return { category, label: 'Perfil de color ICC', value: `${png.text(bytes, c).keyword} · ${Bin.formatSize(c.length)}` };
      if (c.type === 'caBX') return { category, label: 'Credenciales de contenido (C2PA)', value: Bin.formatSize(c.length) };
      if (c.type === 'tEXt' || c.type === 'zTXt' || c.type === 'iTXt') {
        const { keyword, text } = png.text(bytes, c);
        if (keyword === 'XML:com.adobe.xmp') {
          return { category, label: category === 'ai' ? 'XMP con marcas de IA' : 'Paquete XMP', value: xmpSummary(text, c.length) };
        }
        return { category, label: keyword || 'Texto', value: Bin.truncate(text.trim()) || '(vacío)' };
      }
      return { category, label: `Bloque ${c.type}`, value: Bin.formatSize(c.length) };
    },

    describe(bytes) {
      const { chunks, end } = png.parse(bytes);
      const items = [];
      for (const c of chunks) {
        const category = png.category(bytes, c);
        if (!category) continue;
        if (category === 'exif') {
          const data = bytes.subarray(c.data, c.data + c.length);
          items.push(...describeExif(data.subarray(tiffStart(data))));
        } else {
          items.push(png.describeChunk(bytes, c, category));
        }
      }
      if (end < bytes.length) items.push(trailingItem(bytes.subarray(end)));
      return items;
    },

    clean(bytes, selected) {
      const { chunks, end } = png.parse(bytes);
      const parts = [bytes.subarray(0, 8)];
      for (const c of chunks) {
        const category = png.category(bytes, c);
        if (category === 'exif') {
          const offset = 8 + tiffStart(bytes.subarray(c.data, c.data + c.length));
          const chunk = cleanExifBlock(bytes.slice(c.start, c.end), offset, selected);
          if (!chunk) continue;
          new DataView(chunk.buffer).setUint32(chunk.length - 4, Bin.crc32(chunk, 4, chunk.length - 4));
          parts.push(chunk);
        } else if (!category || !selected.has(category)) {
          parts.push(bytes.subarray(c.start, c.end));
        }
      }
      if (end < bytes.length && !selected.has('other')) parts.push(bytes.subarray(end));
      return Bin.concat(parts);
    },
  };

  /* ---------- WebP ---------- */

  const WEBP_IMAGE_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF']);
  const VP8X_FLAGS = { ICCP: 0x20, EXIF: 0x08, 'XMP ': 0x04 };

  const webp = {
    parse(bytes) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const riffEnd = Math.min(bytes.length, 8 + view.getUint32(4, true));
      const chunks = [];
      let pos = 12;
      while (pos + 8 <= riffEnd) {
        const size = view.getUint32(pos + 4, true);
        if (pos + 8 + size > riffEnd) throw new Error('El archivo WebP está dañado.');
        const end = Math.min(pos + 8 + size + (size & 1), riffEnd);
        chunks.push({ type: Bin.ascii(bytes, pos, 4), start: pos, data: pos + 8, size, end });
        pos = end;
      }
      return { chunks, end: riffEnd };
    },

    category(bytes, c) {
      if (c.type === 'EXIF') return 'exif';
      if (c.type === 'C2PA') return 'ai';
      if (c.type === 'XMP ') return Exif.looksLikeAi(utf8.decode(bytes.subarray(c.data, c.data + c.size))) ? 'ai' : 'xmp';
      if (c.type === 'ICCP') return 'icc';
      return WEBP_IMAGE_CHUNKS.has(c.type) ? null : 'other';
    },

    describe(bytes) {
      const { chunks, end } = webp.parse(bytes);
      const items = [];
      for (const c of chunks) {
        const category = webp.category(bytes, c);
        const data = bytes.subarray(c.data, c.data + c.size);
        if (category === 'exif') items.push(...describeExif(data.subarray(tiffStart(data))));
        else if (c.type === 'C2PA') items.push({ category, label: 'Credenciales de contenido (C2PA)', value: Bin.formatSize(c.size) });
        else if (c.type === 'XMP ') items.push({ category, label: category === 'ai' ? 'XMP con marcas de IA' : 'Paquete XMP', value: xmpSummary(utf8.decode(data), c.size) });
        else if (category === 'icc') items.push({ category, label: 'Perfil de color ICC', value: Bin.formatSize(c.size) });
        else if (category) items.push({ category, label: `Bloque ${c.type.trim()}`, value: Bin.formatSize(c.size) });
      }
      if (end < bytes.length) items.push(trailingItem(bytes.subarray(end)));
      return items;
    },

    clean(bytes, selected) {
      const { chunks, end } = webp.parse(bytes);
      const kept = [];
      for (const c of chunks) {
        const category = webp.category(bytes, c);
        let chunk = bytes.slice(c.start, c.end);
        if (category === 'exif') {
          chunk = cleanExifBlock(chunk, 8 + tiffStart(bytes.subarray(c.data, c.data + c.size)), selected);
          if (!chunk) continue;
        } else if (category && selected.has(category)) {
          continue;
        }
        kept.push({ type: c.type, chunk });
      }

      // La cabecera VP8X declara qué bloques opcionales hay: hay que mantenerla coherente.
      const vp8x = kept.find((k) => k.type === 'VP8X');
      if (vp8x) {
        for (const [type, flag] of Object.entries(VP8X_FLAGS)) {
          if (kept.some((k) => k.type === type)) vp8x.chunk[8] |= flag;
          else vp8x.chunk[8] &= ~flag;
        }
      }

      const body = Bin.concat(kept.map((k) => k.chunk));
      const header = bytes.slice(0, 12);
      new DataView(header.buffer).setUint32(4, 4 + body.length, true);
      const tail = end < bytes.length && !selected.has('other') ? [bytes.subarray(end)] : [];
      return Bin.concat([header, body, ...tail]);
    },
  };

  /* ---------- HEIC / AVIF ---------- */

  const HEIF_UUID = {
    C2PA: '\xD8\xFE\xC3\xD6\x1B\x0E\x48\x3C\x92\x97\x58\x28\x87\x7E\xC4\x81',
    XMP: '\xBE\x7A\xCF\xCB\x97\xA9\x42\xE8\x9C\x71\x99\x94\x91\xE3\xAF\xAC',
  };

  // Imágenes auxiliares que cambian cómo se ve la foto: transparencia y mapa HDR.
  const HEIF_KEEP_AUX = /:alpha$|auxid:1$|hdrgainmap/i;

  const heif = {
    auxType(bytes, h, id) {
      const box = Heif.propsOf(h, id).find((p) => p.type === 'auxC');
      return box ? utf8.decode(bytes.subarray(box.data + 4, box.end)).split('\0')[0] : '';
    },

    // Añade a `ids` todo lo que hace falta para decodificarlos (por ejemplo, los mosaicos).
    addDependencies(h, ids) {
      for (const id of ids) { // un Set también recorre lo que se añade durante el bucle
        for (const r of h.refs) {
          if (r.from === id && !['thmb', 'auxl', 'cdsc'].includes(r.type)) r.to.forEach((to) => ids.add(to));
        }
      }
      return ids;
    },

    // Elementos que forman la foto visible.
    visibleItems(bytes, h) {
      const ids = new Set([h.primary]);
      for (const g of h.groups) {
        if (g.type === 'altr' && g.ids.includes(h.primary)) g.ids.forEach((id) => ids.add(id));
      }
      for (const r of h.refs) { // versión HDR derivada de la imagen principal
        if (r.type === 'dimg' && r.to.includes(h.primary) && h.items.get(r.from)?.type === 'tmap') ids.add(r.from);
      }
      heif.addDependencies(h, ids);
      for (const r of h.refs) {
        if (r.type === 'auxl' && r.to.some((id) => ids.has(id)) && HEIF_KEEP_AUX.test(heif.auxType(bytes, h, r.from))) ids.add(r.from);
      }
      return heif.addDependencies(h, ids);
    },

    itemCategories(bytes, h) {
      const visible = heif.visibleItems(bytes, h);
      const thumbs = heif.addDependencies(h, new Set(h.refs.filter((r) => r.type === 'thmb').map((r) => r.from)));
      const categories = new Map();
      for (const item of h.items.values()) {
        let category = 'other';
        if (visible.has(item.id)) category = null;
        else if (item.type === 'Exif') category = 'exif';
        else if (item.type === 'mime' && item.contentType === 'application/rdf+xml') {
          // El XMP que solo describe el mapa HDR es necesario para interpretarlo.
          const targets = h.refs.filter((r) => r.type === 'cdsc' && r.from === item.id).flatMap((r) => r.to);
          const forGainMap = targets.length > 0
            && targets.every((id) => visible.has(id) && /hdrgainmap/i.test(heif.auxType(bytes, h, id)));
          if (forGainMap) category = null;
          else category = Exif.looksLikeAi(utf8.decode(Heif.readItem(bytes, item))) ? 'ai' : 'xmp';
        } else if (thumbs.has(item.id)) category = 'thumbnail';
        categories.set(item.id, category);
      }
      return categories;
    },

    propCategory(bytes, p) {
      if (p.type === 'colr') return ['prof', 'rICC'].includes(Bin.ascii(bytes, p.data, 4)) ? 'icc' : null;
      if (p.type === 'udes') return 'author';
      if (p.type === 'crtt' || p.type === 'mdft') return 'dates';
      return null;
    },

    boxCategory(bytes, b) {
      if (['ftyp', 'meta', 'mdat'].includes(b.type)) return null;
      if (['free', 'skip', 'wide'].includes(b.type)) return bytes.subarray(b.data, b.end).some((x) => x !== 0) ? 'other' : null;
      if (b.type === 'uuid') {
        if (Bin.startsWith(bytes, b.data, HEIF_UUID.C2PA)) return 'ai';
        if (Bin.startsWith(bytes, b.data, HEIF_UUID.XMP)) {
          return Exif.looksLikeAi(utf8.decode(bytes.subarray(b.data + 16, b.end))) ? 'ai' : 'xmp';
        }
      }
      return 'other';
    },

    // El bloque EXIF empieza con 4 bytes que indican dónde está la cabecera TIFF.
    tiffOffset(data) {
      if (data.length < 4) return 0;
      const offset = 4 + new DataView(data.buffer, data.byteOffset).getUint32(0);
      const start = offset < data.length ? offset : 4;
      return start + tiffStart(data.subarray(start));
    },

    xmpItem(category, data) {
      return { category, label: category === 'ai' ? 'XMP con marcas de IA' : 'Paquete XMP', value: xmpSummary(utf8.decode(data), data.length) };
    },

    describeOther(bytes, h, item, bytesUsed) {
      const size = Bin.formatSize(bytesUsed);
      if (item.type === 'mime') return { category: 'other', label: `Datos ${item.contentType || 'sin tipo'}`, value: size };
      const aux = heif.auxType(bytes, h, item.id);
      if (/auxid:2$|depth|disparity/i.test(aux)) return { category: 'other', label: 'Mapa de profundidad', value: size };
      if (aux) return { category: 'other', label: 'Imagen auxiliar', value: `${aux.split(':').pop()} · ${size}` };
      return { category: 'other', label: `Imagen o elemento adicional (${item.type.trim()})`, value: size };
    },

    describe(bytes) {
      const h = Heif.parse(bytes);
      const items = [];
      const categories = heif.itemCategories(bytes, h);
      // Los mosaicos de una imagen dividida se cuentan junto a ella, no uno a uno.
      const tiles = new Set(h.refs.filter((r) => r.type === 'dimg').flatMap((r) => r.to));
      const tilesSize = (id) => [...heif.addDependencies(h, new Set([id]))]
        .reduce((sum, x) => sum + (h.items.has(x) ? Heif.readItem(bytes, h.items.get(x)).length : 0), 0);

      for (const [id, category] of categories) {
        if (!category || tiles.has(id)) continue;
        const item = h.items.get(id);
        const data = Heif.readItem(bytes, item);
        if (category === 'exif') items.push(...describeExif(data.subarray(heif.tiffOffset(data))));
        else if (category === 'thumbnail') items.push({ category, label: 'Miniatura', value: `Imagen de ${Bin.formatSize(tilesSize(id))}` });
        else if (category === 'other') items.push(heif.describeOther(bytes, h, item, tilesSize(id)));
        else items.push(heif.xmpItem(category, data));
      }
      for (const p of h.props) {
        const category = heif.propCategory(bytes, p);
        const size = Bin.formatSize(p.end - p.data);
        if (category === 'icc') items.push({ category, label: 'Perfil de color ICC', value: size });
        else if (category === 'author') {
          const text = utf8.decode(bytes.subarray(p.data + 4, p.end)).split('\0').filter(Boolean).join(' · ');
          items.push({ category, label: 'Descripción de la imagen', value: Bin.truncate(text) || '(vacía)' });
        } else if (category) items.push({ category, label: p.type === 'crtt' ? 'Fecha de creación' : 'Fecha de modificación', value: size });
      }
      for (const b of h.boxes) {
        const category = heif.boxCategory(bytes, b);
        const size = Bin.formatSize(b.end - b.data);
        if (category === 'ai' && Bin.startsWith(bytes, b.data, HEIF_UUID.C2PA)) items.push({ category, label: 'Credenciales de contenido (C2PA)', value: size });
        else if (category === 'ai' || category === 'xmp') items.push(heif.xmpItem(category, bytes.subarray(b.data + 16, b.end)));
        else if (category) items.push({ category, label: b.type === 'mpvd' ? 'Vídeo de foto en movimiento' : `Bloque ${b.type.trim()}`, value: size });
      }
      if (h.end < bytes.length) items.push(trailingItem(bytes.subarray(h.end)));
      return items;
    },

    clean(bytes, selected) {
      const h = Heif.parse(bytes);
      const out = bytes.slice();
      const removed = new Set();
      const edited = [];
      for (const [id, category] of heif.itemCategories(bytes, h)) {
        if (category === 'exif') {
          const data = Heif.readItem(bytes, h.items.get(id));
          const block = cleanExifBlock(data, heif.tiffOffset(data), selected);
          if (block) edited.push([h.items.get(id), block]);
          else removed.add(id);
        } else if (category && selected.has(category)) removed.add(id);
      }

      for (const id of removed) {
        for (const x of h.items.get(id).extents) out.fill(0, x.start, x.end);
      }
      let end = selected.has('other') ? h.end : bytes.length;
      const blanked = h.boxes.filter((b) => selected.has(heif.boxCategory(bytes, b)));
      for (const b of blanked) Heif.blankBox(out, b);
      // Lo vaciado al final del archivo se puede recortar sin mover nada.
      for (const b of blanked.reverse()) if (b.end === end) end = b.start;

      // Dos elementos pueden compartir bytes: se restauran los de aquellos que se conservan.
      for (const item of h.items.values()) {
        if (removed.has(item.id)) continue;
        for (const x of item.extents) {
          out.set(bytes.subarray(x.start, x.end), x.start);
          end = Math.max(end, x.end);
        }
      }
      for (const [item, block] of edited) Heif.writeItem(out, item, block);

      const removedProps = new Set(h.props.filter((p) => selected.has(heif.propCategory(bytes, p))));
      if (removed.size || removedProps.size) Heif.rewriteMeta(out, h, removed, removedProps);
      return out.slice(0, end);
    },
  };

  /* ---------- API ---------- */

  const HANDLERS = { jpeg, png, webp, heic: heif, avif: heif };
  const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', avif: 'image/avif' };

  function detect(bytes) {
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) return 'jpeg';
    if (Bin.startsWith(bytes, 0, PNG_SIGNATURE)) return 'png';
    if (Bin.startsWith(bytes, 0, 'RIFF') && Bin.startsWith(bytes, 8, 'WEBP')) return 'webp';
    return Heif.detect(bytes);
  }

  function analyze(bytes) {
    const format = detect(bytes);
    if (!format) throw new Error('Formato no compatible. Usa JPEG, PNG, WebP, HEIC o AVIF.');
    return { format, items: HANDLERS[format].describe(bytes) };
  }

  function clean(bytes, selected) {
    return HANDLERS[detect(bytes)].clean(bytes, selected);
  }

  return { analyze, clean, MIME };
})();
