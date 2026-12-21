// Keeps local CI and the pre-push hook on the exact GitHub Actions toolchain.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const nodeVersion = readFileSync(new URL('../.nvmrc', import.meta.url), 'utf8').trim();
const { packageManager } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const pnpmVersion = execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim();
if (process.versions.node !== nodeVersion || `pnpm@${pnpmVersion}` !== packageManager) {
    console.error(`CI requires Node ${nodeVersion} and ${packageManager}; found Node ${process.versions.node} and pnpm@${pnpmVersion}.`);
    console.error(`Run nvm install && nvm use, then corepack pnpm install if pnpm still differs.`);
    process.exitCode = 1;
}
