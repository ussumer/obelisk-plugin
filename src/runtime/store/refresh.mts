import { isEntry } from '../platform.js';
export * from './refresh.js';
import { trackMain } from './refresh.js';

if (isEntry(import.meta.url)) trackMain();
