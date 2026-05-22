import express from "express";
import path from "path";
import fs from "fs/promises";
import { createServer as createViteServer } from "vite";
import { db } from "./server/db.js";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || "fallback-jwt-secret-key-for-development-and-deployment-default-123456";
if (!process.env.JWT_SECRET) {
  console.warn("WARNING: JWT_SECRET environment variable is not defined. Using a fallback temporary key for deployment stability.");
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Initialize DB
  await db.init();

  app.use(express.json({ limit: "50mb" }));

  // Auth: Login
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      const data = await db.getData();
      
      const uLower = username.toLowerCase().trim();
      
      // Default Admins (if not in DB yet)
      const defaultUsers = [
        { u: "aashiq", p: process.env.ADMIN_PASSWORD || "admin123", name: "Aashiq Ali", role: "Admin", permissions: ["all"] },
        { u: "admin", p: process.env.ADMIN_PASSWORD || "admin123", name: "Aashiq Ali", role: "Admin", permissions: ["all"] },
        { u: "accountant", p: process.env.ACCOUNTANT_PASSWORD || "acc123", name: "Accountant", role: "Accountant", permissions: ["receipts", "reports", "students", "ledger"] }
      ];

      // Check DB users
      let user = data.users.find(u => u.u.toLowerCase() === uLower);
      
      if (!user) {
        // Check defaults
        const def = defaultUsers.find(u => u.u === uLower);
        if (def && def.p === password) {
          user = { ...def };
          delete user.p;
        }
      } else {
        // Validate hashed password
        const isValid = await bcrypt.compare(password, user.password);
        if (!isValid) user = null;
      }
      
      if (!user) {
         return res.status(401).json({ error: "Invalid credentials" });
      }

      const token = jwt.sign(
        { u: user.u, role: user.role, permissions: user.permissions },
        JWT_SECRET,
        { expiresIn: "7d" }
      );

      res.json({ token, user: { name: user.name, role: user.role, u: user.u, permissions: user.permissions } });
    } catch (e) {
      res.status(500).json({ error: "Auth failed" });
    }
  });

  // Auth Middleware
  const authenticate = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const token = authHeader.split(" ")[1];
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      req.user = decoded;
      next();
    } catch (e) {
      res.status(401).json({ error: "Invalid token" });
    }
  };

  // Monitoring: Health Check
  app.get("/api/health", (req, res) => {
    res.json({
      status: "healthy",
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      memory: process.memoryUsage(),
      environment: process.env.NODE_ENV || "development"
    });
  });

  // Monitoring: Client logs and crashes
  app.post("/api/monitor/logs", async (req, res) => {
    const logEntry = {
      ...req.body,
      server_timestamp: new Date().toISOString(),
      ip: req.ip
    };
    // In production, this would go to Cloud Logging or Elasticsearch
    res.status(204).send();
  });

  // Monitoring: Analytics
  app.post("/api/monitor/analytics", (req, res) => {
    // Collect usage metrics
    res.status(204).send();
  });

  // API Route for Offline Sync with Stability Features
  app.post("/api/sync", authenticate, async (req, res) => {
    try {
      const { data } = req.body;
      const user = (req as any).user;
      
      // Role-based validation (Admin only for full resets or sensitive config)
      if (data.resetRequested && user.role !== "Admin") {
        return res.status(403).json({ error: "Forbidden: Only admins can reset system" });
      }

      // Retry logic for DB save
      let attempts = 0;
      const maxAttempts = 3;
      
      while (attempts < maxAttempts) {
        try {
          await db.save(data, { id: user.u, name: user.role });
          break;
        } catch (e) {
          attempts++;
          if (attempts === maxAttempts) throw e;
          await new Promise(r => setTimeout(r, 100 * attempts));
        }
      }
      
      res.json({ success: true, timestamp: new Date().toISOString() });
    } catch (error) {
      console.error("Sync error:", error);
      res.status(500).json({ success: false, error: "Failed to save data safely" });
    }
  });

  // API Route for Fetching Data
  app.get("/api/data", authenticate, async (req, res) => {
    try {
      const data = await db.getData();
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch data" });
    }
  });

  // Admin Route for Audit Logs
  app.get("/api/admin/audit", authenticate, async (req, res) => {
    if ((req as any).user.role !== "Admin") return res.status(403).json({ error: "Admin only" });
    try {
      const data = await db.getData();
      res.json(data.auditLogs || []);
    } catch (e) {
      res.status(500).json({ error: "Failed to fetch audit logs" });
    }
  });

  // Admin Route for Backups
  app.get("/api/admin/backups", authenticate, async (req, res) => {
    if ((req as any).user.role !== "Admin") return res.status(403).json({ error: "Admin only" });
    try {
      const backups = await fs.readdir(path.join(process.cwd(), "backups"));
      res.json(backups);
    } catch (e) {
      res.json([]);
    }
  });

  // API Route for Push Notification Dummy
  app.post("/api/notifications/register", (req, res) => {
     // Here you would save the subscription
     res.json({ success: true });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    console.info('[Server] Initializing Vite middleware...');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
      configFile: path.resolve(process.cwd(), "vite.config.ts"),
    });
    console.info('[Server] Vite middleware initialized');
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*all", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  console.info('[Server] Starting listener...');
  app.listen(PORT, "0.0.0.0", () => {
    console.info(`[Server] Listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error('[Server] Failed to start:', error);
  process.exit(1);
});
