# n8n-nodes-sftp-plus

SFTP node for [n8n](https://n8n.io) with **configurable read strategies**, built for SFTP / MFT servers
that **delete (or move) a file as soon as it is downloaded**.

[Versión en español más abajo](#español)

- [The problem](#the-problem)
- [Installation](#installation)
- [Credentials](#credentials)
- [Operations](#operations)
- [Download: read strategies](#download-read-strategies)
- [Troubleshooting](#troubleshooting)
- [Comparison with the built-in node](#comparison-with-the-built-in-ftp--sftp-node)
- [Development](#development)
- [Español](#español)

## The problem

Many corporate SFTP servers (bank MFT gateways, payment processors, data providers) run a
**post-download hook**: when they consider a file "downloaded" they delete or move it. Each server
decides differently what "downloaded" means:

- the file was **opened** (`SSH_FXP_OPEN`),
- the handle was **closed** (`SSH_FXP_CLOSE`),
- the **last byte** was sent, or a `SSH_FXP_READ` was answered with **EOF**.

WinSCP, FileZilla or OpenSSH `sftp` work fine against those servers, but the built-in n8n FTP/SFTP
node fails **and the file is lost** (the server already removed it, so a retry is impossible).
Typical errors:

- `No such file` at the end of the download (default mode), or
- `fastGet->sftp: ... Attributes N/A for target` (with *Enable Concurrent Reads*).

The built-in node either reads until it gets EOF (one READ past the end of the file) or relies on
`FSTAT` on the open handle to learn the size. Once the server deleted the file, both fail.

**WinSCP gets the size from the path / directory listing *before* opening, opens once, reads
exactly that many bytes and never asks for EOF.** This node implements that as the
`Exact size` strategy, plus integrity checks and a protocol debug log.

## Installation

### Community Nodes (self-hosted n8n)

*Settings → Community Nodes → Install* and enter `n8n-nodes-sftp-plus`.

### Custom Docker image

```dockerfile
FROM n8nio/n8n:latest
USER root
RUN mkdir -p /home/node/.n8n/nodes && cd /home/node/.n8n/nodes \
    && npm install n8n-nodes-sftp-plus && chown -R node:node /home/node/.n8n
USER node
```

### Custom extensions folder

Build the package (`npm ci && npm run build`) and point `N8N_CUSTOM_EXTENSIONS` to a folder that
contains it, or copy `package.json` and `dist/` to
`~/.n8n/nodes/node_modules/n8n-nodes-sftp-plus/`.

### Notes

- **Self-hosted only.** The node opens raw SSH connections, which n8n Cloud does not allow, so the
  package is not submitted as a *verified* node.
- **No runtime dependencies.** `ssh2` is bundled into `dist` at build time. n8n's community node
  rules forbid runtime `dependencies` (they are installed into the n8n instance and can clash
  with other nodes). ssh2's optional native addons are not bundled; ssh2 falls back to its
  pure-JS implementation.

## Credentials

The node uses its own credential, **SFTP Plus API**:

| Field | Notes |
|---|---|
| Host / Port / Username | |
| Authentication | Password, Private Key, Private Key + Passphrase, Keyboard-Interactive (answers every prompt with the password) |
| Private Key | OpenSSH or PEM. A key pasted on a single line is re-formatted automatically. |
| Host Key Fingerprint (SHA256) | Optional. If set, the connection fails unless the server key matches. Get it with `ssh-keyscan -t ed25519 sftp.example.com \| ssh-keygen -lf -`. Recommended. |
| Ready Timeout, Keepalive Interval, Keepalive Count Max | Connection tuning |
| Key Exchange / Server Host Key / Cipher / HMAC / Compression algorithms | Comma-separated lists for legacy servers. Empty = ssh2 defaults (empty fields never break the node). |

The credential test connects and resolves `REALPATH .`.

> **Why not reuse n8n's built-in SFTP credential?** n8n's community node rules
> (`@n8n/community-nodes/no-credential-reuse`) forbid a community node from referencing
> credentials from another package, for security reasons. The fields above are a superset of the
> built-in credential, so you can copy the values over.

## Operations

All operations support *Continue On Fail* and reuse **one connection per execution**
(*Connection Options → Reconnect Per Item* opens a new one per item, for servers that drop the
session after each transfer).

| Operation | Description |
|---|---|
| **Download** | Downloads a file to binary data. See [read strategies](#download-read-strategies). |
| **Upload** | Uploads a binary field or text. Options: create directories, atomic upload (temporary `.part` name + rename), overwrite, permissions (octal). |
| **List** | Lists a directory: `name`, `path`, `type` (file / directory / symlink), `size`, `modifyTime`, `accessTime` (ISO), `rights`, `mode`. Options: glob pattern (`*.csv`, `report_??.{csv,txt}`), only files, recursive (with max depth), include hidden. |
| **Stat** | Attributes of a path **and which method works** on this server (`lstat`, `stat`, `listing`), with the result of each one. Use it to diagnose a server. |
| **Delete** | Deletes a file, an empty directory, or a directory recursively (explicit option). |
| **Rename / Move** | Optional overwrite (uses `posix-rename@openssh.com` if the server supports it, otherwise deletes the target first) and creation of missing directories. |

**Connection Options** (all operations): *Timeout* per SFTP request (default 30000 ms),
*Reconnect Per Item*, *Debug Log*.

## Download: read strategies

| Strategy | What it does | When to use it |
|---|---|---|
| `Auto` (default) | `Exact size` when the size can be obtained; if not even `FSTAT` works, keeps reading **the same handle** until EOF (never re-opens). Output says which strategy was used. | Unknown server. |
| `Exact Size (WinSCP-like)` | 1) size **by path, before opening** (see *Size Source*) 2) `OPEN` once 3) `READ`s until exactly `size` bytes (the last one asks for `size - pos`), **never** a READ at an offset ≥ size 4) `CLOSE` (an error here is ignored if every byte arrived). | Servers that delete on open / close / EOF. |
| `Parallel (fastGet)` | ssh2 `fastGet`: `OPEN` → `FSTAT` (falls back to `STAT`) → concurrent READs → `CLOSE`. | Big files on servers that support `FSTAT`. |
| `Stream Until EOF` | `OPEN` → sequential READs until EOF → `CLOSE`. Same as the built-in node. | Regular servers. |

**Size Source** (`Auto` and `Exact size`): `Auto` (LSTAT → STAT if it is a symlink or LSTAT fails
→ **parent directory listing** → FSTAT after opening), `LSTAT`, `STAT`, `Directory Listing`,
`FSTAT (After Open)`. The listing is what WinSCP uses; some servers reject `STAT` but still report
sizes in `READDIR`. `FSTAT` goes last because it is exactly what fails on the problem servers.

### Download options

| Option | Default | Behaviour |
|---|---|---|
| Chunk Size (KB) | 32 | Bytes per READ. ssh2 splits bigger requests to what the server accepts (about 31 KB for most servers, 254 KB for OpenSSH, or the value announced with `limits@openssh.com`). |
| Read Concurrency | 1 | READs in flight (exact size / parallel). With exact size they all stay inside `[0, size)` and are written in order. **More than 1 can fail on servers that delete the file when the last block is delivered while earlier blocks are still pending.** |
| Verify Size | on | Compare bytes received with the expected size. |
| On Size Mismatch | Error | `Error` → `Incomplete download: received X of Y bytes`; `Warn` → returns the data with `complete: false`. |
| Ignore Errors After Complete | on | Once every expected byte arrived, later errors (CLOSE, `NO_SUCH_FILE`, disconnect) only add a `warnings` entry. |
| After Download | Nothing | `Delete` or `Move` (to *Move To*, tokens `{name}`, `{date}`, `{datetime}`) for servers that do **not** delete files themselves. Only runs after a complete download; a file that is already gone is a warning, not an error. |

### Output

```json
{
  "path": "/outbox/report.csv",
  "fileName": "report.csv",
  "size": 12345,
  "expectedSize": 12345,
  "complete": true,
  "strategyUsed": "exactSize",
  "sizeSourceUsed": "lstat",
  "durationMs": 812,
  "warnings": ["close: No such file [SSH_FX_NO_SUCH_FILE] (ignored, download complete)"],
  "_debug": [
    { "t": 3, "op": "LSTAT", "detail": "/outbox/report.csv", "result": "size=12345 mode=100644", "ms": 2 },
    { "t": 5, "op": "OPEN", "detail": "/outbox/report.csv flags=r", "result": "handle", "ms": 1 },
    { "t": 7, "op": "READ", "detail": "off=0 len=12345", "result": "12345 bytes", "ms": 2 },
    { "t": 9, "op": "CLOSE", "detail": "", "result": "error: No such file (code 2)", "ms": 1 }
  ]
}
```

The binary goes to the field set in *Put Output File in Field* (default `data`). The file is
streamed to a temporary file and handed to n8n as a stream, so large files respect n8n's binary
data mode (`filesystem` / `s3`). Temporary files are always removed.

`_debug` is only present with *Connection Options → Debug Log*. It lists the SFTP requests with
timings, never packet contents, passwords, keys or passphrases.

Errors say **which step failed** (`open`, `size`, `read@<offset>`, `close`, …), the SFTP status
(`SSH_FX_NO_SUCH_FILE`, `SSH_FX_FAILURE`, …) and a suggestion. With *Continue On Fail* the item
contains `error`, `step`, `code`, `codeName`, `offset` and `suggestion`.

## Troubleshooting

| Symptom | Try |
|---|---|
| Works in WinSCP / FileZilla, fails in n8n, the file disappears | `Exact size` (or `Auto`) |
| `Attributes N/A for target` / FSTAT not supported | `Exact size` + Size Source `LSTAT` or `Directory Listing` |
| `No such file` at the end, but the data was downloaded | keep *Ignore Errors After Complete* on; use `Exact size` |
| `Could not determine the size` | Size Source `Directory Listing`, or `Auto` to fall back to reading until EOF |
| Slow on big files | `Parallel` (if the server supports FSTAT) or a bigger chunk size |
| Handshake failed / no matching algorithm | set the algorithm lists in the credential (e.g. `diffie-hellman-group14-sha1`, `ssh-rsa`, `aes128-cbc`) |
| Server closes the session after each file | *Reconnect Per Item* |
| Not sure what the server supports | run **Stat** on the file, then a Download with *Debug Log* |

> ⚠️ **On servers that delete on download, every attempt consumes the file.** Store the binary
> right after the download (disk, S3, database…) before any step that can fail, and do **not**
> use *Retry On Fail* blindly on the download node: the retry will find nothing.

## Comparison with the built-in FTP / SFTP node

| | Requests sent | Server deletes on OPEN + no FSTAT | Server deletes on EOF | CLOSE fails after transfer |
|---|---|---|---|---|
| Built-in, default (`sftp.get`) | OPEN, READ… until EOF, CLOSE | ❌ READ past the end → `No such file` | ❌ | ❌ |
| Built-in, concurrent reads (`fastGet`) | LSTAT, OPEN, FSTAT (→ STAT), READ…, CLOSE | ❌ `Attributes N/A for target` | ✅ | ❌ |
| SFTP Plus `Stream` | OPEN, READ… until EOF, CLOSE | ❌ (same as built-in) | ❌ | ✅ |
| SFTP Plus `Parallel` | OPEN, FSTAT (→ STAT), READ…, CLOSE | ❌ | ✅ | ❌ |
| SFTP Plus `Exact size` / `Auto` | LSTAT (or STAT / READDIR), OPEN, READ… exactly `size` bytes, CLOSE | ✅ | ✅ | ✅ |

The SFTP Plus rows come from the test suite (`test/strategies.test.ts`), which runs every
strategy against a mock server that reproduces each behaviour. The built-in rows are inferred
from the requests the built-in node sends (it uses the same ssh2 calls through
`ssh2-sftp-client`) and from the errors observed with real servers.

## Development

Requires Node.js 22+ for development (the n8n tooling needs it). The published package
runs on Node.js 20+.

```bash
npm ci
npm run build        # tsc + bundle ssh2 into dist
npm run lint         # n8n community node rules (self-hosted ruleset)
npm test             # vitest: strategy matrix, node, connection
npm run dev          # n8n with the node loaded, hot reload
```

### Mock SFTP server

`test/mock-server` is an in-memory SFTP server (ssh2 server mode) with configurable behaviours:
`deleteOnOpen`, `deleteOnClose`, `deleteOnEof`, `fstatUnsupported`, `statUnsupported`,
`closeFails`, `shortReads`, `dropAfterBytes`. Once a file is deleted, its open handle still
serves the data, but any READ at the end of the file answers `NO_SUCH_FILE` instead of EOF,
which is how the problem servers behave.

```bash
MOCK_DELETE_ON_OPEN=1 MOCK_FSTAT_UNSUPPORTED=1 npm run mock-server   # port 2222, test/test
```

### Manual test with n8n

```bash
npm ci && npm run build
docker compose -f docker/docker-compose.yml up
```

Opens n8n on <http://localhost:5678> with the package installed, the mock server
(`mock-sftp:2222`, deletes on open + no FSTAT) and a regular server (`sftp-normal:22`,
`atmoz/sftp`), both with `test` / `test`. Import `examples/list-download-save.json`
(List → Download with `Auto` → save to disk) and select the credential.

### Releasing

1. Update `version` in `package.json` and `CHANGELOG.md`, commit and push to `main`.
2. `git tag v0.1.1 && git push origin v0.1.1`
3. `.github/workflows/publish.yml` lints, builds, tests and publishes to npm **with provenance**
   (required by n8n for community nodes since May 2026).

npm authentication: **Trusted Publishing** (no secret: package settings on npmjs.com → Trusted
Publisher → GitHub Actions, workflow `publish.yml`), or an `NPM_TOKEN` repository secret. Trusted
Publishing can only be configured once the package exists on npm, so the first release needs the
token.

## Security

- Passwords, private keys and passphrases are never logged or returned; the debug log only
  records request types, paths, offsets, sizes and timings.
- Set the **host key fingerprint** in the credential to protect against man-in-the-middle attacks.

## License

[MIT](LICENSE)

---

## Español

Nodo SFTP para n8n pensado para servidores **que borran (o mueven) el archivo apenas se
descarga**, como los MFT de bancos, procesadores de pago o proveedores de datos.

**El problema:** con esos servidores, WinSCP, FileZilla o `sftp` funcionan, pero el nodo FTP/SFTP
nativo de n8n falla con `No such file` o `Attributes N/A for target`, y el archivo se pierde. El
nodo nativo lee hasta recibir EOF (pide un READ de más) o depende de `FSTAT` sobre el archivo
abierto, y ambas cosas fallan cuando el servidor ya lo borró.

**La solución:** la estrategia **Exact size (WinSCP-like)**:

1. Obtiene el tamaño por ruta *antes* de abrir: LSTAT, STAT o el listado del directorio.
2. Abre una sola vez.
3. Lee exactamente esa cantidad de bytes, sin pedir nunca EOF.
4. Cierra. Si el cierre falla y ya llegaron todos los bytes, lo ignora.

La estrategia `Auto` (default) la usa siempre que puede.

**Instalación:** *Settings → Community Nodes → Install* → `n8n-nodes-sftp-plus` (solo n8n
self-hosted). El paquete no tiene dependencias de runtime: ssh2 va empaquetado en `dist`.

**Credencial:** se usa la credencial propia **SFTP Plus API**. Las reglas de n8n no permiten que
un nodo comunitario use la credencial SFTP nativa. Se recomienda cargar el fingerprint SHA256 del
host.

### Troubleshooting

| Síntoma | Probar |
|---|---|
| Funciona en WinSCP/FileZilla, falla en n8n y el archivo desaparece | `Exact size` (o `Auto`) |
| `Attributes N/A for target` / FSTAT no soportado | `Exact size` + Size Source `LSTAT` o `Directory Listing` |
| `No such file` al final, pero los datos llegaron | dejar activo *Ignore Errors After Complete* |
| `Could not determine the size` | Size Source `Directory Listing`, o `Auto` |
| Lento con archivos grandes | `Parallel` (si el server soporta FSTAT) |
| Falla el handshake / algoritmos | cargar los algoritmos en la credencial |
| No sé qué soporta el servidor | operación **Stat** + Download con *Debug Log* |

> ⚠️ Con servidores que borran al descargar, **cada intento consume el archivo**. Guardá el
> binario apenas se descarga y no uses *Retry On Fail* a ciegas en el nodo de descarga.
