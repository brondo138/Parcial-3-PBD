import express, { type ErrorRequestHandler } from 'express';
import { fileURLToPath } from 'node:url';
import { type Db, type Document, MongoServerError, ObjectId } from 'mongodb';
import { consultasRouter, pagination } from './queries.js';
import { HttpError, cliente, envio, id, queryText, regex, repartidor, serialize } from './validation.js';

export function createApp(db: Db) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/salud', async (_req, res) => {
    await db.command({ ping: 1 });
    res.json({ estado: 'ok', base_datos: db.databaseName });
  });

  app.get('/api/catalogos', async (_req, res) => {
    const [clientes, repartidores, rutas, departamentosDestino, departamentosClientes, departamentosZonas] = await Promise.all([
      db.collection('clientes').find({}, { projection: { nombre_completo: 1 } }).sort({ nombre_completo: 1 }).toArray(),
      db.collection('repartidores').find({}, { projection: { nombre: 1, activo: 1 } }).sort({ nombre: 1 }).toArray(),
      db.collection('rutas').find({}, { projection: { nombre: 1, disponible: 1, id_repartidor_asignado: 1 } }).sort({ nombre: 1 }).toArray(),
      db.collection('envios').distinct('direccion_destino.departamento'), db.collection('clientes').distinct('direccion.departamento'), db.collection('repartidores').distinct('zonas_asignadas.departamento')
    ]);
    res.json(serialize({ clientes, repartidores, rutas, departamentos: [...new Set([...departamentosDestino, ...departamentosClientes, ...departamentosZonas])].sort() }));
  });

  app.use('/api/consultas', consultasRouter(db));

  const recursos = [
    { name: 'clientes', parse: cliente, search: ['nombre_completo', 'dui', 'correo', 'direccion.departamento'] },
    { name: 'repartidores', parse: repartidor, search: ['nombre', 'licencia', 'telefono', 'zonas_asignadas.departamento'] },
    { name: 'envios', parse: envio, search: ['codigo_rastreo', 'estado', 'direccion_destino.departamento', 'direccion_destino.municipio'] }
  ];

  async function referencias(data: Document) {
    for (const [field, collection, label] of [['id_cliente', 'clientes', 'Cliente'], ['id_repartidor', 'repartidores', 'Repartidor'], ['id_ruta', 'rutas', 'Ruta']]) {
      if (!await db.collection(collection).findOne({ _id: data[field] }, { projection: { _id: 1 } })) throw new HttpError(400, `${label} no encontrado. Actualice las opciones del formulario.`);
    }
    const ruta = await db.collection('rutas').findOne({ _id: data.id_ruta });
    if (ruta?.id_repartidor_asignado && !ruta.id_repartidor_asignado.equals(data.id_repartidor)) throw new HttpError(400, 'El repartidor debe coincidir con el asignado a la ruta.');
  }

  for (const recurso of recursos) {
    const collection = db.collection(recurso.name);
    app.get(`/api/${recurso.name}`, async (req, res) => {
      const { page, limit } = pagination(req.query);
      const q = queryText(req.query.q, 'Búsqueda');
      const filter = q ? { $or: recurso.search.map(field => ({ [field]: regex(q) })) } : {};
      const [data, total] = await Promise.all([
        collection.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(), collection.countDocuments(filter)
      ]);
      res.json(serialize({ data, total, page, limit }));
    });
    app.get(`/api/${recurso.name}/:id`, async (req, res) => {
      const data = await collection.findOne({ _id: id(req.params.id) });
      if (!data) throw new HttpError(404, 'Registro no encontrado.');
      res.json(serialize(data));
    });
    app.post(`/api/${recurso.name}`, async (req, res) => {
      const data = recurso.parse(req.body);
      const now = new Date();
      if (recurso.name === 'clientes') data.auditoria = [{ accion: 'registro', fecha: now, usuario: 'operador_web' }];
      if (recurso.name === 'envios') {
        await referencias(data);
        const objectId = new ObjectId();
        Object.assign(data, { _id: objectId, codigo_rastreo: `RE-${objectId.toHexString().toUpperCase()}`, fecha_envio: now,
          historial_estados: [{ estado: data.estado, fecha: now, ubicacion: data.direccion_destino.municipio, comentario: 'Envío registrado desde la aplicación', usuario: 'operador_web' }] });
        if (data.estado === 'entregado') data.fecha_entrega = now;
      }
      const result = await collection.insertOne(data);
      res.status(201).json(serialize({ ...data, _id: result.insertedId }));
    });
    app.put(`/api/${recurso.name}/:id`, async (req, res) => {
      const _id = id(req.params.id);
      const data = recurso.parse(req.body);
      const previous = await collection.findOne({ _id });
      if (!previous) throw new HttpError(404, 'Registro no encontrado.');
      const update: Document = { $set: data };
      if (recurso.name === 'clientes') update.$push = { auditoria: { accion: 'actualizacion', fecha: new Date(), usuario: 'operador_web' } };
      if (recurso.name === 'envios') {
        await referencias(data);
        if (data.estado !== previous.estado) {
          const now = new Date();
          update.$push = { historial_estados: { estado: data.estado, fecha: now, ubicacion: data.direccion_destino.municipio, comentario: 'Estado actualizado desde la aplicación', usuario: 'operador_web' } };
          if (data.estado === 'entregado') data.fecha_entrega = now;
          else update.$unset = { fecha_entrega: '' };
        }
      }
      const updated = await collection.findOneAndUpdate({ _id }, update, { returnDocument: 'after' });
      if (!updated) throw new HttpError(404, 'Registro no encontrado.');
      res.json(serialize(updated));
    });
    app.delete(`/api/${recurso.name}/:id`, async (req, res) => {
      const _id = id(req.params.id);
      if (!await collection.findOne({ _id }, { projection: { _id: 1 } })) throw new HttpError(404, 'Registro no encontrado.');
      if (recurso.name === 'clientes' && await db.collection('envios').findOne({ id_cliente: _id })) throw new HttpError(409, 'Este cliente tiene envíos asociados. Elimine o reasigne esos envíos primero.');
      if (recurso.name === 'repartidores' && (await db.collection('envios').findOne({ id_repartidor: _id }) || await db.collection('rutas').findOne({ id_repartidor_asignado: _id }))) throw new HttpError(409, 'Este repartidor tiene envíos o rutas asociados. Puede marcarlo como no disponible.');
      if (recurso.name === 'envios' && await db.collection('pagos').findOne({ id_envio: _id })) throw new HttpError(409, 'Este envío tiene pagos asociados y no se puede eliminar.');
      const result = await collection.deleteOne({ _id });
      if (!result.deletedCount) throw new HttpError(404, 'Registro no encontrado.');
      res.json({ mensaje: 'Registro eliminado correctamente.' });
    });
  }

  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use((_req, _res, next) => next(new HttpError(404, 'Ruta no encontrada.')));
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof MongoServerError && error.code === 11000) { res.status(409).json({ error: 'Ya existe un registro con ese valor único (DUI o código de rastreo).' }); return; }
    if (error instanceof SyntaxError && 'body' in error) { res.status(400).json({ error: 'El cuerpo JSON es inválido.' }); return; }
    const status = error instanceof HttpError ? error.status : error.status === 413 ? 413 : 500;
    if (status === 500) console.error('Error al procesar la solicitud:', error.name, error.code ?? '');
    res.status(status).json({ error: status === 500 ? 'No se pudo completar la operación. Verifique la conexión con MongoDB.' : status === 413 ? 'La solicitud es demasiado grande.' : error.message });
  };
  app.use(errorHandler);
  return app;
}
