import { SdJwtVcInstance } from '@sd-jwt/sd-jwt-vc';

/**
 * A Claim path is an array of object keys (strings) and array indexes (non-negative integers) that
 * points at one Claim inside a credential's claims.
 * @typedef {Array<string|number>} ClaimPath
 */

/** Top-level claims the minted credential sets itself; SD-JWT's own keys are refused at any depth by the library. */
const RESERVED_CLAIMS = ['iss', 'vct', 'iat', 'nbf', 'exp', 'cnf', 'status', 'sub', 'vct#integrity'];
/** Steps `disclosureFrame` would follow into a prototype or constructor instead of the frame. */
const UNSAFE_STEPS = ['__proto__', 'constructor', 'prototype'];
const sdJwtVc = new SdJwtVcInstance();

const SD = '_sd';
export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The Claim inside `container` that `step` names, or throws when the step does not resolve. */
function resolveStep(container, step, shown) {
  const resolves = typeof step === 'string'
    ? isObject(container) && Object.hasOwn(container, step)
    : Array.isArray(container) && step < container.length;
  if (!resolves) throw new Error(`Claim path does not resolve in claims: ${shown}`);
  return container[step];
}

const isStep = (step) => typeof step === 'string' || (Number.isInteger(step) && step >= 0);

/**
 * Checks an offer's claims and the Claim paths that may be disclosed; throws a plain `Error` naming the failed check.
 * SD-JWT's own keys are refused at any depth, with the same check minting uses, so they fail before the offer is
 * stored, not after the session is spent.
 *
 * @param {Record<string, unknown>} claims
 * @param {ClaimPath[]} claimPaths
 */
export function validateClaimPaths(claims, claimPaths) {
  if (!isObject(claims)) throw new Error('claims must be an object');
  const reserved = Object.keys(claims).filter((name) => RESERVED_CLAIMS.includes(name));
  if (reserved.length > 0) throw new Error(`claims may not contain reserved names: ${reserved.join(', ')}`);
  sdJwtVc.validateReservedFields(claims);
  claimPaths.forEach((path) => {
    const shown = JSON.stringify(path);
    if (!Array.isArray(path) || path.length === 0) throw new Error(`Claim path must be a non-empty array: ${shown}`);
    if (!path.every(isStep)) throw new Error(`Claim path steps must be strings or non-negative integers: ${shown}`);
    if (path.some((step) => UNSAFE_STEPS.includes(step))) throw new Error(`Claim path steps may not be ${UNSAFE_STEPS.join(', ')}: ${shown}`);
    path.reduce((container, step) => resolveStep(container, step, shown), claims);
  });
}

/**
 * The SD-JWT disclosure frame for Claim paths: `_sd` lists the disclosable keys (or array indexes) at each level.
 * Array indexes stay numbers in `_sd`; the library ignores string indexes there.
 *
 * @param {ClaimPath[]} claimPaths Already validated against the claims.
 */
export function disclosureFrame(claimPaths) {
  const frame = {};
  claimPaths.forEach((path) => {
    const node = path.slice(0, -1).reduce((parent, step) => Object.assign(parent, { [step]: parent[step] ?? {} })[step], frame);
    node[SD] = [...(node[SD] ?? []), path.at(-1)];
  });
  return frame;
}
