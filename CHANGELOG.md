# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-16

### Added

- **SFTP Plus** node with resource *File* and operations Download, Upload, List, Stat, Delete and
  Rename / Move.
- Download read strategies: `auto`, `exactSize` (WinSCP-like: size by path before opening, exact
  reads, never asks for EOF), `parallel` (ssh2 fastGet) and `stream` (read until EOF).
- Size sources: `auto` (lstat → stat → directory listing → fstat), `lstat`, `stat`, `listing`,
  `fstat`.
- Robustness options: verify size, on size mismatch (error / warn), ignore errors after a complete
  download, after-download action (delete / move with `{name}`, `{date}`, `{datetime}` tokens),
  read concurrency, chunk size, per-request timeout, reconnect per item.
- Protocol debug log (`_debug`) and errors that name the failing step, SFTP status and a
  suggestion.
- **SFTP Plus API** credential: password, private key, private key + passphrase,
  keyboard-interactive, host key fingerprint check, algorithm lists, timeouts and keepalive.
- In-memory mock SFTP server with configurable behaviours and a test matrix for every strategy.
- docker-compose environment (n8n + mock server + atmoz/sftp) and an example workflow.

[Unreleased]: https://github.com/hernanjh/nodes-sftp-plus/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/hernanjh/nodes-sftp-plus/releases/tag/v0.1.0
