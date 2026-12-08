import express from 'express';
import { getDatabaseStatus } from './config/db.js';

const app = express();

app.use(express.json());

app.get('/api/health', (_req, res) => {
  const database = getDatabaseStatus();
  res.status(200).json({
    status: 'ok',
    database,
  });
});

export { app };
export default app;
