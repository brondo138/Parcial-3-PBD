import { Decimal128, ObjectId, type Document } from 'mongodb';

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function object(value: unknown, label = 'Datos'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, `${label}: se esperaba un objeto.`);
  return value as Record<string, unknown>;
}

export function text(value: unknown, label: string, max = 180): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new HttpError(400, `${label}: ingrese un texto de 1 a ${max} caracteres.`);
  return value.trim();
}

export function id(value: unknown, label = 'Identificador'): ObjectId {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) throw new HttpError(400, `${label} inválido.`);
  return new ObjectId(value);
}

export function number(value: unknown, label: string, min = 0, integer = false): number {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') throw new HttpError(400, `${label}: ingrese un número.`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || (integer && !Number.isSafeInteger(n))) throw new HttpError(400, `${label}: ingrese ${integer ? 'un entero' : 'un número'} mayor o igual a ${min}.`);
  return n;
}

export function money(value: unknown, label: string): Decimal128 {
  const s = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) throw new HttpError(400, `${label}: use un monto positivo o cero, con máximo dos decimales.`);
  return Decimal128.fromString(s);
}

export function choice(value: unknown, choices: readonly string[], label: string): string {
  if (typeof value !== 'string' || !choices.includes(value)) throw new HttpError(400, `${label}: seleccione ${choices.join(', ')}.`);
  return value;
}

export function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new HttpError(400, `${label}: seleccione sí o no.`);
  return value;
}

function phone(value: unknown): string {
  const s = text(value, 'Teléfono', 9);
  if (!/^\d{4}-?\d{4}$/.test(s)) throw new HttpError(400, 'Teléfono: ingrese 8 dígitos, por ejemplo 7777-1111.');
  return s.replace(/^(\d{4})-?(\d{4})$/, '$1-$2');
}

function address(value: unknown): Document {
  const a = object(value, 'Dirección');
  return { departamento: text(a.departamento, 'Departamento'), municipio: text(a.municipio, 'Municipio'), colonia: text(a.colonia, 'Colonia'), detalle: text(a.detalle, 'Detalle de dirección', 500) };
}

export function cliente(value: unknown): Document {
  const b = object(value);
  const dui = text(b.dui, 'DUI', 10);
  if (!/^\d{8}-\d$/.test(dui)) throw new HttpError(400, 'DUI: utilice el formato 01234567-8.');
  const correo = text(b.correo, 'Correo', 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) throw new HttpError(400, 'Correo electrónico inválido.');
  return { nombre_completo: text(b.nombre_completo, 'Nombre completo'), dui, correo, telefono: phone(b.telefono), direccion: address(b.direccion) };
}

export function repartidor(value: unknown): Document {
  const b = object(value);
  if (!Array.isArray(b.zonas_asignadas) || b.zonas_asignadas.length < 1 || b.zonas_asignadas.length > 14) throw new HttpError(400, 'Agregue entre 1 y 14 zonas asignadas.');
  const zonas_asignadas = b.zonas_asignadas.map(value => {
    const z = object(value, 'Zona');
    if (!Array.isArray(z.municipios) || !z.municipios.length || z.municipios.length > 100) throw new HttpError(400, 'Cada zona debe contener al menos un municipio (máximo 100).');
    return { departamento: text(z.departamento, 'Departamento'), municipios: [...new Set(z.municipios.map(m => text(m, 'Municipio')))] };
  });
  return { nombre: text(b.nombre, 'Nombre'), licencia: text(b.licencia, 'Licencia', 60), telefono: phone(b.telefono), activo: bool(b.activo, 'Disponibilidad'), zonas_asignadas };
}

export const estadosEnvio = ['pendiente', 'en ruta', 'entregado', 'devuelto'] as const;

export function envio(value: unknown): Document {
  const b = object(value);
  return {
    id_cliente: id(b.id_cliente, 'Cliente'), id_repartidor: id(b.id_repartidor, 'Repartidor'), id_ruta: id(b.id_ruta, 'Ruta'),
    direccion_destino: address(b.direccion_destino), peso_kg: number(b.peso_kg, 'Peso', 0.01),
    costo_envio: money(b.costo_envio, 'Costo de envío'), estado: choice(b.estado, estadosEnvio, 'Estado')
  };
}

export function queryText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  return text(value, label);
}

export function regex(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

export function range(query: Record<string, unknown>, minKey: string, maxKey: string, label: string): Document | undefined {
  const result: Document = {};
  if (query[minKey] !== undefined && query[minKey] !== '') result.$gte = money(query[minKey], label);
  if (query[maxKey] !== undefined && query[maxKey] !== '') result.$lte = money(query[maxKey], label);
  if (result.$gte && result.$lte && Number(result.$gte.toString()) > Number(result.$lte.toString())) throw new HttpError(400, `${label}: el mínimo no puede superar al máximo.`);
  return Object.keys(result).length ? result : undefined;
}

// Preserve exact Decimal128 amounts as strings in JSON; the UI formats them as USD.
export function serialize(value: unknown): unknown {
  if (value instanceof ObjectId) return value.toHexString();
  if (value instanceof Decimal128) return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serialize(item)]));
  return value;
}
