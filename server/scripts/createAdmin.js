import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import { recordAudit } from '../src/services/auditService.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;

export function assertNotTestEnvironment() {
  if (process.env.NODE_ENV === 'test') {
    throw new Error('createAdmin cannot run when NODE_ENV is "test".');
  }
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new Error(`Password must be at most ${MAX_PASSWORD_BYTES} bytes.`);
  }
}

/**
 * Creates or promotes a user to admin inside a MongoDB transaction
 * and records an admin_grant audit entry.
 */
export async function createOrPromoteAdmin({
  email,
  password,
  name,
  bcryptRounds = 12,
}) {
  assertNotTestEnvironment();

  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalizedEmail || normalizedEmail.length > 254 || !EMAIL_REGEX.test(normalizedEmail)) {
    throw new Error('A valid email address is required.');
  }

  let outcome = null;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const existing = await User.findOne({ email: normalizedEmail }).session(session);
      let adminUser;
      let previousRole = null;
      let status;

      if (existing) {
        previousRole = existing.role;
        existing.role = 'admin';
        if (password !== undefined && password !== '') {
          validatePassword(password);
          existing.passwordHash = await bcrypt.hash(password, bcryptRounds);
        }
        await existing.save({ session });
        adminUser = existing;
        status = 'promoted';
      } else {
        validatePassword(password);
        const passwordHash = await bcrypt.hash(password, bcryptRounds);
        const displayName =
          typeof name === 'string' && name.trim()
            ? name.trim().slice(0, 100)
            : normalizedEmail.split('@')[0].slice(0, 100);

        const [created] = await User.create(
          [
            {
              name: displayName,
              email: normalizedEmail,
              passwordHash,
              role: 'admin',
            },
          ],
          { session }
        );
        adminUser = created;
        status = 'created';
      }

      await recordAudit(
        {
          actorId: adminUser._id,
          action: 'admin_grant',
          targetType: 'auth',
          metadata: {
            source: 'script',
            targetUserId: adminUser._id.toString(),
            targetEmail: adminUser.email,
            previousRole,
            newRole: 'admin',
          },
        },
        { session }
      );

      outcome = {
        email: adminUser.email,
        status,
      };
    });
  } finally {
    await session.endSession();
  }

  return outcome;
}

async function runCli() {
  try {
    assertNotTestEnvironment();

    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    dotenv.config({ path: path.resolve(__dirname, '../.env') });

    if (process.argv.length < 3) {
      console.error('Usage: node scripts/createAdmin.js <email>');
      process.exit(1);
    }

    if (process.argv.length > 3) {
      console.error(
        'Do not pass a password or extra arguments on the command line; use ADMIN_PASSWORD.'
      );
      process.exit(1);
    }

    const mongoUri = process.env.MONGO_URI?.trim();
    if (!mongoUri) {
      console.error('MONGO_URI is required in server/.env or the environment.');
      process.exit(1);
    }

    await mongoose.connect(mongoUri);
    try {
      const result = await createOrPromoteAdmin({
        email: process.argv[2],
        password: process.env.ADMIN_PASSWORD,
        name: process.env.ADMIN_NAME,
      });
      console.log(`Admin account ${result.status} for ${result.email}.`);
    } finally {
      await mongoose.disconnect();
    }
  } catch (error) {
    console.error(error.message || 'Failed to create or promote admin.');
    process.exit(1);
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli();
}
