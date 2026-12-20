/** Loaded with --import by the drawing process (service.ts): installs hook.mjs before worker.ts is read. */
import { register } from 'node:module';

register('./hook.mjs', import.meta.url);
