const $ = selector => document.querySelector(selector);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = value => new Intl.NumberFormat('es-SV', { style: 'currency', currency: 'USD' }).format(Number(value ?? 0));
const date = value => value ? new Intl.DateTimeFormat('es-SV', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';
const singular = { clientes: 'cliente', repartidores: 'repartidor', envios: 'envío' };
const labels = { clientes: 'Clientes', repartidores: 'Repartidores', envios: 'Envíos', consultas: 'Consultas' };
const descriptions = { clientes: 'Administración de clientes y sus direcciones.', repartidores: 'Administración de repartidores, disponibilidad y zonas asignadas.', envios: 'Administración de envíos y sus estados de entrega.', consultas: 'Búsquedas con filtros de clientes, repartidores, envíos y pagos.' };
let view = 'clientes', page = 1, search = '', rows = [], editingId = null, deletingId = null;
let catalogs = { clientes: [], repartidores: [], rutas: [], departamentos: [] };
let query = 'clientes', queryPage = 1, queryFilters = {}, queryRequest = 0, listRequest = 0;
let toastTimer;

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const data = await response.json().catch(() => ({ error: 'El servidor devolvió una respuesta inválida.' }));
  if (!response.ok) throw new Error(data.error || 'No se pudo completar la solicitud.');
  return data;
}
function notify(message) {
  $('#toast').textContent = message; $('#toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4500);
}
function errorBox(selector, message = '') { $(selector).textContent = message; $(selector).hidden = !message; }
function busy(selector, value) { $(selector).disabled = value; }
function badge(value) {
  const colors = { entregado: 'green', aprobado: 'green', Disponible: 'green', pendiente: 'orange', 'en ruta': 'blue', devuelto: 'red', fallido: 'red', 'No disponible': 'red' };
  return `<span class="badge ${colors[value] || ''}">${escapeHtml(value)}</span>`;
}
function empty(message = 'Probá con otros filtros o agregá un nuevo registro.') { return `<div class="empty"><strong>No hay resultados</strong>${escapeHtml(message)}</div>`; }
function table(columns, data) {
  if (!data.length) return empty();
  return `<table><thead><tr>${columns.map(([title]) => `<th scope="col">${escapeHtml(title)}</th>`).join('')}</tr></thead><tbody>${data.map(item => `<tr>${columns.map(([, render]) => `<td>${render(item)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
function pagination(container, result, handler) {
  const pages = Math.max(1, Math.ceil(result.total / result.limit));
  $(container).innerHTML = `<span>${result.total ? `${(result.page - 1) * result.limit + 1}–${Math.min(result.page * result.limit, result.total)}` : '0'} de ${result.total} registros</span><div><button data-step="-1" ${result.page <= 1 ? 'disabled' : ''}>← Anterior</button><span>${result.page} / ${pages}</span><button data-step="1" ${result.page >= pages ? 'disabled' : ''}>Siguiente →</button></div>`;
  $(container).querySelectorAll('button').forEach(button => button.addEventListener('click', () => handler(result.page + Number(button.dataset.step))));
}
async function refreshCatalogs() { catalogs = await api('/catalogos'); }
async function connection() {
  try { await api('/salud'); $('#connection').innerHTML = '<i></i> MongoDB conectado'; $('#connection').classList.remove('offline'); }
  catch (error) { $('#connection').innerHTML = '<i></i> Sin conexión'; $('#connection').classList.add('offline'); throw error; }
}
async function navigate(next) {
  view = next; page = 1; search = ''; rows = []; listRequest++;
  $('#search').value = ''; errorBox('#global-error');
  document.querySelectorAll('[data-view]').forEach(button => { button.classList.toggle('active', button.dataset.view === view); if (button.dataset.view === view) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); });
  $('#breadcrumb').textContent = labels[view];
  $('#page-title').textContent = labels[view];
  $('#page-description').textContent = descriptions[view];
  $('#crud-view').hidden = !singular[view]; $('#consultas-view').hidden = view !== 'consultas';
  try {
    if (view === 'consultas') await selectQuery(query);
    else { $('#create').textContent = `+ Nuevo ${singular[view]}`; $('#search').placeholder = { clientes: 'Nombre, DUI, correo o departamento…', repartidores: 'Nombre, licencia, teléfono o zona…', envios: 'Código, estado o destino…' }[view]; await loadList(); }
  } catch (error) { errorBox('#global-error', error.message); }
}
const nameCell = (name, detail = '') => `<strong>${escapeHtml(name)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ''}`;
const clientName = id => catalogs.clientes.find(c => c._id === id)?.nombre_completo || id;
const courierName = id => catalogs.repartidores.find(r => r._id === id)?.nombre || id;
const routeName = id => catalogs.rutas.find(r => r._id === id)?.nombre || id;
const actions = item => `<div class="row-actions"><button class="row-action" data-action="detail" data-id="${item._id}" aria-label="Ver detalle de ${escapeHtml(item.nombre_completo || item.nombre || item.codigo_rastreo)}">Ver</button><button class="row-action" data-action="edit" data-id="${item._id}">Editar</button><button class="row-action delete" data-action="delete" data-id="${item._id}">Eliminar</button></div>`;
function crudColumns(resource) {
  if (resource === 'clientes') return [['Cliente', c => nameCell(c.nombre_completo, c.dui)], ['Contacto', c => nameCell(c.telefono, c.correo)], ['Ubicación', c => nameCell(c.direccion?.departamento, c.direccion?.municipio)], ['Acciones', actions]];
  if (resource === 'repartidores') return [['Repartidor', r => nameCell(r.nombre, r.licencia)], ['Teléfono', r => escapeHtml(r.telefono)], ['Zonas asignadas', r => escapeHtml(r.zonas_asignadas?.map(z => z.departamento).join(', '))], ['Disponibilidad', r => badge(r.activo ? 'Disponible' : 'No disponible')], ['Acciones', actions]];
  return [['Envío', e => nameCell(e.codigo_rastreo, date(e.fecha_envio))], ['Cliente', e => escapeHtml(clientName(e.id_cliente))], ['Destino', e => nameCell(e.direccion_destino?.departamento, e.direccion_destino?.municipio)], ['Costo', e => usd(e.costo_envio)], ['Estado', e => badge(e.estado)], ['Acciones', actions]];
}
async function loadList() {
  const request = ++listRequest, resource = view;
  $('#crud-table').innerHTML = '<div class="loading">Cargando registros…</div>'; $('#crud-pagination').innerHTML = '';
  try {
    const result = await api(`/${resource}?${new URLSearchParams({ page, q: search })}`);
    if (request !== listRequest || resource !== view) return;
    if (!result.data.length && page > 1) { page--; return loadList(); }
    rows = result.data; $('#crud-table').innerHTML = table(crudColumns(resource), rows);
    pagination('#crud-pagination', result, async next => { page = next; await loadList(); });
  } catch (error) { if (request === listRequest) { $('#crud-table').innerHTML = empty('No fue posible cargar los datos. Usá Actualizar para intentar de nuevo.'); errorBox('#global-error', error.message); } }
}
function input(name, label, value = '', attrs = '', full = false) { return `<div class="field${full ? ' full' : ''}"><label for="field-${name}">${escapeHtml(label)}</label><input id="field-${name}" name="${name}" value="${escapeHtml(value)}" ${attrs}></div>`; }
function select(name, label, value, options, required = false) { return `<div class="field"><label for="field-${name}">${escapeHtml(label)}</label><select name="${name}" id="field-${name}" ${required ? 'required' : ''}>${options.map(([id, title]) => `<option value="${escapeHtml(id)}" ${String(value ?? '') === String(id) ? 'selected' : ''}>${escapeHtml(title)}</option>`).join('')}</select></div>`; }
function addressFields(a = {}) { return ['departamento', 'municipio', 'colonia', 'detalle'].map((key, i) => input(key, ['Departamento', 'Municipio', 'Colonia', 'Detalle de la dirección'][i], a[key], `required maxlength="${key === 'detalle' ? 500 : 180}"`, key === 'detalle')).join(''); }
function zoneFields(zone = { departamento: '', municipios: [] }) {
  const wrapper = document.createElement('div'); wrapper.className = 'zone';
  const index = $('#zones-list').children.length + 1;
  wrapper.innerHTML = `<div class="zone-heading"><strong>Zona asignada</strong><button type="button" class="text-button remove-zone">Quitar zona</button></div><div class="field"><label>Departamento<input aria-label="Departamento de zona ${index}" class="zone-department" value="${escapeHtml(zone.departamento)}" required maxlength="180"></label></div><div class="field"><label>Municipios<input aria-label="Municipios de zona ${index}" class="zone-municipalities" value="${escapeHtml(zone.municipios.join(', '))}" required maxlength="5000"></label><small>Separá los municipios con comas. Ejemplo: San Miguel, Moncagua, Quelepa.</small></div>`;
  wrapper.querySelector('.remove-zone').addEventListener('click', () => { if ($('#zones-list').children.length === 1) { notify('El repartidor necesita al menos una zona.'); return; } wrapper.remove(); });
  $('#zones-list').append(wrapper);
}
async function openEditor(item = {}) {
  editingId = item._id || null; errorBox('#form-error');
  $('#editor-title').textContent = `${editingId ? 'Editar' : 'Nuevo'} ${singular[view]}`;
  if (view === 'clientes') $('#editor-fields').innerHTML = input('nombre_completo', 'Nombre completo', item.nombre_completo, 'required maxlength="180"', true) + input('dui', 'DUI', item.dui, 'required pattern="[0-9]{8}-[0-9]" placeholder="01234567-8" maxlength="10"') + input('telefono', 'Teléfono', item.telefono, 'type="tel" required pattern="[0-9]{4}-?[0-9]{4}" placeholder="7777-1111" maxlength="9"') + input('correo', 'Correo electrónico', item.correo, 'type="email" required maxlength="254"', true) + '<h3 class="form-section">Dirección del cliente</h3>' + addressFields(item.direccion);
  else if (view === 'repartidores') {
    $('#editor-fields').innerHTML = input('nombre', 'Nombre completo', item.nombre, 'required maxlength="180"', true) + input('licencia', 'Licencia', item.licencia, 'required maxlength="60"') + input('telefono', 'Teléfono', item.telefono, 'type="tel" required pattern="[0-9]{4}-?[0-9]{4}" placeholder="7888-1111" maxlength="9"') + select('activo', 'Disponibilidad', String(item.activo ?? true), [['true', 'Disponible'], ['false', 'No disponible']], true) + '<div id="zones"><h3 class="form-section">Zonas asignadas</h3><div id="zones-list"></div><button type="button" class="button secondary" id="add-zone">+ Agregar zona</button></div>';
    (item.zonas_asignadas || [{ departamento: '', municipios: [] }]).forEach(zoneFields);
    $('#add-zone').addEventListener('click', () => { if ($('#zones-list').children.length < 14) zoneFields(); else notify('El máximo es de 14 zonas.'); });
  } else {
    try { await refreshCatalogs(); } catch (error) { errorBox('#global-error', error.message); return; }
    $('#editor-fields').innerHTML = select('id_cliente', 'Cliente', item.id_cliente, [['', 'Seleccioná un cliente'], ...catalogs.clientes.map(c => [c._id, c.nombre_completo])], true) + select('id_ruta', 'Ruta', item.id_ruta, [['', 'Seleccioná una ruta'], ...catalogs.rutas.map(r => [r._id, `${r.nombre}${r.disponible ? '' : ' (no disponible)'}`])], true) + select('id_repartidor', 'Repartidor', item.id_repartidor, [['', 'Seleccioná un repartidor'], ...catalogs.repartidores.map(r => [r._id, `${r.nombre}${r.activo ? '' : ' (no disponible)'}`])], true) + select('estado', 'Estado', item.estado || 'pendiente', ['pendiente', 'en ruta', 'entregado', 'devuelto'].map(x => [x, x]), true) + input('peso_kg', 'Peso (kg)', item.peso_kg, 'type="number" min="0.01" step="0.01" required') + input('costo_envio', 'Costo de envío (USD)', item.costo_envio, 'type="number" min="0" max="9999999999.99" step="0.01" required') + '<h3 class="form-section">Dirección de destino</h3>' + addressFields(item.direccion_destino) + '<p class="muted full">El código de rastreo y las fechas se generan automáticamente. Los cambios de estado se guardan en el historial.</p>';
    $('#field-id_ruta').addEventListener('change', e => { const route = catalogs.rutas.find(r => r._id === e.target.value); if (route?.id_repartidor_asignado) $('#field-id_repartidor').value = route.id_repartidor_asignado; });
  }
  $('#editor').showModal();
}
function collectForm() {
  const b = Object.fromEntries(new FormData($('#editor-form')));
  if (view === 'repartidores') return { nombre: b.nombre, licencia: b.licencia, telefono: b.telefono, activo: b.activo === 'true', zonas_asignadas: [...document.querySelectorAll('#zones-list .zone')].map(zone => ({ departamento: zone.querySelector('.zone-department').value.trim(), municipios: zone.querySelector('.zone-municipalities').value.split(',').map(s => s.trim()).filter(Boolean) })) };
  const address = { departamento: b.departamento, municipio: b.municipio, colonia: b.colonia, detalle: b.detalle };
  if (view === 'clientes') return { nombre_completo: b.nombre_completo, dui: b.dui, telefono: b.telefono, correo: b.correo, direccion: address };
  return { id_cliente: b.id_cliente, id_repartidor: b.id_repartidor, id_ruta: b.id_ruta, estado: b.estado, peso_kg: Number(b.peso_kg), costo_envio: b.costo_envio, direccion_destino: address };
}
function detailPairs(pairs) { return `<dl class="details-grid">${pairs.map(([key, value]) => `<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`).join('')}</dl>`; }
function openDetails(item) {
  $('#details-title').textContent = item.nombre_completo || item.nombre || 'Detalle del envío';
  let html;
  if (view === 'clientes') html = detailPairs([['Nombre', item.nombre_completo], ['DUI', item.dui], ['Teléfono', item.telefono], ['Correo', item.correo]]) + addressDetail(item.direccion) + `<div class="details-block"><h3>Auditoría del cliente</h3>${timeline(item.auditoria || [], a => a.accion)}</div>`;
  else if (view === 'repartidores') html = detailPairs([['Nombre', item.nombre], ['Licencia', item.licencia], ['Teléfono', item.telefono], ['Disponibilidad', item.activo ? 'Disponible' : 'No disponible']]) + `<div class="details-block"><h3>Zonas asignadas</h3>${detailPairs((item.zonas_asignadas || []).map(z => [z.departamento, z.municipios.join(', ')]))}</div>`;
  else html = detailPairs([['Código de rastreo', item.codigo_rastreo], ['Cliente', clientName(item.id_cliente)], ['Repartidor', courierName(item.id_repartidor)], ['Ruta', routeName(item.id_ruta)], ['Estado', item.estado], ['Costo', usd(item.costo_envio)], ['Peso', `${item.peso_kg} kg`], ['Fecha del envío', date(item.fecha_envio)], ['Fecha de entrega', date(item.fecha_entrega)]]) + addressDetail(item.direccion_destino) + `<div class="details-block"><h3>Historial de estados</h3>${timeline(item.historial_estados || [], h => `${h.estado} · ${h.ubicacion || ''}`)}</div>`;
  $('#details-content').innerHTML = html + `<p class="details-id">ID: ${escapeHtml(item._id)}</p>`; $('#details').showModal();
}
function addressDetail(a = {}) { return `<div class="details-block"><h3>Dirección</h3>${detailPairs([['Departamento', a.departamento], ['Municipio', a.municipio], ['Colonia', a.colonia], ['Detalle', a.detalle]])}</div>`; }
function timeline(items, title) { return items.length ? `<ul class="timeline">${items.map(item => `<li>${escapeHtml(title(item))}<small>${escapeHtml(date(item.fecha))} · ${escapeHtml(item.usuario || '')}</small>${item.comentario ? `<small>${escapeHtml(item.comentario)}</small>` : ''}</li>`).join('')}</ul>` : '<p class="muted">Sin movimientos registrados.</p>'; }

const queryDefinitions = {
  clientes: { title: 'Clientes destacados', description: 'Clientes con mayor cantidad de envíos y costos acumulados. Incluye todos los estados de envío.', fields: () => input('nombre', 'Nombre del cliente', '', 'maxlength="180" placeholder="Todos los clientes"') + input('min_envios', 'Cantidad mínima de envíos', '1', 'type="number" min="0" step="1"') + departmentField() + input('costo_min', 'Costo acumulado mínimo (USD)', '', 'type="number" min="0" step="0.01"') + input('costo_max', 'Costo acumulado máximo (USD)', '', 'type="number" min="0" step="0.01"'), columns: [['Cliente', c => nameCell(c.nombre_completo, c.correo)], ['Departamento', c => escapeHtml(c.direccion?.departamento)], ['Cantidad de envíos', c => c.cantidad_envios], ['Costo acumulado', c => `<strong>${usd(c.costo_acumulado)}</strong>`]] },
  entregas: { title: 'Entregas por repartidor', description: 'Repartidores con mayor volumen de entregas. Se cuentan únicamente los envíos con estado entregado.', fields: () => input('nombre', 'Nombre del repartidor', '', 'maxlength="180" placeholder="Todos los repartidores"') + input('min_entregas', 'Entregas mínimas', '1', 'type="number" min="0" step="1"') + input('max_entregas', 'Entregas máximas', '', 'type="number" min="0" step="1"'), columns: [['Repartidor', r => nameCell(r.nombre, r.licencia)], ['Teléfono', r => escapeHtml(r.telefono)], ['Disponibilidad', r => badge(r.activo ? 'Disponible' : 'No disponible')], ['Envíos entregados', r => `<strong>${r.cantidad_entregados}</strong>`]] },
  envios: { title: 'Envíos en proceso', description: 'Envíos pendientes o en ruta, filtrados por departamento de destino y costo de envío.', fields: () => select('estado', 'Estado del envío', '', [['', 'Pendiente y en ruta'], ['pendiente', 'Pendiente'], ['en ruta', 'En ruta']]) + departmentField() + input('costo_min', 'Costo mínimo (USD)', '', 'type="number" min="0" step="0.01"') + input('costo_max', 'Costo máximo (USD)', '', 'type="number" min="0" step="0.01"'), columns: [['Código de rastreo', e => nameCell(e.codigo_rastreo, clientName(e.id_cliente))], ['Destino', e => nameCell(e.direccion_destino?.departamento, e.direccion_destino?.municipio)], ['Costo de envío', e => usd(e.costo_envio)], ['Estado', e => badge(e.estado)]] },
  repartidores: { title: 'Disponibilidad por zona', description: 'Filtrá por disponibilidad, departamento y municipio dentro de una misma zona asignada.', fields: () => select('activo', 'Disponibilidad', 'true', [['true', 'Disponible'], ['false', 'No disponible'], ['todos', 'Todos']]) + departmentField() + input('municipio', 'Municipio asignado', '', 'maxlength="180" placeholder="Ejemplo: Moncagua"'), columns: [['Repartidor', r => nameCell(r.nombre, r.licencia)], ['Contacto', r => escapeHtml(r.telefono)], ['Zonas asignadas', r => r.zonas_asignadas.map(z => nameCell(z.departamento, z.municipios.join(', '))).join('<br>')], ['Disponibilidad', r => badge(r.activo ? 'Disponible' : 'No disponible')]] },
  pagos: { title: 'Pagos por revisar', description: 'Pagos pendientes o fallidos que requieren revisión, filtrados por monto y método de pago.', fields: () => select('estado', 'Estado del pago', '', [['', 'Pendientes y fallidos'], ['pendiente', 'Pendiente'], ['fallido', 'Fallido']]) + select('metodo_pago', 'Método de pago', '', [['', 'Todos los métodos'], ['tarjeta', 'Tarjeta'], ['efectivo', 'Efectivo'], ['contra entrega', 'Contra entrega']]) + input('monto_min', 'Monto mínimo (USD)', '', 'type="number" min="0" step="0.01"') + input('monto_max', 'Monto máximo (USD)', '', 'type="number" min="0" step="0.01"'), columns: [['Envío', p => nameCell(`RE-${String(p.id_envio).toUpperCase()}`, date(p.fecha))], ['Monto', p => `<strong>${usd(p.monto)}</strong>`], ['Método de pago', p => escapeHtml(p.metodo_pago)], ['Estado', p => badge(p.estado)]] }
};
function departmentField() { return input('departamento', 'Departamento', '', 'maxlength="180" placeholder="Ejemplo: San Miguel"'); }
async function selectQuery(next) {
  query = next; queryPage = 1;
  document.querySelectorAll('[data-query]').forEach(button => button.classList.toggle('active', button.dataset.query === next));
  const def = queryDefinitions[query]; $('#query-title').textContent = def.title; $('#query-description').textContent = def.description; $('#query-fields').innerHTML = def.fields();
  queryFilters = Object.fromEntries(new FormData($('#query-form'))); await loadQuery();
}
async function loadQuery() {
  const request = ++queryRequest, activeQuery = query;
  errorBox('#global-error'); $('#query-table').innerHTML = '<div class="loading">Consultando datos…</div>'; $('#query-pagination').innerHTML = ''; $('#query-count').textContent = '';
  try {
    const params = new URLSearchParams(Object.entries({ ...queryFilters, page: queryPage }).filter(([, value]) => value !== ''));
    const result = await api(`/consultas/${activeQuery}?${params}`);
    if (request !== queryRequest || activeQuery !== query) return;
    $('#query-table').innerHTML = table(queryDefinitions[activeQuery].columns, result.data); $('#query-count').textContent = `${result.total} ${result.total === 1 ? 'resultado' : 'resultados'}`;
    pagination('#query-pagination', result, async next => { queryPage = next; await loadQuery(); });
  } catch (error) { if (request === queryRequest) { $('#query-table').innerHTML = empty('Revisá los filtros e intentá nuevamente.'); errorBox('#global-error', error.message); } }
}

document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => navigate(button.dataset.view)));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => $(`#${button.dataset.close}`).close()));
document.querySelectorAll('[data-query]').forEach(button => button.addEventListener('click', () => selectQuery(button.dataset.query)));
$('#search-form').addEventListener('submit', e => { e.preventDefault(); search = $('#search').value.trim(); page = 1; errorBox('#global-error'); loadList(); });
$('#clear-search').addEventListener('click', () => { $('#search').value = ''; search = ''; page = 1; errorBox('#global-error'); loadList(); });
$('#create').addEventListener('click', () => openEditor());
$('#crud-table').addEventListener('click', async e => {
  const button = e.target.closest('[data-action]'); if (!button) return;
  try {
    const item = await api(`/${view}/${button.dataset.id}`);
    if (button.dataset.action === 'detail') openDetails(item);
    else if (button.dataset.action === 'edit') await openEditor(item);
    else { deletingId = item._id; errorBox('#delete-error'); $('#delete-description').textContent = `¿Deseás eliminar a ${item.nombre_completo || item.nombre || item.codigo_rastreo}?`; $('#delete-dialog').showModal(); }
  } catch (error) { errorBox('#global-error', error.message); }
});
$('#editor-form').addEventListener('submit', async e => {
  e.preventDefault(); errorBox('#form-error'); busy('#save', true);
  try {
    await api(`/${view}${editingId ? `/${editingId}` : ''}`, { method: editingId ? 'PUT' : 'POST', body: JSON.stringify(collectForm()) });
    $('#editor').close(); notify(editingId ? 'Registro actualizado correctamente.' : 'Registro creado correctamente.');
    await loadList();
    try { await refreshCatalogs(); } catch { errorBox('#global-error', 'El registro se guardó. Presioná Actualizar para recargar las opciones de los formularios.'); }
  } catch (error) { errorBox('#form-error', error.message); } finally { busy('#save', false); }
});
$('#confirm-delete').addEventListener('click', async () => {
  busy('#confirm-delete', true); errorBox('#delete-error');
  try {
    await api(`/${view}/${deletingId}`, { method: 'DELETE' }); $('#delete-dialog').close(); notify('Registro eliminado correctamente.'); await loadList();
    try { await refreshCatalogs(); } catch { errorBox('#global-error', 'El registro se eliminó. Presioná Actualizar para recargar las opciones de los formularios.'); }
  } catch (error) { errorBox('#delete-error', error.message); } finally { busy('#confirm-delete', false); }
});
$('#query-form').addEventListener('submit', e => { e.preventDefault(); queryFilters = Object.fromEntries(new FormData(e.target)); queryPage = 1; loadQuery(); });
$('#reset-query').addEventListener('click', () => selectQuery(query));
$('#refresh').addEventListener('click', async () => {
  busy('#refresh', true); errorBox('#global-error');
  try { await connection(); await refreshCatalogs(); if (singular[view]) await loadList(); else if (view === 'consultas') await loadQuery(); }
  catch (error) { errorBox('#global-error', error.message); } finally { busy('#refresh', false); }
});
(async () => {
  try { await connection(); await refreshCatalogs(); await navigate(view); }
  catch (error) { errorBox('#global-error', error.message); $('#crud-table').innerHTML = empty('Comprobá la conexión con MongoDB y presioná Actualizar.'); }
})();
