# Agent instructions

- `bun run verify` is the gate. `CONTRIBUTING.md` says what it runs and how to set up a checkout.
- Domain terms are defined in `docs/architecture.md`. Use its names in code, tests and docs.
- `schema.json`, `config.example.toml` and the generated sections of `docs/configuration.md` are written by `scripts/generate-config-docs.ts`. Change the grammar and run `bun run docs`; never edit the output.
