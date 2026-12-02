# Myelin — a real-time agent kernel

Myelin keeps the part of an agent that must never hesitate separate from the part that keeps learning.
The **hard layer** is typed TypeScript: an environment adapter, a sandbox, a coroutine runner, a git-backed
soft layer and the tool surface a writing model drives. The **soft layer** is plain JavaScript living in its
own repository: perception, reflexes and skills that the agent rewrites while it runs.

```
                 raw state                      view                syscalls
 environment ──► adapter ──► sandbox ──► perception ──► reflex ──► adapter ──► environment
                                │                        │
                                └── skills/*.js ─────────┘        (one generator step at a time)
                                ▲
                     mind repository (git) ◄── L2 tools: propose / revert / inspect / run
```

## Why this shape

* **The adapter is dumb on purpose.** It reports what the world contains and forwards atomic primitives.
  Every tactic, preference and heuristic lives in the soft layer, where it can be changed without a restart.
* **The soft layer is a git repository.** Each accepted change is a commit with a real sha, a message and a
  manifest entry. A module can be rolled back alone; its neighbours are never dragged along.
* **Skills are generators.** `yield` a syscall, receive its result, continue. Between two steps the guard
  reflex gets a veto, so a plan can never spend a life to finish a step.
* **The budget is physical.** Every perception, reflex and generator step runs in a `node:vm` context with a
  hard 5 ms timeout, a JSON-only boundary, no code generation and no host objects.

## Two gates, both from real failures

1. **Escape and budget.** `require / import / process / eval / Function / globalThis / fetch / Proxy / Reflect /
   Date / Promise / async / await / setTimeout / while(true) / for(;;)` are refused, `Math` is frozen without
   `random`, and anything slower than 5 ms is killed.
2. **Anti-obfuscation floor.** A line over 300 characters after comments are removed, more than six
   semicolons on one line, a named function shorter than three characters, or a batch of 1–2 letter
   variables (≥ 10 names and > 35 % of identifiers, with common loop and vector names exempt) is refused.

There is deliberately **no line-count or byte-size limit**: modules grow with the environment's complexity
and share helpers through `lib/*.js`.

## Two loops, one repository

The **fast loop** (`src/core/runtime-loop.ts`) runs at 4 Hz: read the world, project it, then evaluate
`guard → tactics → motion → idle`, or advance a running coroutine exactly one `yield`. A guard answer with
`interrupt: true` abandons the coroutine on the spot, performs its action and wakes the slow loop.

Failures are contained per slot. Three consecutive faults in `perception/view.js` or one reflex file roll back
that one file (`revertFile`) and nothing else — the other slots, the running skills and the world keep going.

**L2** (`src/core/brain.ts`) is an OpenAI-compatible streaming chat loop with the six soft-layer tools plus
`set_focus`. One turn can chain `inspect_raw → read_mind → propose_module → run_skill` without a restart; the
system prompt is the adapter's own primitive manual plus the soft-layer contract, and nothing else. Above a
soft context ceiling the oldest messages fold into one summary line.

## Layout

| Path | Role |
| --- | --- |
| `src/core/adapter.ts` | environment-agnostic `EnvironmentAdapter`, `RawSnapshot`, `SyscallSpec`, the primitive manual, HUD commit event |
| `src/core/sandbox.ts` | static gates, vm loader for `lib/`, `perception/`, `reflex/`, `skills/`, 5 ms entry points |
| `src/core/stepper.ts` | parameterized coroutine runner; guard check before every syscall, plus a one-step-at-a-time driver |
| `src/core/mind-repo.ts` | git-backed mind: propose, commit, push, revert one module, recent history, commit listeners |
| `src/core/inspect-raw.ts` | L2 drill-down into raw state by path and range, with truncation |
| `src/core/brain-tools.ts` | the six tools handed to a writing model |
| `src/core/brain.ts` | L2: streaming chat loop, tool rounds, focus, usage/cache accounting, context folding |
| `src/core/runtime-loop.ts` | the 4 Hz loop, per-module fault isolation and rollback, the stream snapshot and events |
| `src/hud/server.ts` | HTTP + SSE shell: `/overlay`, `/standby`, `/events`, `/status`, `POST /directive` (127.0.0.1:18999) |
| `public/` | the transparent 1920×1080 overlay, the standby page, their CSS and the pure render functions |
| `src/adapters/pz/pz-adapter.ts` | a thin Project Zomboid bridge adapter (observations + atomic primitives + landmarks) |
| `src/adapters/pz/pz-world-spec.ts` | the PZ primitive manual: raw state, the 15 syscalls, engine facts — no tactics |
| `src/adapters/pz/pz-landmarks.ts` | pure `objects.lua` parsing, zone clustering and nearby landmarks |
| `src/main.ts` | CLI entry: `MYELIN_*` env → adapter, mind, brain, loop, generations, HUD, OBS, Livehime, danmaku |
| `src/stream/generation-cycle.ts` | `data/generations.json`, the death record, the L2 review, the 30 s standby, the next save |
| `src/stream/obs-controller.ts` | obs-websocket v5: the scene rule, browser-source URLs, refresh, a real frame |
| `src/stream/livehime-ipc.ts` | Livehime's pipe (role mutex, frame codec) and the RTMP push that recovers itself |
| `src/stream/bilibili-danmaku.ts` | WBI signing, the danmaku socket, and the inbox that guards L2 |
| `src/stream/token-cost.ts` | one JSON line per model call; the last 24 h priced in the display currency |
| `src/stream/maintainer-ping.ts` | the `pz-agent:ping` doorbell: three early deaths or three unrecovered faults |
| `scripts/verify-pz-live.ts` | read-only live check: raw snapshot → perception → reflexes, no syscalls |

## Soft-layer contract

* `perception/view.js` — `export function project(raw)` → `{ summaryText, signals }`
* `reflex/*.js` — `export function step(view, raw, mem)` → `{ interrupt?, reason?, action? }`
* `skills/*.js` — `export const SKILL_META = { name, description, params }` and `function* run(params, ctx)`
  with `ctx.call(name, params)`, `ctx.emit(text, kind)`, `ctx.done(summary)`, `ctx.raw()`, `ctx.view()`
* `lib/*.js` — pure helpers, loaded in filename order and exposed as `lib`

## Generations and the stream sidecar

The world outlives every character. `data/generations.json` is the whole of that memory and it starts at
`{ version: 1, generation: 1, runs: [], lastDeath: null }` — one install's lives never leak into another's.
A death is frozen into the ledger first (duration, day, kills, cause), then L2 gets the last 60 seconds of
telemetry and the module list for one review turn — it may commit what it learned into the mind repository
— then the stream cuts to the standby card for 30 seconds while the character leaves the world; the new save
`myelin-pz-gen-<n>` is created, the head is emptied and the next life starts.

The sidecar reads the world, never the loop: OBS follows `inGame / playerDead / countdown` and may only show
the game scene when a live character stands in a loaded world; Livehime hands over the RTMP endpoint and the
push is re-established if it drops; Bilibili danmaku feeds L2 (a host `!order` is a directive, the audience
is a suggestion) and the reply L2 writes in `set_focus.danmaku_reply` becomes the card on the stream; the
AI panel's top bar is the real 24 h spend in the owner's currency.

## Commands

```sh
bun install
bunx tsc --noEmit
bun test
bun run scripts/verify-pz-live.ts --mind ../myelin-pz-mind
bun run src/main.ts --check     # build everything, print the wiring, touch nothing
bun run src/main.ts             # the real thing: adapter, 4 Hz loop, L2, HUD on 127.0.0.1:18999
```

Everything the entry point needs is a `MYELIN_*` environment variable (or a `.env`): `MYELIN_BRIDGE_URL`,
`MYELIN_OBJECTS_LUA`, `MYELIN_LLM_BASE_URL` / `MYELIN_LLM_API_KEY` / `MYELIN_LLM_MODEL` / `MYELIN_LLM_MAX_TOKENS`,
`MYELIN_MIND_DIR`, `MYELIN_DEPLOY_KEY_PATH`, `MYELIN_AUTO_PUSH`, `MYELIN_REPO_DISPLAY`, `MYELIN_HUD_PORT` /
`MYELIN_HUD_HOST` / `MYELIN_HUD_TOKEN`, `MYELIN_TICK_MS`, `MYELIN_BRAIN_INTERVAL_MS`.

## Stream shell

| Route | What it is |
| --- | --- |
| `GET /overlay` | the transparent 1920×1080 layer for an OBS browser source (`?preview=commit` draws the commit card for a screenshot) |
| `GET /standby` | the centred card shown while the runtime restarts |
| `GET /events` | SSE: `snapshot` 4×/s, plus `commitEvent`, `actionToast`, `macroGoal`, `danmaku` as they happen |
| `GET /status` | read-only JSON: recent commits, module health and timing, token totals, active skill |
| `POST /directive` | `{ "text": "…" }` — one human instruction for L2 |

---

## 中文说明

Myelin 把「一秒内必须反应」的部分和「持续自我改写」的部分分开。硬层是严格类型的 TypeScript：环境 Adapter、
沙盒、协程运行器、基于 Git 的软层引擎，以及交给写作模型的工具面。软层是独立仓库里的纯 JavaScript：
perception、reflex、skills，AI 在运行中直接改写它们，过门禁即真实提交并热切换。

设计要点：Adapter 只做原始观测和原子原语，不含玩法策略；软层每次变更都是一个可回滚的真实 commit，
单文件回滚不牵连其他模块；技能是生成器，每次 `yield` 一个系统调用，执行前先过 4Hz 安全护栏，护栏可立即抢占；
每个入口都有 5ms 物理预算和 JSON 隔离，禁词与防混淆底线只保留有真实故障支撑的两道，不设人为行数上限。
