import type { VendorRepoSource } from './protocol';

/**
 * The vendor repository of the fleet management as a source of the adapters (DesiredMessage.vendorRepo): the first
 * row of the repositories in admin, active and with priority over the other ones.
 *
 * Two objects of js-controller, two orders: the rows of admin are the keys of native.repositories in
 * system.repositories; which repositories are active is common.activeRepo in system.config, and js-controller merges
 * them in that order, a later one wins. So the row goes to the top and the name to the end of the active ones: at
 * their start, stable would replace the versions the vendor chose. common.activeRepo[0] also decides about the
 * automatic upgrades of adapters, which stay as they were this way.
 */

/** Names the server gives (repo-<name>, repo-<name>-<project>): never a number, which would not keep its place */
const NAME = /^repo-[a-z0-9]{1,32}(?:-[a-z0-9]{1,32})?$/;

/** Most writes into the system settings per hour: if something else keeps changing them back, the agent gives way */
export const VENDOR_REPO_WRITES = 20;

export interface RepoPlan {
    /** native.repositories to write; undefined: they are right */
    repositories?: Record<string, unknown>;
    /** common.activeRepo to write; undefined: it is right */
    activeRepo?: string[];
    /** The row in use; null: none */
    name: string | null;
    /** The row the agent made and removes again when the source is switched off; null: none, or one of the owner */
    own: string | null;
    /** The link is new here: js-controller has to load the content */
    load: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The source as the server sent it; null: none, or nothing the agent would write into the system settings
 *
 * @param value DesiredMessage.vendorRepo
 */
export function normalizeVendorRepo(value: unknown): VendorRepoSource | null {
    if (
        !isObject(value) ||
        typeof value.name !== 'string' ||
        typeof value.link !== 'string' ||
        !NAME.test(value.name)
    ) {
        return null;
    }
    try {
        const url = new URL(value.link);
        // js-controller finds the hash file by the end ".json"
        if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !value.link.endsWith('.json')) {
            return null;
        }
    } catch {
        return null;
    }
    return { name: value.name, link: value.link };
}

function linkOf(entry: unknown): string {
    return typeof entry === 'string' ? entry : isObject(entry) && typeof entry.link === 'string' ? entry.link : '';
}

function sameList(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * What to write so that the source is the first row and has priority, or is gone. Nothing to write once it is so.
 *
 * @param repositories native.repositories of system.repositories
 * @param active common.activeRepo of system.config: a name or a list of names
 * @param source the source of the fleet management; null: switched off
 * @param own the row the agent made before (RepoPlan.own)
 */
export function planVendorRepo(
    repositories: unknown,
    active: unknown,
    source: VendorRepoSource | null,
    own: string | null,
): RepoPlan {
    const rows = isObject(repositories) ? repositories : {};
    const activeNow = (Array.isArray(active) ? active : [active]).filter(
        (n): n is string => typeof n === 'string' && !!n,
    );
    // the owner may have entered the same repository by hand, under another name: that row is used and stays afterwards
    const byHand = source ? Object.keys(rows).find(n => n !== own && linkOf(rows[n]) === source.link) : undefined;
    const name = source ? (byHand ?? source.name) : null;
    const ownNow = source && name === source.name ? name : null;
    const gone = own && own !== name && Object.hasOwn(rows, own) ? own : null;

    const next: Record<string, unknown> = {};
    let load = false;
    if (name) {
        const entry = rows[name];
        load = linkOf(entry) !== source!.link;
        // another link under the same name: the content and the hash of the old one must not stay
        next[name] = load ? { link: source!.link, json: null, hash: '' } : entry;
    }
    for (const [n, entry] of Object.entries(rows)) {
        if (n !== name && n !== gone) {
            next[n] = entry;
        }
    }

    const rest = activeNow.filter(n => n !== name && n !== own);
    let activeNext = name ? [...rest, name] : gone || (own && activeNow.includes(own)) ? rest : activeNow;
    if (!activeNext.length && activeNow.length) {
        // it was the only active one: without any, admin would show no updates at all
        const names = Object.keys(next);
        const other = names.find(n => n.toLowerCase().startsWith('stable')) ?? names[0];
        activeNext = other ? [other] : [];
    }

    return {
        ...(load || gone || !sameList(Object.keys(next), Object.keys(rows)) ? { repositories: next } : {}),
        ...(sameList(activeNext, activeNow) ? {} : { activeRepo: activeNext }),
        name,
        own: ownNow,
        load,
    };
}
