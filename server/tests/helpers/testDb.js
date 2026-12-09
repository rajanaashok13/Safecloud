import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import User from '../../src/models/User.js';
import Document from '../../src/models/Document.js';
import AuditHead from '../../src/models/AuditHead.js';
import AuditLog from '../../src/models/AuditLog.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '../..');

const WINDOWS_MONGOD_CANDIDATES = [
  'C:\\Program Files\\MongoDB\\Server\\8.2\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe',
];

let replSet = null;

function readMainMongoUriFromEnvFile() {
  const envPath = path.join(SERVER_ROOT, '.env');
  if (!fs.existsSync(envPath)) {
    return null;
  }
  const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
  return parsed.MONGO_URI?.trim() || null;
}

function findSystemMongodBinary() {
  for (const candidate of WINDOWS_MONGOD_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function assertSafeTestUri(testUri) {
  const mainUri = process.env.MONGO_URI?.trim() || readMainMongoUriFromEnvFile();
  if (mainUri && testUri === mainUri) {
    throw new Error('Refusing to run tests against main MONGO_URI.');
  }
  if (testUri.includes('mongodb+srv://')) {
    throw new Error('Tests must run against an isolated local replica set, never Atlas.');
  }
}

export async function startTestDatabase() {
  if (mongoose.connection.readyState === 1) {
    return;
  }

  const systemBinary = findSystemMongodBinary();
  replSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      dbName: 'trustvault_test',
      storageEngine: 'wiredTiger',
    },
    ...(systemBinary ? { binary: { systemBinary } } : {}),
  });

  const testUri = replSet.getUri('trustvault_test');
  assertSafeTestUri(testUri);

  await mongoose.connect(testUri);
  await Promise.all([User.init(), Document.init(), AuditHead.init(), AuditLog.init()]);
}

export async function clearTestDatabase() {
  if (mongoose.connection.readyState !== 1) {
    return;
  }
  const collections = await mongoose.connection.db.collections();
  for (const collection of collections) {
    await collection.deleteMany({});
  }
}

export async function stopTestDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
    replSet = null;
  }
}
