export * from './refresh.js';
import { trackMain } from './refresh.js';

if (import.meta.main) trackMain();
