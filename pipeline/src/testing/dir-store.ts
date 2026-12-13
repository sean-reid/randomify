import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ObjectStore } from '../run/table-cache.js';

/** An ObjectStore over a local directory, recording the keys it serves and stores. */
export function dirStore(root: string) {
  const gets: string[] = [];
  const puts: string[] = [];
  const store: ObjectStore = {
    async get(key) {
      gets.push(key);
      const path = join(root, key);
      try {
        await stat(path);
      } catch {
        return null;
      }
      return createReadStream(path);
    },
    async put(key, body: Readable) {
      puts.push(key);
      const path = join(root, key);
      await mkdir(dirname(path), { recursive: true });
      await pipeline(body, createWriteStream(path));
    },
  };
  return { store, gets, puts, remove: (key: string) => rm(join(root, key)) };
}
