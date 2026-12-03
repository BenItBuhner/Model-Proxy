# Crypto inventory

One row per place Model-Proxy uses cryptography. Key locations are paths or setting NAMES only; values never belong in this file. Deployment-specific details (hostnames, certificates, host keys) are kept in the operator's private inventory, not here.

| System / file | Purpose | Algorithm(s) today | Key location (path or NAME only) | Lifetime / rotation | PQ-ready? / swap plan | Owner |
|---|---|---|---|---|---|---|
| `packages/server/src/accounts/secret-box.ts` | Seal stored provider credentials (`secrets.json` values, account credentials) | AES-256-GCM, 96-bit random IV; key = 32 random bytes, or SHA-256 of a passphrase | env `MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY`, else `<storage>/operational/.credential-key` (mode 0600) | Generated once; no automatic rotation | Symmetric AES-256 is already considered PQ-safe. Gap: the fallback key file sits beside the data it protects; set the env key (or add file-level encryption such as SOPS+age) in production | maintainer |
| `packages/server/src/storage/identity-store.ts` | Admin/user password hashing; API-key and token hashing | scrypt (64-byte output, random 16-byte salt); SHA-256 for token digests; `timingSafeEqual` compares | n/a (hashes stored in the operational DB) | n/a | Hash-based, PQ-safe. Scheme is tagged (`scrypt$...`) so it can be swapped without breaking existing hashes | maintainer |
| `packages/server/src/server/auth.ts` | Client API key check | Constant-time compare (`timingSafeEqual`) | env/setting `CLIENT_API_KEY` | Operator-managed | n/a (no asymmetric crypto) | maintainer |
| `packages/server/src/config/bootstrap.ts` | Generate first-run client key | CSPRNG (`randomBytes(24)`), base64url | written to the config store (sealed) | Operator-managed | n/a | maintainer |
| `packages/server/src/accounts/*-oauth.ts` | OAuth PKCE + state for provider sign-in | PKCE S256 (SHA-256), CSPRNG state/ids | in-memory / sealed credential store | Provider-issued token lifetimes | Depends on provider IdPs; nothing to change locally | maintainer |
| Cache / dedupe keys (`observability/cache-matcher.ts`, `routing/fusion/reasoning-cache.ts`, `shared/utils.ts`, `storage/completion-store.ts`) | Content hashing, not security | SHA-256 | n/a | n/a | n/a | maintainer |
| Outbound HTTPS to model providers | Transport | Runtime (Bun) TLS defaults; no pinned versions/curves/ciphers in code | n/a | n/a | Runtime default; inherits hybrid X25519MLKEM768 when Bun/BoringSSL enables it. Nothing pinned that would block it | maintainer |
| Inbound TLS (reverse proxy / tunnel in front of the server) | Transport | Deployment-specific (the server itself listens on plain HTTP behind a TLS terminator) | Deployment | Deployment | Prefer TLS 1.3 with X25519MLKEM768 at the terminator; tracked in the operator's private inventory | operator |
| Desktop app (`apps/desktop`) | Installer / update signing | None configured in this repo (unsigned builds) | n/a | n/a | If signing is added, keep keys in CI release-only jobs (never on pull requests) | maintainer |

## Swappability checklist
- [x] No JWT/HMAC/signing scheme in the server today; password hashing scheme is tagged in the stored value so it can be swapped.
- [ ] Credential sealing algorithm (`enc:v1:` = AES-256-GCM) is versioned by prefix but not a config value. Ticketed: read the sealing version/algorithm through the validated config module (follow-up to the validated-config work).
- [x] TLS clients don't pin TLS 1.2 or specific curves; runtime defaults are used.
- [ ] Deploy/SSH keys: not used by this repo; operator hosts tracked separately (ed25519, OpenSSH >= 10).
