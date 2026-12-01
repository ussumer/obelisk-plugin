export * from './query.js';
import { queryMain } from './query.js';

if (import.meta.main) queryMain();
