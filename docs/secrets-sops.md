# SOPS-encrypted `secrets.json` (optional)

`<dataDir>/config/secrets.json` holds provider keys. Each value is already sealed with AES-256-GCM (`enc:v1:`), but the sealing key normally sits in the same storage tree. For defence in depth the whole file can be SOPS-encrypted with an age key that lives **outside** the repo, the data dir and the container image.

## How it works

- On read, if `secrets.json` carries SOPS metadata the server runs `sops --decrypt` (the image ships a checksum-verified `sops` binary). A SOPS file that cannot be decrypted is a hard start-up error, so the server never boots with zero keys.
- On write (admin UI / API), a SOPS-managed file is re-encrypted for the same age recipients it already had (override with `MODEL_PROXY_SOPS_AGE_RECIPIENTS`).
- Plain (non-SOPS) files keep working exactly as before.

## Settings

| Variable                          | Meaning                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `SOPS_AGE_KEY_FILE`               | Path **inside the container** to the age identity file (mount it read-only).                                        |
| `MODEL_PROXY_SECRETS_SOPS`        | `required` (or `1`/`true`): refuse to start if `secrets.json` is not SOPS-encrypted, and always write it encrypted. |
| `MODEL_PROXY_SOPS_AGE_RECIPIENTS` | Optional comma/space-separated age recipients used when writing.                                                    |
| `MODEL_PROXY_SOPS_BIN`            | Optional path to the `sops` binary (default `sops`).                                                                |

## Enable

```bash
mkdir -p ~/.config/sops/age && chmod 700 ~/.config/sops ~/.config/sops/age
(umask 077; age-keygen -o ~/.config/sops/age/keys.txt)        # age >= 1.4 makes a post-quantum hybrid key
R=$(age-keygen -y ~/.config/sops/age/keys.txt)
cp -p data/config/secrets.json /somewhere/safe/secrets.json.bak # backup first
sops --encrypt --age "$R" --input-type json --output-type json data/config/secrets.json > data/config/secrets.json.sops
mv data/config/secrets.json.sops data/config/secrets.json && chmod 600 data/config/secrets.json
```

Then set `SOPS_AGE_KEY_FILE_HOST=$HOME/.config/sops/age/keys.txt` (e.g. in `.env` next to the compose file): `docker-compose.bluegreen.yml` mounts it read-only at `/run/secrets/sops-age-key` and points `SOPS_AGE_KEY_FILE` there. With the default (`/dev/null`) nothing is mounted and plain files keep working.

Older images cannot read a SOPS file: to roll back to one, restore the plain backup first.
