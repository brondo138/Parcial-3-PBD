import { Router } from 'express';
import { type Db, type Document } from 'mongodb';
import { HttpError, choice, number, queryText, range, regex, serialize } from './validation.js';

export function filtrosEnvios(q: Record<string, unknown>): Document {
  const filter: Document = { estado: { $in: ['pendiente', 'en ruta'] } };
  if (q.estado) filter.estado = choice(q.estado, ['pendiente', 'en ruta'], 'Estado');
  const departamento = queryText(q.departamento, 'Departamento');
  if (departamento) filter['direccion_destino.departamento'] = new RegExp(`^${regex(departamento).source}$`, 'i');
  const costo = range(q, 'costo_min', 'costo_max', 'Costo');
  if (costo) filter.costo_envio = costo;
  return filter;
}

export function filtrosRepartidores(q: Record<string, unknown>): Document {
  const filter: Document = {};
  const activo = q.activo === undefined || q.activo === '' ? 'true' : choice(q.activo, ['true', 'false', 'todos'], 'Disponibilidad');
  if (activo !== 'todos') filter.activo = activo === 'true';
  const departamento = queryText(q.departamento, 'Departamento');
  const municipio = queryText(q.municipio, 'Municipio');
  const zona: Document = {};
  if (departamento) zona.departamento = new RegExp(`^${regex(departamento).source}$`, 'i');
  if (municipio) zona.municipios = new RegExp(`^${regex(municipio).source}$`, 'i');
  if (Object.keys(zona).length) filter.zonas_asignadas = { $elemMatch: zona };
  return filter;
}

export function filtrosPagos(q: Record<string, unknown>): Document {
  const filter: Document = { estado: { $in: ['pendiente', 'fallido'] } };
  if (q.estado) filter.estado = choice(q.estado, ['pendiente', 'fallido'], 'Estado de revisión');
  if (q.metodo_pago) filter.metodo_pago = choice(q.metodo_pago, ['efectivo', 'tarjeta', 'contra entrega'], 'Método de pago');
  const monto = range(q, 'monto_min', 'monto_max', 'Monto');
  if (monto) filter.monto = monto;
  return filter;
}

export function rankingClientes(q: Record<string, unknown>): Document[] {
  const minimo = number(q.min_envios ?? 1, 'Mínimo de envíos', 0, true);
  const costo = range(q, 'costo_min', 'costo_max', 'Costo acumulado');
  const match: Document = { cantidad_envios: { $gte: minimo } };
  if (costo) match.costo_acumulado = costo;
  const nombre = queryText(q.nombre, 'Cliente');
  const departamento = queryText(q.departamento, 'Departamento');
  const clientes: Document = {};
  if (nombre) clientes.nombre_completo = regex(nombre);
  if (departamento) clientes['direccion.departamento'] = new RegExp(`^${regex(departamento).source}$`, 'i');
  return [
    { $match: clientes },
    { $lookup: { from: 'envios', let: { cliente: '$_id' }, pipeline: [
      { $match: { $expr: { $eq: ['$id_cliente', '$$cliente'] } } },
      { $group: { _id: null, cantidad_envios: { $sum: 1 }, costo_acumulado: { $sum: '$costo_envio' } } }
    ], as: 'resumen' } },
    { $set: { cantidad_envios: { $ifNull: [{ $first: '$resumen.cantidad_envios' }, 0] }, costo_acumulado: { $ifNull: [{ $first: '$resumen.costo_acumulado' }, 0] } } },
    { $match: match },
    { $project: { resumen: 0, auditoria: 0 } },
    { $sort: { cantidad_envios: -1, costo_acumulado: -1, _id: 1 } }
  ];
}

export function rankingRepartidores(q: Record<string, unknown>): Document[] {
  const min = number(q.min_entregas ?? 1, 'Mínimo de entregas', 0, true);
  const max = q.max_entregas === undefined || q.max_entregas === '' ? undefined : number(q.max_entregas, 'Máximo de entregas', 0, true);
  if (max !== undefined && min > max) throw new HttpError(400, 'El mínimo de entregas no puede superar al máximo.');
  const match: Document = { $gte: min };
  if (max !== undefined) match.$lte = max;
  const nombre = queryText(q.nombre, 'Repartidor');
  return [
    { $match: nombre ? { nombre: regex(nombre) } : {} },
    { $lookup: { from: 'envios', let: { repartidor: '$_id' }, pipeline: [
      { $match: { estado: 'entregado', $expr: { $eq: ['$id_repartidor', '$$repartidor'] } } },
      { $count: 'total' }
    ], as: 'entregas' } },
    { $set: { cantidad_entregados: { $ifNull: [{ $first: '$entregas.total' }, 0] } } },
    { $match: { cantidad_entregados: match } },
    { $project: { entregas: 0 } },
    { $sort: { cantidad_entregados: -1, _id: 1 } }
  ];
}

export function pagination(q: Record<string, unknown>): { page: number; limit: number } {
  return { page: number(q.page ?? 1, 'Página', 1, true), limit: Math.min(number(q.limit ?? 20, 'Tamaño de página', 1, true), 100) };
}

export function consultasRouter(db: Db): Router {
  const router = Router();
  const directas = [
    ['envios', filtrosEnvios, { fecha_envio: -1, _id: 1 }],
    ['repartidores', filtrosRepartidores, { nombre: 1, _id: 1 }],
    ['pagos', filtrosPagos, { fecha: -1, _id: 1 }]
  ] as const;
  for (const [collection, filterBuilder, sort] of directas) router.get(`/${collection}`, async (req, res) => {
    const { page, limit } = pagination(req.query);
    const filter = filterBuilder(req.query);
    const [data, total] = await Promise.all([
      db.collection(collection).find(filter).sort(sort).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection(collection).countDocuments(filter)
    ]);
    res.json(serialize({ data, total, page, limit }));
  });
  for (const [route, collection, pipeline] of [['clientes', 'clientes', rankingClientes], ['entregas', 'repartidores', rankingRepartidores]] as const) router.get(`/${route}`, async (req, res) => {
    const { page, limit } = pagination(req.query);
    const result = await db.collection(collection).aggregate([...pipeline(req.query), { $facet: {
      data: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: 'value' }]
    } }]).next();
    res.json(serialize({ data: result?.data ?? [], total: result?.total[0]?.value ?? 0, page, limit }));
  });
  return router;
}
