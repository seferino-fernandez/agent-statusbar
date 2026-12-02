// Bun puts stdout and stderr in non-blocking mode the first time a script reads `process.stdout`
// or `process.stderr`, and gives a script no `_handle.setBlocking` to undo it. A native writer such
// as oxlint's report printer then gets a short write once a pipe is full, and the rest of its
// output is lost. Bun sets each descriptor it hands a spawned child back to blocking and leaves it
// so, which Bun does not document; handing both descriptors to a child that does nothing undoes
// the non-blocking mode. test/tooling/blockingStdio.test.ts fails if that behaviour goes away.
// The lint scripts load this module through `BUN_OPTIONS`, so it runs in the Bun that
// `bun --bun oxlint` starts for oxlint's bin and, since `BUN_OPTIONS` is inherited, in the Bun
// that runs the tsgolint launcher oxlint starts for its type-aware rules.
Bun.spawnSync(["true"], { stdio: ["ignore", process.stdout.fd, process.stderr.fd] });
