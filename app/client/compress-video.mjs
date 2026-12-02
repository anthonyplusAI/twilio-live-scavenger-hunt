import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const bundle = new URL('../public/vendor/video-client.js', import.meta.url);
const compressed = new URL('../public/vendor/video-client.js.gz', import.meta.url);
await writeFile(compressed, gzipSync(await readFile(bundle)));
