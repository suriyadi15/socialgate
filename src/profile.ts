import { numberOf } from './feed';

/** Public facts of one account, the same shape for every platform. A fact the platform did not give is left out, never guessed. */
export type Profile = {
    platform: string;
    id?: string;
    handle?: string;
    name?: string;
    followers?: number;
    verified?: boolean;
    /** The platform's own link to the profile picture (a CDN address). Left out when the platform does not give one. */
    avatar_url?: string;
};

/**
 * A profile picture link worth handing on: a plain `https` address without credentials, at most 2048 characters.
 * Anything else (a data URI, a relative path, a placeholder object) is left out, never guessed.
 */
export const avatarUrlOf = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
        return undefined;
    }
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && url.hostname ? url.toString() : undefined;
    } catch {
        return undefined;
    }
};

/** Drops the keys without a value, so the answer only holds what the platform gave. */
export const compactProfile = (profile: Profile): Profile => Object.fromEntries(Object.entries(profile).filter(([, value]) => value !== undefined && value !== '')) as Profile;

/** A follower count that is a plain non-negative number; a hidden or rounded one is left out. */
export const followersOf = (value: unknown): number | undefined => {
    const n = numberOf(value);
    return n !== undefined && n >= 0 ? n : undefined;
};
