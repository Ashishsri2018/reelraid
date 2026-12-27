import { pathToFileURL } from 'node:url';
import { config, tmdbConfigured } from './config.js';
import { closeDb } from './db.js';
import { createApp } from './app.js';
import { catalogStats } from './catalog.js';

export function startServer() {
  const app = createApp();
  const server = app.listen(config.port, config.host, () => {
    const stats = catalogStats();
    const url = `http://localhost:${config.port}`;
    console.log(`\n  ${config.siteName} v${config.version} — ${url}`);
    console.log(`  catalog: ${stats.total} titles (${stats.movies} movies, ${stats.series} series, ${stats.episodes} episodes)`);
    console.log(`  metadata: ${tmdbConfigured() ? 'TMDB enabled' : 'demo catalog only (set TMDB_API_KEY or TMDB_READ_TOKEN for TMDB)'}`);
    if (config.adminTokenGenerated) {
      console.log(`  admin token (generated, saved to ${config.dataDir}/admin-token.txt): ${config.adminToken}`);
    } else if (process.env.ADMIN_TOKEN) {
      console.log('  admin: /admin (token from ADMIN_TOKEN env)');
    } else {
      console.log(`  admin: /admin (token in ${config.dataDir}/admin-token.txt)`);
    }
    console.log('');
  });

  // Video responses run for hours; Node's default 5-minute requestTimeout would cut them off.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  const shutdown = (signal) => {
    console.log(`\n[${signal}] shutting down`);
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) startServer();
