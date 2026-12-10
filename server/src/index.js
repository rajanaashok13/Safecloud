import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import createApp from './app.js';
import { connectDatabase } from './config/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

function validateProductionEnv() {
  if (process.env.NODE_ENV !== 'production') {
    return;
  }

  const missing = [];
  if (!process.env.MONGO_URI?.trim()) {
    missing.push('MONGO_URI');
  }
  if (!process.env.SESSION_SECRET?.trim()) {
    missing.push('SESSION_SECRET');
  }

  if (missing.length > 0) {
    console.error(
      `[startup error] Missing required environment variable(s) in production: ${missing.join(', ')}`
    );
    process.exit(1);
  }
}

async function startServer() {
  validateProductionEnv();

  const dbConnected = await connectDatabase(process.env.MONGO_URI);
  if (process.env.NODE_ENV === 'production' && !dbConnected) {
    console.error('[startup error] Could not connect to MongoDB in production.');
    process.exit(1);
  }

  const app = createApp({
    sessionSecret: process.env.SESSION_SECRET,
    mongoClient:
      mongoose.connection.readyState === 1 ? mongoose.connection.getClient() : undefined,
  });

  const port = Number(process.env.PORT) || 5000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
