import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { createApp } from './app.js';

const uri = process.env.MONGODB_URI;
if (!uri || !/^mongodb(\+srv)?:\/\//.test(uri)) {
  console.error('Configure una MONGODB_URI válida en el archivo .env. Puede usar .env.example como guía.');
  process.exit(1);
}
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('PORT debe ser un entero entre 1 y 65535.');
  process.exit(1);
}
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
try {
  await client.connect();
  const db = client.db(process.env.DB_NAME || 'rapidexpress');
  await db.command({ ping: 1 });
  const server = createApp(db).listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`RapidExpress conectado a ${db.databaseName}. http://localhost:${port}`);
  });
  server.on('error', async (error: NodeJS.ErrnoException) => {
    console.error(error.code === 'EADDRINUSE' ? `El puerto ${port} ya está ocupado. Cambie PORT en .env.` : 'No se pudo iniciar el servidor HTTP.');
    await client.close();
    process.exit(1);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    const timeout = setTimeout(() => process.exit(1), 10000).unref();
    server.close(async () => { await client.close(); clearTimeout(timeout); process.exit(0); });
  });
} catch (error) {
  console.error('No se pudo conectar con MongoDB Atlas. Revise MONGODB_URI, credenciales y Network Access del clúster.', error instanceof Error ? error.name : '');
  await client.close();
  process.exit(1);
}
