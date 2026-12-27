import { seedProviders } from '../server/providers.js';
import { seedDemoCatalog, catalogStats } from '../server/catalog.js';
import { closeDb } from '../server/db.js';

seedProviders();
seedDemoCatalog();
const stats = catalogStats();
console.log(`Seeded: ${stats.total} titles (${stats.movies} movies, ${stats.series} series, ${stats.episodes} episodes).`);
closeDb();
