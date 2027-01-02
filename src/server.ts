import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import zlib from 'zlib';
import prisma from './config/db';
import { ensureInitialAdmin } from './utils/initialAdmin';
import { getLanAddresses, getUsbStatus, startConnectivityWatcher } from './utils/connectivity';
import { verifyS3Connection, getS3BucketName } from './utils/s3';
import authRoutes from './routes/authRoutes';
import dashboardRoutes from './routes/dashboardRoutes';
import employeeRoutes from './routes/employeeRoutes';
import shopRoutes from './routes/shopRoutes';
import vendorRoutes from './routes/vendorRoutes';
import shiftRoutes from './routes/shiftRoutes';
import scheduleRoutes from './routes/scheduleRoutes';
import attendanceRoutes from './routes/attendanceRoutes';
import leaveRoutes from './routes/leaveRoutes';
import marketingRoutes from './routes/marketingRoutes';
import notificationRoutes from './routes/notificationRoutes';
import reportRoutes from './routes/reportRoutes';
import auditLogRoutes from './routes/auditLogRoutes';
import settingsRoutes from './routes/settingsRoutes';
import roleManagementRoutes from './routes/roleManagementRoutes';
import supervisorRoutes from './routes/supervisorRoutes';
import { fileManagerRouter, fileSenderRouter } from './routes/fileRoutes';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// CORS configuration for React web and Flutter client
app.use(
  cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  })
);

app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Lightweight zero-dependency GZIP compression for JSON/text responses >= 1KB
app.use((req: Request, res: Response, next: NextFunction) => {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip')) return next();

  const origJson = res.json.bind(res);
  res.json = ((body: any) => {
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr && jsonStr.length >= 1024) {
        const compressed = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 6 });
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', compressed.length);
        return res.send(compressed);
      }
    } catch {
      // Fallback to standard JSON if compression fails
    }
    return origJson(body);
  }) as any;
  next();
});

// Root & API base info (prevents default Express "Cannot GET /" when visiting the base URL)
app.get(['/', '/api'], (_req: Request, res: Response) => {
  res.json({
    status: 'ONLINE',
    system: 'Geo-Location Based Workforce Management API',
    version: '1.0.0',
    health: '/api/health',
  });
});

// Health Check (also reports whether the database is reachable)
app.get('/api/health', async (req: Request, res: Response) => {
  let database: 'connected' | 'unreachable' = 'unreachable';
  try {
    await Promise.race([
      prisma.role.count(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('db timeout')), 6000)),
    ]);
    database = 'connected';
  } catch {
    database = 'unreachable';
  }
  res.json({
    status: 'ONLINE',
    database,
    system: 'Geo-Location Based Workforce Management API',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    // Lets the mobile app learn the PC's current LAN addresses (so Wi-Fi works later without any hardcoded IP).
    connections: {
      port: Number(PORT),
      lan: getLanAddresses(PORT).filter((a) => a.kind !== 'virtual').map((a) => a.url),
      usb: getUsbStatus().connected,
    },
  });
});

// Mount Routes
app.use('/api/auth', authRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/employees', employeeRoutes);
app.use('/api/shops', shopRoutes);
app.use('/api/vendors', vendorRoutes);
app.use('/api/shifts', shiftRoutes);
app.use('/api/schedules', scheduleRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api/marketing', marketingRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/audit-logs', auditLogRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/role-management', roleManagementRoutes);
app.use('/api/supervisors', supervisorRoutes);
app.use('/api/file-manager', fileManagerRouter);
app.use('/api/file-sender', fileSenderRouter);

// Centralized Error Handling Middleware
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error('Unhandled API Error:', err);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal Server Error',
    error: process.env.NODE_ENV === 'development' ? err : undefined,
  });
});

// Vercel runs this file as a serverless function (no listen); locally / on a normal host it starts a server.
if (process.env.VERCEL) {
  ensureInitialAdmin().catch((e) => console.error('Initial admin setup failed:', String(e?.message || e).split('\n').pop()));
}

// Start Server
if (!process.env.VERCEL) app.listen(Number(PORT), '0.0.0.0', () => {
  // Shows every way to reach this backend (localhost, USB/ADB reverse, Wi-Fi LAN) and keeps USB forwarding alive.
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    console.log(`KVR BEST backend listening on port ${PORT} (hosted: USB/Wi-Fi helper skipped)`);
  } else {
    startConnectivityWatcher(PORT).catch((e) => console.error('Connectivity check failed:', e?.message || e));
  }
  // Create the initial admin (from ADMIN_USERNAME / ADMIN_INITIAL_PASSWORD) if it does not exist yet.
  ensureInitialAdmin().catch((e) => console.error('Initial admin setup failed:', String(e?.message || e).split('\n').pop()));
  // Log AWS S3 bucket connectivity on startup
  verifyS3Connection()
    .then(() => console.log(`AWS S3: connected (${getS3BucketName()})`))
    .catch((e) => console.warn('AWS S3 warning:', String(e?.message || e)));
});

export default app;
