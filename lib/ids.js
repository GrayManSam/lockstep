/**
 * Every published copy of Lockstep. The GitHub copy's ID is fixed by the "key"
 * in manifest.json; the Chrome Web Store assigns its own. The two copies may
 * hand saved accounts to each other (and only to each other), and the cswap
 * bridge answers both. bridge/install.sh and install.ps1 carry the same list.
 */
export const GITHUB_ID = "gnchncfdfflcghlhhccjdlgjkmjfgcba";
export const STORE_ID = "edkkekeommhnneecpbpmkbegggemifmb"; // Chrome Web Store

export const LOCKSTEP_IDS = [GITHUB_ID, STORE_ID].filter((id) => /^[a-p]{32}$/.test(id));

export const UPDATE_MANIFEST_URL = "https://raw.githubusercontent.com/GrayManSam/lockstep/main/manifest.json";
