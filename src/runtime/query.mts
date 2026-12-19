import { isEntry } from './platform.js';
export * from './query.js';
import { queryMain } from './query.js';

if (isEntry(import.meta.url)) await queryMain();
