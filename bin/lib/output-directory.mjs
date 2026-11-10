// Decides whether station3d-vendor/station3d-build may write to an output directory, and
// replaces that directory atomically so a failed run leaves the previous output intact.
import { randomBytes } from 'node:crypto';
import {
    existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const BUILD_MANIFEST = 'build-manifest.json';
export const MISSING_DISTRIBUTION = 'Station3D distribution is missing; reinstall or rebuild the package';

// True when `ancestor` is `path` itself or a directory containing it.
function containsOrEquals(ancestor, path) {
    const rel = relative(ancestor, path);
    return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

/**
 * Pure decision: returns null when `target` may be written, otherwise a message naming it and
 * saying why not. All paths must be absolute; `facts` describes what exists at `target`:
 * { exists, isDirectory, isEmpty, hasGit, hasBuildManifest }.
 */
export function outputTargetProblem({
    target, cwd, home, packageRoot, sourceDir, force = false, basenames = null, facts,
}) {
    if (basenames && !basenames.includes(basename(target).toLowerCase())) {
        return `Refusing ${target}: the directory must be named ${basenames.join(' or ')}`;
    }
    if (target === parse(target).root) return `Refusing ${target}: it is the filesystem root`;
    if (home && containsOrEquals(target, home)) {
        return `Refusing ${target}: it is the home directory or contains it`;
    }
    if (containsOrEquals(target, cwd)) {
        return `Refusing ${target}: it is the current directory or contains it`;
    }
    if (containsOrEquals(target, packageRoot)) {
        return `Refusing ${target}: it is the Station3D package or contains it`;
    }
    if (sourceDir && (containsOrEquals(target, sourceDir) || containsOrEquals(sourceDir, target))) {
        return `Refusing ${target}: it overlaps the package's own distribution ${sourceDir}`;
    }
    if (!facts.exists) return null;
    if (!facts.isDirectory) return `Refusing ${target}: it exists and is not a directory`;
    if (facts.hasGit) return `Refusing ${target}: it contains .git`;
    if (facts.isEmpty) return null;
    if (!facts.hasBuildManifest) {
        return `Refusing ${target}: it is not empty and has no ${BUILD_MANIFEST} at its top level, `
            + 'so it is not a previous Station3D output; choose a new or empty directory';
    }
    if (!force) return `Refusing ${target}: it holds a previous Station3D output; pass --force to replace it`;
    return null;
}

// Reads the facts outputTargetProblem needs from the real filesystem.
export function readTargetFacts(target) {
    if (!existsSync(target)) return { exists: false };
    if (!statSync(target).isDirectory()) return { exists: true, isDirectory: false };
    const entries = readdirSync(target);
    return {
        exists: true,
        isDirectory: true,
        isEmpty: entries.length === 0,
        hasGit: entries.includes('.git'),
        hasBuildManifest: entries.includes(BUILD_MANIFEST),
    };
}

// Resolves symlinks in the deepest existing part of `path`, so ancestry checks compare real paths.
export function canonicalPath(path) {
    const missing = [];
    let existing = path;
    while (!existsSync(existing) && dirname(existing) !== existing) {
        missing.unshift(basename(existing));
        existing = dirname(existing);
    }
    return resolve(realpathSync(existing), ...missing);
}

// Resolves a CLI target argument against the real filesystem and checks it; returns
// { target, problem } where problem is null when the target may be written.
export function checkOutputTarget({ targetArg, cwd, home, packageRoot, sourceDir, force, basenames }) {
    const target = canonicalPath(resolve(cwd, targetArg));
    const problem = outputTargetProblem({
        target,
        cwd: canonicalPath(cwd),
        home: home ? canonicalPath(home) : null,
        packageRoot: canonicalPath(packageRoot),
        sourceDir: sourceDir ? canonicalPath(sourceDir) : null,
        force,
        basenames,
        facts: readTargetFacts(target),
    });
    return { target, problem };
}

/**
 * Builds a new directory with `produce(tempDir)` in a sibling temporary directory and only
 * then swaps it into `target`. On any failure the previous `target` stays intact and the
 * temporary directory is removed.
 */
export async function replaceDirectory(target, produce) {
    const parent = dirname(target);
    mkdirSync(parent, { recursive: true });
    // mkdirSync, not mkdtempSync: a mkdtemp directory is owner-only (0700), and this one
    // becomes the published directory that a web server running as another user must read.
    const temp = join(parent, `.${basename(target)}.tmp-${randomBytes(6).toString('hex')}`);
    mkdirSync(temp);
    let aside = null;
    try {
        await produce(temp);
        if (existsSync(target)) {
            aside = `${temp}-old`;
            renameSync(target, aside);
        }
        try {
            renameSync(temp, target);
        } catch (error) {
            if (aside) renameSync(aside, target);
            aside = null;
            throw error;
        }
    } catch (error) {
        rmSync(temp, { recursive: true, force: true });
        throw error;
    }
    if (aside) rmSync(aside, { recursive: true, force: true });
}
