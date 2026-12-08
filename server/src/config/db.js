import mongoose from 'mongoose';

const READY_STATES = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

/**
 * Returns the current Mongoose connection status.
 * @returns {{ connected: boolean, state: string }}
 */
export function getDatabaseStatus() {
  const readyState = mongoose.connection.readyState;
  return {
    connected: readyState === 1,
    state: READY_STATES[readyState] ?? 'unknown',
  };
}

/**
 * Connects Mongoose to MongoDB when a URI is provided.
 * @param {string | undefined} mongoUri
 * @returns {Promise<boolean>}
 */
export async function connectDatabase(mongoUri) {
  if (!mongoUri) {
    console.warn('MONGO_URI is not set; starting without a database connection.');
    return false;
  }

  try {
    await mongoose.connect(mongoUri);
    console.log('Connected to MongoDB.');
    return true;
  } catch (error) {
    console.error('Failed to connect to MongoDB:', error.message);
    return false;
  }
}
