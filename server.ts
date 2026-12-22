import 'dotenv/config';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import chatHandler from './api/chat';
import generateRecipeHandler from './api/generateRecipe';
import transcribeHandler from './api/transcribe';
import adminDataHandler from './api/admin/data';
import feedbackHandler from './api/feedback';
import surveyHandler from './api/survey';
import translateHandler from './api/translate';
import apiStatusHandler from './api/admin/apiStatus';
import pricesHandler from './api/prices';

const rootDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  // Security Headers Middleware
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(self)');
    next();
  });

  // Unified API Routes (shared with Vercel serverless handlers in ./api)
  app.post('/api/chat', (req, res) => chatHandler(req, res));
  app.post('/api/generateRecipe', (req, res) => generateRecipeHandler(req, res));
  app.post('/api/transcribe', (req, res) => transcribeHandler(req, res));
  app.post('/api/translate', (req, res) => translateHandler(req, res));
  app.all('/api/prices', (req, res) => pricesHandler(req, res));
  app.all('/api/admin/api-status', (req, res) => apiStatusHandler(req, res));
  app.all('/api/admin/apiStatus', (req, res) => apiStatusHandler(req, res));
  app.post('/api/admin/data', (req, res) => adminDataHandler(req, res));
  app.post('/api/feedback', (req, res) => feedbackHandler(req, res));
  app.post('/api/survey', (req, res) => surveyHandler(req, res));

  // Vite Integration
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.join(rootDir, 'dist')));
    app.use((req, res) => {
      res.sendFile(path.join(rootDir, 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    app.use(async (req, res, next) => {
      try {
        const url = req.originalUrl;
        const indexPath = path.resolve(rootDir, 'index.html');
        let template = fs.readFileSync(indexPath, 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e) {
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    });
  }

  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
  });
}

startServer();
