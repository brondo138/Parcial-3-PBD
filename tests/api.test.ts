import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type Db, type Document, Decimal128, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';
import { cliente, envio, money, repartidor, serialize } from '../src/validation.js';
import { filtrosEnvios, filtrosPagos, filtrosRepartidores, pagination, rankingClientes, rankingRepartidores } from '../src/queries.js';
import { request } from './helpers.js';

const clienteValido = { nombre_completo: 'Cliente de prueba', dui: '12345678-9', telefono: '7777-1111', correo: 'prueba@example.com', direccion: { departamento: 'San Miguel', municipio: 'Moncagua', colonia: 'El Centro', detalle: 'Casa 1' } };
const repValido = { nombre: 'Repartidor de prueba', licencia: 'LIC-TEST', telefono: '7888-1111', activo: true, zonas_asignadas: [{ departamento: 'San Miguel', municipios: ['Moncagua', 'Quelepa'] }] };

// A small persistence double for CRUD behavior; it never connects to Atlas.
function database() {
  const collections = new Map<string, Document[]>();
  const get = (name: string) => { if (!collections.has(name)) collections.set(name, []); return collections.get(name)!; };
  const equal = (a: unknown, b: unknown) => a instanceof ObjectId ? a.equals(b as ObjectId) : a === b;
  const find = (name: string, filter: Document) => get(name).find(doc => Object.entries(filter).every(([key, value]) => equal(doc[key], value)));
  const db = {
    databaseName: 'rapidexpress_test', command: async () => ({ ok: 1 }),
    collection(name: string) { return {
      findOne: async (filter: Document) => find(name, filter) ?? null,
      insertOne: async (data: Document) => { data._id ??= new ObjectId(); get(name).push(data); return { insertedId: data._id }; },
      findOneAndUpdate: async (filter: Document, update: Document) => {
        const doc = find(name, filter); if (!doc) return null;
        Object.assign(doc, update.$set);
        for (const [key, value] of Object.entries(update.$push || {})) { doc[key] ??= []; doc[key].push(value); }
        for (const key of Object.keys(update.$unset || {})) delete doc[key];
        return doc;
      },
      deleteOne: async (filter: Document) => { const doc = find(name, filter); if (doc) get(name).splice(get(name).indexOf(doc), 1); return { deletedCount: doc ? 1 : 0 }; }
    }; }
  } as unknown as Db;
  return { db, get, app: createApp(db) };
}

test('DUI, teléfono y correo se validan sin aceptar objetos como filtros', () => {
  assert.throws(() => cliente({ ...clienteValido, dui: '123' }));
  assert.throws(() => cliente({ ...clienteValido, telefono: 'abcd-1111' }));
  assert.throws(() => cliente({ ...clienteValido, correo: { $ne: null } }));
  assert.equal(cliente({ ...clienteValido, telefono: '77771111' }).telefono, '7777-1111');
  assert.throws(() => repartidor({ ...repValido, activo: 'false' }));
  assert.throws(() => repartidor({ ...repValido, zonas_asignadas: [] }));
});

test('montos conservan Decimal128 y se serializan sin pérdida de centavos', () => {
  assert.equal(money('1234567890.12', 'Costo').toString(), '1234567890.12');
  for (const invalid of ['-1', '1.001', '', 'NaN', {}, true, '1e4']) assert.throws(() => money(invalid, 'Costo'));
  assert.deepEqual(serialize({ _id: new ObjectId('123456789012345678901234'), monto: Decimal128.fromString('35.10') }), { _id: '123456789012345678901234', monto: '35.10' });
});

test('filtros incluyen valores cero y rechazan rangos invertidos, operadores y estados ajenos', () => {
  assert.equal(filtrosEnvios({ costo_min: '0', costo_max: '10' }).costo_envio.$gte.toString(), '0');
  assert.deepEqual(filtrosEnvios({}).estado, { $in: ['pendiente', 'en ruta'] });
  assert.throws(() => filtrosEnvios({ estado: 'entregado' }));
  assert.throws(() => filtrosEnvios({ costo_min: '20', costo_max: '10' }));
  assert.throws(() => filtrosEnvios({ departamento: { $ne: null } }));
  assert.throws(() => filtrosPagos({ estado: 'aprobado' }));
  assert.throws(() => filtrosPagos({ metodo_pago: 'otro' }));
  assert.deepEqual(filtrosPagos({}).estado, { $in: ['pendiente', 'fallido'] });
  const literal = filtrosEnvios({ departamento: 'San Miguel.*' })['direccion_destino.departamento'];
  assert.equal(literal.test('San Miguel central'), false);
  assert.equal(literal.test('San Miguel.*'), true);
});

test('departamento y municipio se filtran dentro de la misma zona', () => {
  const f = filtrosRepartidores({ departamento: 'San Miguel', municipio: 'Moncagua', activo: 'false' });
  assert.equal(f.activo, false);
  assert.equal(f.zonas_asignadas.$elemMatch.departamento.test('san miguel'), true);
  assert.equal(f.zonas_asignadas.$elemMatch.municipios.test('Moncagua'), true);
  assert.equal(f.zonas_asignadas.$elemMatch.municipios.test('Moncagua norte'), false);
  assert.equal(filtrosRepartidores({ activo: 'todos' }).activo, undefined);
});

test('paginación y umbrales no aceptan negativos, decimales o rangos invertidos', () => {
  assert.deepEqual(pagination({ limit: 500 }), { page: 1, limit: 100 });
  assert.throws(() => pagination({ page: '1.5' }));
  assert.throws(() => rankingClientes({ min_envios: -1 }));
  assert.throws(() => rankingRepartidores({ min_entregas: '5', max_entregas: '2' }));
});

test('CRUD de clientes conserva auditoría y bloquea borrado con envíos asociados', async () => {
  const { app, get } = database();
  const created = await request(app, 'POST', '/api/clientes', { ...clienteValido, auditoria: ['no permitido'], extra: true });
  assert.equal(created.status, 201); assert.equal(created.data.extra, undefined); assert.equal(created.data.auditoria.length, 1);
  const id = created.data._id;
  const updated = await request(app, 'PUT', `/api/clientes/${id}`, { ...clienteValido, nombre_completo: 'Cliente actualizado' });
  assert.equal(updated.status, 200); assert.equal(updated.data.auditoria.length, 2);
  assert.equal((await request(app, 'GET', `/api/clientes/${id}`)).data.nombre_completo, 'Cliente actualizado');
  get('envios').push({ _id: new ObjectId(), id_cliente: new ObjectId(id) });
  assert.equal((await request(app, 'DELETE', `/api/clientes/${id}`)).status, 409);
  get('envios').length = 0;
  assert.equal((await request(app, 'DELETE', `/api/clientes/${id}`)).status, 200);
  assert.equal((await request(app, 'GET', `/api/clientes/${id}`)).status, 404);
});

test('CRUD de repartidores conserva zonas y evita borrar referencias de rutas', async () => {
  const { app, get } = database();
  const created = await request(app, 'POST', '/api/repartidores', repValido);
  assert.equal(created.status, 201);
  const id = created.data._id;
  assert.equal((await request(app, 'PUT', `/api/repartidores/${id}`, { ...repValido, activo: false })).data.activo, false);
  get('rutas').push({ _id: new ObjectId(), id_repartidor_asignado: new ObjectId(id) });
  assert.equal((await request(app, 'DELETE', `/api/repartidores/${id}`)).status, 409);
  get('rutas').length = 0;
  assert.equal((await request(app, 'DELETE', `/api/repartidores/${id}`)).status, 200);
});

test('CRUD de envíos valida referencias, conserva rastreo e historial y registra fecha de entrega', async () => {
  const { app, get } = database();
  const c = new ObjectId(), r = new ObjectId(), route = new ObjectId();
  const payload = { id_cliente: c.toHexString(), id_repartidor: r.toHexString(), id_ruta: route.toHexString(), peso_kg: 2, costo_envio: '12.50', estado: 'pendiente', direccion_destino: clienteValido.direccion };
  assert.throws(() => envio({ ...payload, peso_kg: 0 }));
  assert.equal((await request(app, 'POST', '/api/envios', payload)).status, 400);
  get('clientes').push({ _id: c }); get('repartidores').push({ _id: r }); get('rutas').push({ _id: route, id_repartidor_asignado: r });
  const created = await request(app, 'POST', '/api/envios', payload);
  assert.equal(created.status, 201); assert.equal(created.data.costo_envio, '12.50');
  const id = created.data._id, code = created.data.codigo_rastreo;
  const delivered = await request(app, 'PUT', `/api/envios/${id}`, { ...payload, estado: 'entregado', codigo_rastreo: 'NO-REEMPLAZAR', historial_estados: [] });
  assert.equal(delivered.status, 200); assert.equal(delivered.data.codigo_rastreo, code); assert.ok(delivered.data.fecha_entrega); assert.equal(delivered.data.historial_estados.length, 2);
  const edited = await request(app, 'PUT', `/api/envios/${id}`, { ...payload, estado: 'entregado', costo_envio: '14.00' });
  assert.equal(edited.data.fecha_entrega, delivered.data.fecha_entrega); assert.equal(edited.data.historial_estados.length, 2);
  const reverted = await request(app, 'PUT', `/api/envios/${id}`, payload);
  assert.equal(reverted.data.fecha_entrega, undefined); assert.equal(reverted.data.historial_estados.length, 3);
  get('pagos').push({ _id: new ObjectId(), id_envio: new ObjectId(id) });
  assert.equal((await request(app, 'DELETE', `/api/envios/${id}`)).status, 409);
  get('pagos').length = 0;
  assert.equal((await request(app, 'DELETE', `/api/envios/${id}`)).status, 200);
});

test('API responde 400, 404 y salud con el contrato esperado', async () => {
  const { app } = database();
  assert.equal((await request(app, 'POST', '/api/clientes', {})).status, 400);
  assert.equal((await request(app, 'GET', '/api/clientes/id-invalido')).status, 400);
  assert.equal((await request(app, 'GET', `/api/clientes/${new ObjectId()}`)).status, 404);
  assert.equal((await request(app, 'GET', '/api/no-existe')).status, 404);
  const health = await request(app, 'GET', '/api/salud');
  assert.equal(health.status, 200); assert.equal(health.data.base_datos, 'rapidexpress_test'); assert.equal(health.headers['x-powered-by'], undefined);
});

test('las cinco rutas de consultas entregan el mismo contrato paginado y rechazan filtros inválidos', async () => {
  const calls: string[] = [];
  const db = { collection(name: string) {
    calls.push(name);
    const cursor = { sort() { return this; }, skip() { return this; }, limit() { return this; }, async toArray() { return []; } };
    return { find: () => cursor, countDocuments: async () => 0, aggregate: () => ({ next: async () => ({ data: [], total: [] }) }) };
  } } as unknown as Db;
  const app = createApp(db);
  for (const route of ['clientes', 'entregas', 'envios', 'repartidores', 'pagos']) {
    const response = await request(app, 'GET', `/api/consultas/${route}?page=1&limit=10`);
    assert.equal(response.status, 200, route);
    assert.deepEqual(response.data, { data: [], total: 0, page: 1, limit: 10 });
  }
  assert.ok(calls.includes('clientes') && calls.includes('repartidores') && calls.includes('envios') && calls.includes('pagos'));
  assert.equal((await request(app, 'GET', '/api/consultas/envios?costo_min=20&costo_max=1')).status, 400);
  assert.equal((await request(app, 'GET', '/api/consultas/entregas?min_entregas=8&max_entregas=3')).status, 400);
  assert.equal((await request(app, 'GET', '/api/consultas/pagos?estado=aprobado')).status, 400);
});
