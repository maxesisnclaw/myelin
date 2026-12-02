# myelin-pz-mind

This is the **soft adaptation layer** for a Project Zomboid survivor driven by the [Myelin](../myelin) kernel.
It is a git repository on purpose: every change the AI makes is a commit, and every commit is pushed to this
remote, so the mind's evolution can be replayed, diffed and rolled back one module at a time.

## Layout

```
lib/            pure helpers shared by every module (geometry, small math)
perception/     raw state → one readable frame (view.js exports `project(raw)`)
reflex/         guard, tactics, motion, idle — fast, stateless reactions
skills/         coroutine skills (`function* run(params, ctx)`) that act one syscall at a time
manifest.json   per-module version, rollback count and purpose
```

## Contract

* Modules are plain JavaScript. No imports, no host APIs, no clocks: a module gets its inputs as
  arguments and returns data.
* `perception/view.js` exports `project(raw)` → `{ summaryText, signals }`.
* Each `reflex/*.js` exports `step(view, raw, mem)` → `{ interrupt?, reason?, action? }`.
* Each `skills/*.js` exports `SKILL_META` and `function* run(params, ctx)`. `ctx.call()` yields a
  syscall, `ctx.emit()` yields a viewer toast, and `ctx.done()` finishes with a summary.
* Shared helpers live in `lib/` and are reached through the `lib` object; nothing is copy-pasted.

## Evolution

A change is accepted only if it passes the kernel's static gates and a full sandbox smoke run. On success
the kernel writes the file, updates `manifest.json`, commits, and hot-swaps the running sandbox. A bad
module can be rolled back alone — other slots and skills are untouched.

This repository contains no machine-specific information: no paths, addresses, identifiers or credentials.
