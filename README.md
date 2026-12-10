# ironbrser

Server-side companion for [IronBrew3](https://github.com/Quan3s/ironbrew3).

It turns a purely static obfuscator into a small build service:

- **Server-held payload** - the obfuscated VM is split; the loader embeds one
  part and fetches the rest from this server in ordered chunks at runtime.
  Chunk tokens are HMAC-derived by the server, each chunk has a replay limit,
  and an optional proof-of-work is required per request. An offline dump of the
  loader is not enough to run or analyse the script.
- **Encrypted at rest** - payload chunks are AES-256-GCM encrypted with a key
  derived from the server secret and the build id, so leaked Gists/files are
  useless without the server.
- **Head binding** - the server only releases chunks if the checksum of the
  embedded head matches, so patching the loader head breaks payload delivery.
- **Kill switch** - a build can be disabled (or a license key revoked) after it
  has been distributed.
- **Per-request randomization** - every build runs IronBrew3 with a fresh random
  seed, so each customer gets a different VM layout.
- **License keys** - keys with expiry, build limits and enable/disable, managed
  from a small dashboard.
- **Optional Gist storage** - payload halves can be stored in private GitHub
  Gists instead of local disk.
- **Auto-download binary** - the matching IronBrew3 release for the host
  architecture is fetched and cached on first start.

## Quick start

```bash
cp .env.example .env        # edit ADMIN_TOKEN
node start.js              # no npm dependencies
```

Open http://localhost:8080/ and enter your `ADMIN_TOKEN`.

The server needs a Lua 5.1 compiler (`luac`/`luac5.1`) and `luajit` on `PATH`
(IronBrew3 uses them). Luau input works out of the box on Linux because the
IronBrew3 binary embeds `luau-compile`.

## API

Admin endpoints take `x-admin-token: <ADMIN_TOKEN>`.

```bash
# create a license key
curl -s -X POST localhost:8080/api/keys \
  -H 'x-admin-token: change-me' -H 'content-type: application/json' \
  -d '{"name":"customer-a","maxBuilds":50}'

# build a script (returns {buildId, loader, seed, watermark, sizes})
curl -s -X POST localhost:8080/api/build \
  -H 'content-type: application/json' \
  -d '{"key":"ib3_...","language":"lua","source":"print(1+2)",
       "options":{"vmLayers":2,"integrityCheckpoints":4,"compressOutput":true}}'

# disable a leaked build (kill switch)
curl -s -X POST localhost:8080/api/builds/<buildId>/disable \
  -H 'x-admin-token: change-me'

# list builds / keys
curl -s localhost:8080/api/builds -H 'x-admin-token: change-me'
curl -s localhost:8080/api/keys   -H 'x-admin-token: change-me'
```

The `loader` field is Lua code. Send it to the customer; it fetches
`/api/payload/<buildId>?token=<accessToken>` when executed.

### Payload endpoint

`GET /api/payload/:id?token=...` returns the missing half of the VM. It fails
with `403` when the build is disabled or the license key is revoked/expired.

## Gist storage

Set `PAYLOAD_STORAGE=gist` and `GITHUB_TOKEN` (a token with `gist` scope).
Each payload half is stored in a private Gist (`public: false`); the Gist id is
kept in the local store. The client loader never receives a Gist URL - it only
calls `/api/payload/:id`, and the server reads the Gist with its own token.
Without these variables payloads are written to `DATA_DIR/payloads`.

## Docker / Railway

```bash
docker build -t ironbrser .
docker run -p 8080:8080 -e ADMIN_TOKEN=change-me -v "$PWD/data:/data" ironbrser
```

`railway.toml` is included. On Railway:

1. Deploy this repository.
2. Set `ADMIN_TOKEN`, and optionally `GITHUB_TOKEN`, `PAYLOAD_STORAGE=gist`,
   `PUBLIC_URL=https://your-app.up.railway.app`.
3. Attach a volume at `/data` if you want builds to survive redeploys.

`start.js` is the entrypoint, so the same code runs without Docker.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `ADMIN_TOKEN` | empty | Admin API/dashboard token (required for admin) |
| `PUBLIC_URL` | request origin | Base URL embedded in loaders |
| `DATA_DIR` | `./data` | Store, binaries, payloads |
| `IB3_BINARY` | auto | Explicit IronBrew3 executable |
| `IB3_BINARY_URL` | auto | Explicit download URL |
| `IB3_REPO` | `Quan3s/ironbrew3` | Release source for auto-download |
| `PAYLOAD_STORAGE` | `local` | `local` or `gist` |
| `GITHUB_TOKEN` | empty | Needed for Gist storage |
| `PAYLOAD_SECRET` | auto | Master secret for payload encryption (set it in production) |
| `CHUNK_COUNT` | `4` | Number of server-held payload chunks |
| `CHUNK_REPLAYS` | `2` | Allowed fetches per chunk before it is consumed |
| `POW_BITS` | `10` | Proof-of-work difficulty per chunk (0 disables) |
| `REQUIRE_KEY` | `true` | Require a license key for builds |
| `MAX_BUILDS_PER_KEY` | `100` | Default per-key build limit |
| `DEFAULT_KEY_DAYS` | `0` | Default key lifetime (0 = never) |
| `BUILD_TIMEOUT_MS` | `180000` | IronBrew3 timeout |
| `MAX_SOURCE_BYTES` | `1048576` | Max input script size |

## Security model

The payload is encrypted at rest, released in order, bound to the loader head,
gated by license state, rate-limited per chunk and optionally protected by
proof-of-work. This raises the cost of dumping and replaying a build; it is not
DRM. A user who runs the loader while it is valid can still dump the assembled
code from memory, and the kill switch only affects future fetches. Use HTTPS,
keep `ADMIN_TOKEN` and `PAYLOAD_SECRET` secret, and rotate keys if a loader
leaks.

## Tests

```bash
node --test
```

The suite starts the server in-process with a fake IronBrew3 binary and covers
payload encryption, chunk ordering/replay limits, kill switch, license checks,
the loader running end-to-end, checksum and proof-of-work.
