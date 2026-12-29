import { seedProviders } from '../server/providers.js';
import { catalogStats } from '../server/catalog.js';
import { closeDb } from '../server/db.js';

seedProviders();
const stats = catalogStats();
console.log(`Seeded providers. Catalog: ${stats.total} titles (${stats.movies} movies, ${stats.series} series, ${stats.episodes} episodes).`);
closeDb();
