/**
 * Roost has one release line, which Tui installs. Upstream's Stable and Nightly tracks, and the npm
 * package they are read from, are T3 Code's own builds, so Roost never offers or looks them up.
 */
export const OFFERS_UPSTREAM_RELEASES: boolean = false;
