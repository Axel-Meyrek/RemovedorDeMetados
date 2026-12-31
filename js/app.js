'use strict';

(() => {
  // `recommend: true` significa que recomendamos eliminarlo.
  const CATEGORIES = [
    { id: 'gps', name: 'Ubicación GPS', risk: 'alto', recommend: true,
      desc: 'Coordenadas exactas de dónde se tomó la foto. Puede revelar tu casa, tu trabajo o tus rutinas.' },
    { id: 'dates', name: 'Fecha y hora', risk: 'medio', recommend: true,
      desc: 'Momento exacto de la captura y tu zona horaria.' },
    { id: 'device', name: 'Cámara y dispositivo', risk: 'medio', recommend: true,
      desc: 'Marca, modelo, número de serie, objetivo y software. El número de serie puede relacionar tus fotos entre sí.' },
    { id: 'author', name: 'Autor y descripciones', risk: 'medio', recommend: true,
      desc: 'Nombre del autor, copyright, títulos y comentarios. Consérvalo si quieres firmar tu trabajo.' },
    { id: 'ai', name: 'Datos de IA', risk: 'medio', recommend: true,
      desc: 'Credenciales de contenido (C2PA), marcas de "generado por IA" y prompts o parámetros de generación (Stable Diffusion, ComfyUI, DALL·E, Firefly…).' },
    { id: 'thumbnail', name: 'Miniatura incrustada', risk: 'medio', recommend: true,
      desc: 'Copia pequeña de la foto. Puede mostrar la imagen original antes de recortarla o editarla.' },
    { id: 'xmp', name: 'XMP (Adobe)', risk: 'medio', recommend: true,
      desc: 'Metadatos extendidos: historial de edición, software y a veces ubicación o autor.' },
    { id: 'iptc', name: 'IPTC / Photoshop', risk: 'medio', recommend: true,
      desc: 'Datos de prensa: autor, palabras clave, ciudad y contacto.' },
    { id: 'other', name: 'Otros datos ocultos', risk: 'medio', recommend: true,
      desc: 'Bloques privados de fabricantes, imágenes secundarias y datos añadidos al final del archivo.' },
    { id: 'comments', name: 'Comentarios y textos', risk: 'bajo', recommend: true,
      desc: 'Textos libres incrustados en el archivo.' },
    { id: 'settings', name: 'Ajustes de la toma', risk: 'bajo', recommend: true,
      desc: 'Exposición, ISO, apertura, flash y distancia focal. Poco sensible, pero ayuda a identificar el equipo.' },
    { id: 'orientation', name: 'Orientación', risk: 'ninguno', recommend: false,
      desc: 'Indica cómo girar la imagen. Si la quitas, la foto puede verse de lado.' },
    { id: 'icc', name: 'Perfil de color (ICC)', risk: 'ninguno', recommend: false,
      desc: 'Define cómo se muestran los colores. Si lo quitas, los colores pueden cambiar.' },
  ];
  const RISK_LABEL = { alto: 'Riesgo alto', medio: 'Riesgo medio', bajo: 'Riesgo bajo', ninguno: 'Sin riesgo' };
  const PRESETS = {
    recommended: () => CATEGORIES.filter((c) => c.recommend).map((c) => c.id),
    all: () => CATEGORIES.map((c) => c.id),
    none: () => [],
  };

  const $ = (sel) => document.querySelector(sel);
  const els = {
    dropzone: $('#dropzone'),
    input: $('#file-input'),
    options: $('#options'),
    filesSection: $('#files-section'),
    fileList: $('#file-list'),
    summary: $('#summary'),
    cleanBtn: $('#clean-btn'),
    zipBtn: $('#zip-btn'),
    clearBtn: $('#clear-btn'),
  };

  const state = {
    files: [],
    selected: new Set(PRESETS.recommended()),
  };
  let nextId = 1;

  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const validFiles = () => state.files.filter((f) => !f.error);

  /* ---------- Opciones ---------- */

  function categoryCounts() {
    const counts = {};
    for (const f of validFiles()) {
      for (const id of new Set(f.items.map((i) => i.category))) counts[id] = (counts[id] || 0) + 1;
    }
    return counts;
  }

  function renderOptions() {
    const counts = categoryCounts();
    els.options.innerHTML = CATEGORIES.map((c) => `
      <label class="option ${state.selected.has(c.id) ? 'is-on' : ''}">
        <input type="checkbox" value="${c.id}" ${state.selected.has(c.id) ? 'checked' : ''}>
        <span class="option-body">
          <span class="option-head">
            <strong>${c.name}</strong>
            <span class="badge badge-${c.risk}">${RISK_LABEL[c.risk]}</span>
          </span>
          <span class="option-desc">${c.desc}</span>
          <span class="option-foot">
            <span class="rec ${c.recommend ? 'rec-remove' : 'rec-keep'}">
              ${c.recommend ? 'Recomendado: eliminar' : 'Recomendado: conservar'}
            </span>
            ${counts[c.id] ? `<span class="found">En ${plural(counts[c.id], 'foto', 'fotos')}</span>` : ''}
          </span>
        </span>
      </label>`).join('');
  }

  /* ---------- Fotos ---------- */

  function renderGroups(items) {
    if (!items.length) return '<p class="clean-note">No se encontraron metadatos: esta foto ya está limpia.</p>';
    return CATEGORIES.filter((c) => items.some((i) => i.category === c.id)).map((c) => {
      const list = items.filter((i) => i.category === c.id);
      const removing = state.selected.has(c.id);
      const rows = list.map((i) => {
        const value = i.link
          ? `<a href="${esc(i.link)}" target="_blank" rel="noopener noreferrer">${esc(i.value)}</a>`
          : esc(i.value);
        return `<div class="row"><dt>${esc(i.label)}</dt><dd>${value}</dd></div>`;
      }).join('');
      return `
        <details class="group ${removing ? 'is-removing' : 'is-keeping'}" ${c.id === 'gps' ? 'open' : ''}>
          <summary>
            <span class="group-name">${c.name}</span>
            <span class="group-count">${list.length}</span>
            <span class="fate">${removing ? 'Se eliminará' : 'Se conserva'}</span>
          </summary>
          <dl>${rows}</dl>
        </details>`;
    }).join('');
  }

  function renderResult(f) {
    const r = f.result;
    if (!r) return '';
    if (r.error) return `<div class="result is-error">No se pudo limpiar: ${esc(r.error)}</div>`;
    const ok = r.leaked.length === 0;
    const kept = r.remaining.length ? ` · ${plural(r.remaining.length, 'dato conservado', 'datos conservados')}` : '';
    return `
      <div class="result ${ok ? 'is-ok' : 'is-warn'}">
        <div>
          <strong>${ok ? '✓ Foto limpia' : '⚠ Quedan datos que querías quitar'}</strong>
          <span class="muted">${Bin.formatSize(f.size)} → ${Bin.formatSize(r.bytes.length)}${kept}</span>
        </div>
        <a class="btn btn-primary btn-sm" href="${r.url}" download="${esc(r.name)}">Descargar</a>
      </div>`;
  }

  function renderCard(f) {
    const body = f.error
      ? `<p class="error">${esc(f.error)}</p>`
      : `<p class="meta-line">${f.format.toUpperCase()} · ${Bin.formatSize(f.size)} · ${plural(f.items.length, 'metadato encontrado', 'metadatos encontrados')}</p>
         <div class="groups">${renderGroups(f.items)}</div>
         ${renderResult(f)}`;
    return `
      <article class="card ${f.error ? 'has-error' : ''}">
        ${f.noPreview
          ? `<div class="thumb thumb-empty">${f.format ? f.format.toUpperCase() : '—'}</div>`
          : `<img class="thumb" src="${f.preview}" data-preview="${f.id}" alt="">`}
        <div class="card-main">
          <header class="card-head">
            <h3 title="${esc(f.name)}">${esc(f.name)}</h3>
            <button type="button" class="icon-btn" data-remove="${f.id}" aria-label="Quitar ${esc(f.name)}">×</button>
          </header>
          ${body}
        </div>
      </article>`;
  }

  function renderFiles() {
    els.filesSection.hidden = state.files.length === 0;
    els.fileList.innerHTML = state.files.map(renderCard).join('');

    const valid = validFiles();
    const done = valid.filter((f) => f.result && !f.result.error);
    els.cleanBtn.disabled = valid.length === 0 || state.selected.size === 0;
    els.cleanBtn.textContent = `Limpiar ${plural(valid.length, 'foto', 'fotos')}`;
    els.zipBtn.hidden = done.length < 2;

    if (done.length) {
      els.summary.textContent = `${plural(done.length, 'foto limpia', 'fotos limpias')}. Descárgalas una a una${done.length > 1 ? ' o todas juntas' : ''}.`;
    } else if (state.selected.size === 0) {
      els.summary.textContent = 'Marca al menos un tipo de dato para eliminar.';
    } else {
      const toRemove = valid.reduce((n, f) => n + f.items.filter((i) => state.selected.has(i.category)).length, 0);
      els.summary.textContent = `Se eliminarán ${plural(toRemove, 'metadato', 'metadatos')} de ${plural(valid.length, 'foto', 'fotos')}.`;
    }
  }

  function render() {
    renderOptions();
    renderFiles();
  }

  // Cualquier cambio de opciones o de fotos invalida los resultados anteriores.
  function resetResults() {
    for (const f of state.files) {
      if (f.result && f.result.url) URL.revokeObjectURL(f.result.url);
      f.result = null;
    }
  }

  async function addFiles(fileList) {
    for (const file of fileList) {
      const entry = { id: nextId++, name: file.name, size: file.size, preview: URL.createObjectURL(file), items: [], error: null, result: null };
      try {
        entry.bytes = new Uint8Array(await file.arrayBuffer());
        const { format, items } = Formats.analyze(entry.bytes);
        entry.format = format;
        entry.items = items;
      } catch (err) {
        entry.error = err.message;
      }
      state.files.push(entry);
    }
    resetResults();
    render();
  }

  function removeFile(id) {
    const f = state.files.find((x) => x.id === id);
    if (!f) return;
    URL.revokeObjectURL(f.preview);
    if (f.result && f.result.url) URL.revokeObjectURL(f.result.url);
    state.files = state.files.filter((x) => x !== f);
    render();
  }

  function cleanName(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? `${name.slice(0, dot)}_limpia${name.slice(dot)}` : `${name}_limpia`;
  }

  function cleanAll() {
    resetResults();
    for (const f of validFiles()) {
      try {
        const bytes = Formats.clean(f.bytes, state.selected);
        const remaining = Formats.analyze(bytes).items; // verificación sobre el archivo resultante
        f.result = {
          bytes,
          remaining,
          leaked: remaining.filter((i) => state.selected.has(i.category)),
          name: cleanName(f.name),
          url: URL.createObjectURL(new Blob([bytes], { type: Formats.MIME[f.format] })),
        };
      } catch (err) {
        f.result = { error: err.message };
      }
    }
    renderFiles();
  }

  function downloadZip() {
    const used = new Set();
    const files = validFiles().filter((f) => f.result && !f.result.error).map((f) => {
      let name = f.result.name;
      for (let i = 2; used.has(name); i++) name = f.result.name.replace(/(\.[^.]*)?$/, `_${i}$1`);
      used.add(name);
      return { name, data: f.result.bytes };
    });
    const url = URL.createObjectURL(new Blob([Bin.zip(files)], { type: 'application/zip' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'fotos_limpias.zip' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  /* ---------- Eventos ---------- */

  els.dropzone.addEventListener('click', () => els.input.click());
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      els.input.click();
    }
  });
  els.input.addEventListener('change', () => {
    addFiles([...els.input.files]);
    els.input.value = '';
  });

  // Evita que el navegador abra la foto si se suelta fuera de la zona.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  let dragDepth = 0;
  els.dropzone.addEventListener('dragenter', () => {
    dragDepth++;
    els.dropzone.classList.add('is-dragging');
  });
  els.dropzone.addEventListener('dragleave', () => {
    if (--dragDepth === 0) els.dropzone.classList.remove('is-dragging');
  });
  els.dropzone.addEventListener('drop', (e) => {
    dragDepth = 0;
    els.dropzone.classList.remove('is-dragging');
    if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
  });

  els.options.addEventListener('change', (e) => {
    const { value, checked } = e.target;
    if (checked) state.selected.add(value);
    else state.selected.delete(value);
    resetResults();
    render();
  });

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selected = new Set(PRESETS[btn.dataset.preset]());
      resetResults();
      render();
    });
  });

  els.fileList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove]');
    if (btn) removeFile(Number(btn.dataset.remove));
  });

  // Muchos navegadores no saben mostrar HEIC: se limpia igual, pero sin vista previa.
  // El evento "error" no burbujea, por eso se escucha en la fase de captura.
  els.fileList.addEventListener('error', (e) => {
    const f = state.files.find((x) => x.id === Number(e.target.dataset.preview));
    if (!f) return;
    f.noPreview = true;
    const box = Object.assign(document.createElement('div'), { className: 'thumb thumb-empty', textContent: f.format ? f.format.toUpperCase() : '—' });
    e.target.replaceWith(box);
  }, true);

  els.clearBtn.addEventListener('click', () => {
    for (const f of [...state.files]) removeFile(f.id);
  });
  els.cleanBtn.addEventListener('click', cleanAll);
  els.zipBtn.addEventListener('click', downloadZip);

  render();
})();
