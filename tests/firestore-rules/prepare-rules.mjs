import { copyFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const sourceRules = resolve(testDirectory, '../../firestore.rules');
const emulatorRules = resolve(testDirectory, 'firestore.rules');

await copyFile(sourceRules, emulatorRules);
console.log('Prepared emulator rules from the current app firestore.rules.');
