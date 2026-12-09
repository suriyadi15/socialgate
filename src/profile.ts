import { numberOf } from './feed';

/** Public facts of one account, the same shape for every platform. A fact the platform did not give is left out, never guessed. */
export type Profile = {
    platform: string;
    id?: string;
    handle?: string;
    name?: string;
    followers?: number;
    verified?: boolean;
};

/** Drops the keys without a value, so the answer only holds what the platform gave. */
export const compactProfile = (profile: Profile): Profile => Object.fromEntries(Object.entries(profile).filter(([, value]) => value !== undefined && value !== '')) as Profile;

/** A follower count that is a plain non-negative number; a hidden or rounded one is left out. */
export const followersOf = (value: unknown): number | undefined => {
    const n = numberOf(value);
    return n !== undefined && n >= 0 ? n : undefined;
};
