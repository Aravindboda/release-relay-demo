/**
 * Build 67 (board "Release Relay build 67 · package.xml"): New Release picks its components from a package.xml. Pure
 * functions: rlyReleaseBuilder lists the xml's types in the source org (any time, anyone) and keeps what the xml names.
 * The xml only says WHICH components; their content still comes from the source org when the release is raised.
 */

/** The most text a pasted or uploaded package.xml may hold. */
export const MANIFEST_MAX = 1000000;

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };

function decode(value) {
    return value.replace(/&(amp|lt|gt|quot|apos);/g, (m) => ENTITIES[m]).trim();
}

/**
 * Reads a package.xml: its <types> blocks, each with <name> and <members>.
 * @returns {{ types: {name: string, members: string[]}[], entries: number, error?: string, empty?: boolean }}
 */
export function parseManifest(text) {
    const src = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
    if (!src.trim()) {
        return { types: [], entries: 0, empty: true };
    }
    if (src.length > MANIFEST_MAX) {
        return { types: [], entries: 0, error: 'This package.xml is too large (over 1 MB).' };
    }
    if (!/<Package[\s>]/.test(src)) {
        return { types: [], entries: 0, error: 'This isn’t a package.xml: it has no <Package> element.' };
    }
    const byName = new Map();
    (src.match(/<types>[\s\S]*?<\/types>/g) || []).forEach((block) => {
        const name = (block.match(/<name>([^<]+)<\/name>/) || [])[1];
        const members = [...block.matchAll(/<members>([^<]+)<\/members>/g)].map((m) => decode(m[1])).filter((m) => m);
        if (name && members.length) {
            const key = decode(name);
            byName.set(key, [...new Set([...(byName.get(key) || []), ...members])]);
        }
    });
    const types = [...byName.entries()].map(([name, members]) => ({ name, members })).sort((a, b) => a.name.localeCompare(b.name));
    const entries = types.reduce((n, t) => n + t.members.length, 0);
    if (!entries) {
        return { types: [], entries: 0, error: 'No <types> with <name> and <members> were found in it.' };
    }
    return { types, entries };
}

/** "7 entries · 4 types", for the box under the xml. */
export function manifestSummary(manifest) {
    const e = manifest.entries;
    const t = manifest.types.length;
    return e + (e === 1 ? ' entry' : ' entries') + ' · ' + t + (t === 1 ? ' type' : ' types');
}

/**
 * Splits the xml's types into those the org can list and those it doesn't know.
 * @param manifest parseManifest's result
 * @param orgTypes the org's listable types (describeTypes: types and folder types)
 */
export function typesToList(manifest, orgTypes) {
    const known = new Set(orgTypes);
    return {
        listed: manifest.types.filter((t) => known.has(t.name)).map((t) => t.name),
        unknown: manifest.types.filter((t) => !known.has(t.name)).map((t) => t.name)
    };
}

/**
 * Keeps the listed components the xml names (any name of a type with *), and names what the org hasn't got.
 * @param manifest parseManifest's result
 * @param changes the org's components of the xml's types (deletions are left out)
 * @param unknown the xml's types the org doesn't know
 * @returns {{ found: object[], missing: {key: string, type: string, name: string, reason: string}[] }}
 */
export function matchManifest(manifest, changes, unknown) {
    const wanted = new Map(manifest.types.map((t) => [t.name, t.members]));
    const unknownSet = new Set(unknown);
    const found = changes.filter((c) => {
        const members = wanted.get(c.type);
        return !c.deleted && !!members && (members.includes('*') || members.some((m) => m.toLowerCase() === String(c.name).toLowerCase()));
    });
    const have = new Set(found.map((c) => c.type + ':' + String(c.name).toLowerCase()));
    const missing = [];
    manifest.types.forEach((t) => {
        t.members.filter((m) => m !== '*').forEach((m) => {
            if (!have.has(t.name + ':' + m.toLowerCase())) {
                missing.push({
                    key: t.name + ':' + m, type: t.name, name: m,
                    reason: unknownSet.has(t.name) ? 'Release Relay can’t list ' + t.name + ' in this org' : 'Not in the org'
                });
            }
        });
        if (t.members.includes('*') && unknownSet.has(t.name)) {
            missing.push({ key: t.name + ':*', type: t.name, name: '*', reason: 'Release Relay can’t list ' + t.name + ' in this org' });
        }
    });
    return { found, missing };
}

/** A short fingerprint of the xml, so a changed xml lists again. */
export function textKey(text) {
    let h = 0;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
        h = (h * 31 + s.charCodeAt(i)) % 2147483647;
    }
    return s.length + '.' + h;
}
