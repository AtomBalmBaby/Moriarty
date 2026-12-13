/**
 * The public keys a gateway trusts to have signed a licence. Raw Ed25519
 * public keys, base64. Ships inside moriarty-server; there is nothing secret
 * here.
 *
 * Rotation: add the new key, rebuild and release, reissue licences with
 * the new signing key over the following releases, then remove the old
 * key. A licence signed by any listed key is accepted.
 *
 * The matching private key is made with `moriarty-license keygen` (the
 * private moriarty-licence repository) and lives outside every repository
 * (default: ~/.moriarty/license-signing/private.pem). After changing this
 * list, run `npm run sync` there so the issuer trusts the same keys.
 */
export const TRUSTED_LICENSE_KEYS: readonly string[] = [
  // moriarty-license signing key, generated 2026-09-17 on the licence service.
  // The same key signs checkout licences there and hand-issued ones locally.
  "S4LXKedyDVC8lobYX8MMFiZIAjf/lQxhNlfKJry0wIM="
]
