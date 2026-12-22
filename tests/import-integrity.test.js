/**
 * Every name a source file imports must be exported by the module it names.
 *
 * Importing a missing name with `await import()` gives `undefined` instead of an
 * error, so a typo can switch a feature off without anyone noticing.
 *
 * Imports of host files (script.js, extensions.js, ...) are checked too when
 * HOST_DIR points at a SillyTavern or SillyBunny checkout.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse } from 'acorn';
import { describe, it, expect } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_DIR = process.env.HOST_DIR && path.resolve(process.env.HOST_DIR);
const MOUNT = path.join(HOST_DIR || '/host', 'public/scripts/extensions/third-party/VectFox');

const listFiles = dir => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    if (entry.name === 'vendor') return [];
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return listFiles(rel);
    return entry.name.endsWith('.js') ? [rel] : [];
});
const SOURCES = ['index.js', ...['core', 'backends', 'ui', 'utils', 'diagnostics'].flatMap(listFiles)];

const parseSource = code => parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
const keyName = node => node.name ?? node.value;

function patternNames(pattern) {
    switch (pattern?.type) {
        case 'Identifier': return [pattern.name];
        case 'ObjectPattern': return pattern.properties.flatMap(p => patternNames(p.value ?? p.argument));
        case 'ArrayPattern': return pattern.elements.flatMap(patternNames);
        case 'AssignmentPattern': return patternNames(pattern.left);
        case 'RestElement': return patternNames(pattern.argument);
        default: return [];
    }
}

const exportCache = new Map();
function exportsOf(file) {
    if (exportCache.has(file)) return exportCache.get(file);
    if (!fs.existsSync(file)) return null;
    const names = new Set();
    exportCache.set(file, names);
    for (const node of parseSource(fs.readFileSync(file, 'utf-8')).body) {
        if (node.type === 'ExportDefaultDeclaration') names.add('default');
        if (node.type === 'ExportAllDeclaration') {
            if (node.exported) names.add(keyName(node.exported));
            else for (const name of exportsOf(path.resolve(path.dirname(file), node.source.value)) ?? []) names.add(name);
        }
        if (node.type === 'ExportNamedDeclaration') {
            for (const specifier of node.specifiers) names.add(keyName(specifier.exported));
            const declaration = node.declaration;
            if (declaration?.id) names.add(declaration.id.name);
            for (const d of declaration?.declarations ?? []) for (const name of patternNames(d.id)) names.add(name);
        }
    }
    return names;
}

/** Names read from an awaited or `.then()`-ed dynamic import, as far as the syntax shows them. */
function dynamicImportNames(ancestors) {
    const destructured = pattern => pattern?.type === 'ObjectPattern'
        ? pattern.properties.filter(p => p.type === 'Property' && !p.computed).map(p => keyName(p.key))
        : [];
    const at = back => ancestors[ancestors.length - back];
    if (at(1)?.type === 'AwaitExpression') {
        const parent = at(2);
        if (parent?.type === 'VariableDeclarator') return destructured(parent.id);
        if (parent?.type === 'AssignmentExpression') return destructured(parent.left);
        if (parent?.type === 'MemberExpression' && !parent.computed) return [parent.property.name];
    }
    if (at(1)?.type === 'MemberExpression' && at(1).property.name === 'then' && at(2)?.type === 'CallExpression') {
        return destructured(at(2).arguments[0]?.params?.[0]);
    }
    return [];
}

function collectImports(code) {
    const found = [];
    const visit = (node, ancestors) => {
        if (Array.isArray(node)) return node.forEach(child => visit(child, ancestors));
        if (!node || typeof node.type !== 'string') return;
        const add = (source, names) => found.push({ source, names, line: node.loc.start.line });
        if (node.type === 'ImportDeclaration') {
            add(node.source.value, node.specifiers.flatMap(s => {
                if (s.type === 'ImportNamespaceSpecifier') return [];
                return s.type === 'ImportDefaultSpecifier' ? ['default'] : [keyName(s.imported)];
            }));
        } else if (node.type === 'ExportNamedDeclaration' && node.source) {
            add(node.source.value, node.specifiers.map(s => keyName(s.local)));
        } else if (node.type === 'ExportAllDeclaration') {
            add(node.source.value, []);
        } else if (node.type === 'ImportExpression' && node.source.type === 'Literal') {
            add(node.source.value, dynamicImportNames(ancestors));
        }
        const next = [...ancestors, node];
        for (const [key, value] of Object.entries(node)) if (key !== 'loc') visit(value, next);
    };
    visit(parseSource(code), []);
    return found;
}

function findBrokenImports(isHostCheck) {
    const broken = [];
    for (const rel of SOURCES) {
        for (const { source, names, line } of collectImports(fs.readFileSync(path.join(ROOT, rel), 'utf-8'))) {
            if (!source.startsWith('.')) continue;
            const target = path.resolve(path.dirname(path.join(MOUNT, rel)), source);
            const isHost = !target.startsWith(MOUNT + path.sep);
            if (isHost !== isHostCheck) continue;
            const exported = exportsOf(isHost ? target : path.join(ROOT, path.relative(MOUNT, target)));
            if (!exported) broken.push(`${rel}:${line} file not found: ${source}`);
            else for (const name of names) if (!exported.has(name)) broken.push(`${rel}:${line} ${source} does not export ${name}`);
        }
    }
    return broken;
}

/** Own files that each source file imports, `await import()` included. */
const importGraph = new Map(SOURCES.map(rel => [rel, new Set(
    collectImports(fs.readFileSync(path.join(ROOT, rel), 'utf-8'))
        .filter(({ source }) => source.startsWith('.'))
        .map(({ source }) => path.posix.join(path.posix.dirname(rel), source))
        .filter(target => SOURCES.includes(target)),
)]));

/** One path back to itself for the first file found in a circle, or null. */
function findCircle(graph) {
    const done = new Set();
    const walk = (file, trail) => {
        if (trail.includes(file)) return [...trail.slice(trail.indexOf(file)), file];
        if (done.has(file)) return null;
        for (const target of graph.get(file) ?? []) {
            const circle = walk(target, [...trail, file]);
            if (circle) return circle;
        }
        done.add(file);
        return null;
    };
    for (const file of graph.keys()) {
        const circle = walk(file, []);
        if (circle) return circle;
    }
    return null;
}

// ui/lorebook-rename-popup.js and core/tokenizer-lock.js try two popup.js paths on purpose.
const isKnownFallback = message => /^(ui\/lorebook-rename-popup|core\/tokenizer-lock)\.js:\d+ file not found: .*popup\.js$/.test(message);

describe('import integrity', () => {
    it('reads names from every import form the code uses', () => {
        const names = collectImports(`
            import d, { a as b } from './x.js';
            const { c } = await import('./x.js');
            const e = (await import('./x.js')).f;
            import('./x.js').then(({ g }) => g());
            ({ h } = await import('./x.js'));
        `).map(i => i.names);
        expect(names).toEqual([['default', 'a'], ['c'], ['f'], ['g'], ['h']]);
    });

    it('every imported VectFox name exists', () => {
        expect(SOURCES.length).toBeGreaterThan(50);
        expect(findBrokenImports(false)).toEqual([]);
    });

    it.skipIf(!HOST_DIR)('every imported host name exists in HOST_DIR', () => {
        expect(findBrokenImports(true).filter(m => !isKnownFallback(m))).toEqual([]);
    });
});

describe('import structure', () => {
    it('finds a circle', () => {
        expect(findCircle(new Map([['a', ['b']], ['b', ['c']], ['c', ['b']]]))).toEqual(['b', 'c', 'b']);
    });

    it('has no files that import each other in a circle', () => {
        expect(findCircle(importGraph)).toBeNull();
    });

    // The interface is handed in instead: see core/progress.js and injectSemanticLorebook.
    it('core, backends and utils do not import the interface', () => {
        const wrong = [...importGraph].flatMap(([file, targets]) => (/^(core|backends|utils)\//.test(file)
            ? [...targets].filter(target => !/^(core|backends|utils)\//.test(target)).map(target => `${file} → ${target}`)
            : []));
        expect(wrong).toEqual([]);
    });
});
