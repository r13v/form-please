/**
 * This oracle owns form persistence: what the adapter stores after edits,
 * autosave, `flush`, `clear`, `start`, and `restore`, what `restore` returns
 * and which values it leaves, and the persistence phase and save status. It
 * owns `src/persistence/persistence.ts`.
 *
 * ```ts
 * restore()  // stored draft → "applied"; the draft becomes the live input
 * restore()  // an edit while load() is pending → "conflict"; the edit stays, storage is untouched
 * restore()  // middleware changes the draft → "transformed"; the changed input is saved at once
 * edit; wait 500 ms                 // the edit is saved
 * clear(); wait 500 ms              // storage stays empty until the next edit
 * ```
 *
 * The stored draft has an older `version`, and `migrate` sets `t` to "m".
 * After `restore()`, what does the adapter hold? The migrated input in the
 * current version: "A successful migration is immediately rewritten in the
 * current envelope".
 *
 * For every step, the restore result and the live values, the stored draft
 * and the number of adapter saves, and the phase and save status equal those
 * of a reference persistence built
 * from docs-site/src/pages/persistence.mdx: § Configure and restore (the
 * results), § Resolve a restore conflict, § Observe and control saves
 * (trailing autosave, `flush`, `clear`, failed saves, "If input changes
 * during a save, the latest input is saved afterward"), and § Version and
 * encode drafts (migration rewrite).
 *
 * The model is the stored draft, the last saved input, the live values, the
 * phase, and whether a save timer exists; it never calls production. The
 * histories generate the initial stored draft (none, current, older version,
 * or corrupt) and up to seven steps: managed and raw edits, restore (with a
 * middleware policy, an edit during load, or a load failure), start, wait for
 * the save delay, flush, and clear, each adapter write optionally failing
 * or meeting an edit while it is pending.
 * The driver mounts `kit.useForm` with fake timers and reads the adapter.
 *
 * Limits: `usePersistence` mounting and unmounting (the usePersistence
 * oracle owns them), concurrent operations
 * and the transient "restoring" and "saving" states (each step settles
 * first), codecs, `onError`, several forms on one key,
 * and RHF metadata after a restore are not generated.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec"
import {
	differs,
	type Observation,
	oracleProperty,
	pass,
	type Verdict,
} from "@tanstack/oracles"
import { act, cleanup, render } from "@testing-library/react"
import fc from "fast-check"
import { vi } from "vitest"

import { createFormKit } from "../create-form-kit.js"
import { createDefaultSlots } from "../default-slots/index.js"
import { createNativeControls } from "../native-controls/index.js"
import type { FormMiddleware } from "../value-middleware.js"
import {
	decodePersistenceEnvelope,
	encodePersistenceEnvelope,
	type JsonValue,
} from "./encoding.js"
import { createPersistenceMiddleware } from "./persistence.js"

// ---------------------------------------------------------------------------
// Histories.

type Lit = "" | "a" | "b"
type Values = { name: string; t: string }
type Mw = "pass" | "cancel" | "transform"
type Initial =
	| { kind: "none" }
	| { kind: "current" | "old"; values: Values }
	| { kind: "corrupt" }
type Step =
	| { kind: "edit"; via: "update" | "raw"; key: "name" | "t"; value: Lit }
	| { kind: "restore"; mw: Mw; edit: Lit | null; fail: boolean }
	| { kind: "start" }
	| { kind: "wait" | "flush" | "clear"; fail: boolean; during: Lit | null }
type History = { initial: Initial; steps: Step[] }

const INITIAL: Values = { name: "a", t: "" }
const SAVE_DELAY = 500
const lit = fc.constantFrom<Lit>("", "a", "b")
const valuesArb: fc.Arbitrary<Values> = fc.record({ name: lit, t: lit })
const fail = fc.constantFrom(false, false, false, true)
/** An edit of name while the adapter write is pending. */
const during = fc.option(lit, { nil: null, freq: 4 })
const initialArb: fc.Arbitrary<Initial> = fc.oneof(
	fc.record({ kind: fc.constant("none" as const) }),
	{
		arbitrary: fc.record({
			kind: fc.constantFrom<"current" | "old">("current", "old"),
			values: valuesArb,
		}),
		weight: 3,
	},
	fc.record({ kind: fc.constant("corrupt" as const) }),
)
const stepArb: fc.Arbitrary<Step> = fc.oneof(
	{
		arbitrary: fc.record({
			kind: fc.constant("edit" as const),
			via: fc.constantFrom<"update" | "raw">("update", "raw"),
			key: fc.constantFrom<"name" | "t">("name", "t"),
			value: lit,
		}),
		weight: 4,
	},
	{
		arbitrary: fc.record({
			kind: fc.constant("restore" as const),
			mw: fc.constantFrom<Mw>("pass", "pass", "cancel", "transform"),
			edit: fc.option(lit, { nil: null, freq: 4 }),
			fail,
		}),
		weight: 2,
	},
	fc.record({ kind: fc.constant("start" as const) }),
	{
		arbitrary: fc.record({ kind: fc.constant("wait" as const), fail, during }),
		weight: 2,
	},
	fc.record({ kind: fc.constant("flush" as const), fail, during }),
	fc.record({ kind: fc.constant("clear" as const), fail, during }),
)
const histories: fc.Arbitrary<History> = fc.record({
	initial: initialArb,
	steps: fc.array(stepArb, { minLength: 1, maxLength: 7 }),
})

// ---------------------------------------------------------------------------
// Model.

type Stored = null | "corrupt" | { version: number; values: Values }
/** "restoring" is never observed: each step settles first. */
type Phase = "idle" | "restoring" | "active" | "conflict" | "failed"
type StepResult = {
	result: string | null
	values: Values
	stored: Stored
	/** The number of adapter save calls so far. */
	writes: number
	phase: Phase
	save: string
}
type Expected = { steps: StepResult[]; states: string[] }

const same = (a: Values, b: Values) => a.name === b.name && a.t === b.t
const migrate = (v: Values): Values => ({ ...v, t: "m" })

function model(history: History): Expected {
	const states = new Set<string>()
	const initial = history.initial
	let stored: Stored = null
	if (initial.kind === "corrupt") stored = "corrupt"
	if (initial.kind === "current" || initial.kind === "old") {
		stored = {
			version: initial.kind === "old" ? 0 : 1,
			values: { ...initial.values },
		}
	}
	let live = { ...INITIAL }
	let phase: Phase = "idle"
	let save = "idle"
	/** A save timer is pending. */
	let timer = false
	/** The input of the last successful write or applied restore. */
	let saved: Values | undefined
	let writes = 0
	let restored: string | undefined
	let activation: "none" | "restore" | "start" = "none"

	/** An edit that lands while an adapter write is pending. */
	const editDuring = (during: Lit | null): boolean => {
		if (during === null || live.name === during) return false
		live = { ...live, name: during }
		states.add("edit-during-write")
		if (phase !== "active") return false
		// The edit schedules the next save, which owns the status.
		timer = true
		save = "scheduled"
		return true
	}
	const write = (
		failing: boolean,
		force: boolean,
		during: Lit | null = null,
	): boolean => {
		timer = false
		if (!force && saved !== undefined && same(live, saved)) {
			states.add("save-skipped")
			save = "idle"
			return true
		}
		writes++
		const values = { ...live }
		const rescheduled = editDuring(during)
		if (failing) {
			if (!rescheduled) save = "failed save"
			return false
		}
		stored = { version: 1, values }
		saved = values
		if (!rescheduled) save = "idle"
		return true
	}
	const edit = (key: "name" | "t", value: string) => {
		if (live[key] === value) return
		live = { ...live, [key]: value }
		if (phase === "active") {
			timer = true
			save = "scheduled"
		} else states.add("edit-inactive")
	}

	const steps = history.steps.map((step): StepResult => {
		let result: string | null = null
		switch (step.kind) {
			case "edit":
				edit(step.key, step.value)
				result = "done"
				break
			case "start":
				if (phase === "active") {
					result = "done"
					break
				}
				states.add(`start-${phase}`)
				activation = "start"
				restored = undefined
				if (phase === "conflict" || phase === "failed") {
					phase = "active"
					write(false, true)
				} else {
					// A normal start does not write the unchanged default values;
					// edits made before it save after the usual delay.
					phase = "active"
					if (same(live, INITIAL)) save = "idle"
					else {
						states.add("start-with-edits")
						timer = true
						save = "scheduled"
					}
				}
				result = "done"
				break
			case "wait":
				if (timer) {
					states.add(step.fail ? "autosave-failed" : "autosave")
					write(step.fail, false, step.during)
				}
				result = "done"
				break
			case "flush":
				if (phase !== "active") {
					result = "FP527"
					break
				}
				states.add(step.fail ? "flush-failed" : "flush")
				result = write(step.fail, true, step.during) ? "done" : "error"
				break
			case "clear": {
				timer = false
				if (phase === "failed") phase = "idle"
				const rescheduled = editDuring(step.during)
				if (step.fail) {
					states.add("clear-failed")
					if (!rescheduled) save = "failed clear"
					result = "error"
					break
				}
				if (stored !== null) states.add("cleared")
				stored = null
				saved = undefined
				if (!rescheduled) save = "idle"
				result = "done"
				break
			}
			case "restore": {
				if (phase === "active") {
					states.add("restore-again")
					result = activation === "restore" ? (restored as string) : "FP524"
					break
				}
				if (phase === "conflict") {
					result = "conflict"
					break
				}
				timer = false
				save = "idle"
				// The edit lands while load() is pending, before its result.
				const conflict = step.edit !== null && live.name !== step.edit
				if (step.edit !== null) live = { ...live, name: step.edit }
				if (step.fail) {
					states.add("load-failed")
					phase = "failed"
					result = "error"
					break
				}
				if (conflict) {
					states.add("conflict")
					phase = "conflict"
					activation = "none"
					result = "conflict"
					break
				}
				if (stored === null) {
					states.add("empty")
					phase = "active"
					activation = "restore"
					restored = "empty"
					result = "empty"
					break
				}
				if (stored === "corrupt") {
					states.add("corrupt")
					phase = "failed"
					result = "FP507"
					break
				}
				const migrated = stored.version !== 1
				const target = migrated ? migrate(stored.values) : stored.values
				if (step.mw === "cancel") {
					states.add(migrated ? "cancelled-migration" : "restore-cancelled")
					phase = "idle"
					activation = "none"
					result = "cancelled"
					break
				}
				live = step.mw === "transform" ? { ...target, t: "T" } : { ...target }
				const outcome = same(live, target) ? "applied" : "transformed"
				states.add(`restore-${outcome}`)
				if (migrated) states.add("migrated")
				phase = "active"
				activation = "restore"
				restored = outcome
				saved = { ...live }
				// A migrated or transformed draft is rewritten at once.
				if (migrated || outcome === "transformed") write(false, true)
				result = outcome
				break
			}
		}
		return {
			result,
			values: { ...live },
			stored:
				stored === null || stored === "corrupt"
					? stored
					: { version: stored.version, values: { ...stored.values } },
			writes,
			phase,
			save: phase === "failed" ? "idle" : save,
		}
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Driver.

const passThrough: StandardSchemaV1<Values> = {
	"~standard": {
		version: 1,
		vendor: "persistence",
		validate: (value) => ({ value: value as Values }),
	},
}
const kit = createFormKit({
	controls: createNativeControls(),
	slots: createDefaultSlots(),
})
const errorCode = (caught: unknown) =>
	/\[(FP\d+)\]/.exec(String(caught))?.[1] ?? "error"

async function readStored(value: JsonValue | undefined): Promise<Stored> {
	if (value === undefined) return null
	if (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		(value as { corrupt?: unknown }).corrupt === true
	) {
		return "corrupt"
	}
	const envelope = value as { version: number }
	const { value: decoded } = await decodePersistenceEnvelope(value, {
		version: envelope.version,
		codecs: [],
	})
	const v = decoded as Values
	return { version: envelope.version, values: { name: v.name, t: v.t } }
}

async function driver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const storage: {
		value: JsonValue | undefined
		failNext: boolean
		onLoad: (() => void) | undefined
		onWrite: (() => void) | undefined
		writes: number
	} = {
		value: undefined,
		failNext: false,
		onLoad: undefined,
		onWrite: undefined,
		writes: 0,
	}
	const consumeFailure = () => {
		const failing = storage.failNext
		storage.failNext = false
		if (failing) throw new Error("adapter failure")
	}
	const initial = history.initial
	if (initial.kind === "corrupt") storage.value = { corrupt: true }
	if (initial.kind === "current" || initial.kind === "old") {
		storage.value = await encodePersistenceEnvelope(initial.values, {
			version: initial.kind === "old" ? 0 : 1,
			codecs: [],
		})
	}
	const policy = { mw: "pass" as Mw }
	const restorePolicy: FormMiddleware<Values> =
		() => (next) => (transaction) => {
			if (transaction.source.type !== "persistence") {
				return next(transaction.patches)
			}
			if (policy.mw === "cancel") return "cancelled"
			if (policy.mw === "pass") return next(transaction.patches)
			return next([
				...transaction.patches,
				{ op: "replace", path: ["t"], value: "T" },
			])
		}
	const feature = createPersistenceMiddleware({
		adapter: {
			load: async () => {
				await Promise.resolve()
				storage.onLoad?.()
				consumeFailure()
				return storage.value
			},
			save: async (_key, value) => {
				storage.writes++
				await Promise.resolve()
				storage.onWrite?.()
				consumeFailure()
				storage.value = value
			},
			remove: async () => {
				await Promise.resolve()
				storage.onWrite?.()
				consumeFailure()
				storage.value = undefined
			},
		},
		key: "draft",
		version: 1,
		migrate: (value) => ({ ...(value as Values), t: "m" }),
		saveDelay: SAVE_DELAY,
	})
	const definition = kit.defineForm(
		passThrough,
		(ui) => [
			ui.field("name", { control: "text", label: "name" }),
			ui.field("t", { control: "text", label: "t" }),
		],
		{ middleware: [feature, restorePolicy] },
	)
	const forms: ReturnType<typeof useDraftForm>[] = []
	function useDraftForm() {
		return kit.useForm(definition, { defaultValues: { ...INITIAL } })
	}
	function View() {
		forms[0] = useDraftForm()
		return null
	}
	const form = () => forms[0] as ReturnType<typeof useDraftForm>
	const edit = (via: "update" | "raw", key: "name" | "t", value: string) => {
		if (via === "raw") form().api.setValue(key, value)
		else
			form().update((draft) => {
				draft[key] = value
			})
	}
	const settle = async () => {
		for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0)
	}
	// The finally block restores real timers.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	try {
		render(<View />)
		const handle = feature.handle(form())
		for (const [index, step] of history.steps.entries()) {
			let result: string | null = null
			await act(async () => {
				const during = "during" in step ? step.during : null
				// One edit while the first adapter write of this step is pending.
				storage.onWrite =
					during === null
						? undefined
						: () => {
								storage.onWrite = undefined
								edit("update", "name", during)
							}
				try {
					switch (step.kind) {
						case "edit":
							edit(step.via, step.key, step.value)
							result = "done"
							break
						case "start":
							handle.start()
							result = "done"
							break
						case "wait":
							storage.failNext = step.fail
							await vi.advanceTimersByTimeAsync(SAVE_DELAY + 1)
							storage.failNext = false
							result = "done"
							break
						case "flush":
							storage.failNext = step.fail
							await handle.flush()
							result = "done"
							break
						case "clear":
							storage.failNext = step.fail
							await handle.clear()
							result = "done"
							break
						case "restore": {
							policy.mw = step.mw
							storage.failNext = step.fail
							const during = step.edit
							storage.onLoad =
								during === null
									? undefined
									: () => edit("update", "name", during)
							// A handler from the start: the load settles in settle().
							const promise = handle.restore().then(
								(r) => r as string,
								(caught: unknown) => errorCode(caught),
							)
							await settle()
							result = await promise
							break
						}
					}
				} catch (caught) {
					result = errorCode(caught)
				}
				storage.failNext = false
				storage.onLoad = undefined
				storage.onWrite = undefined
				policy.mw = "pass"
				await settle()
			})
			let observed: StepResult | { crash: string }
			try {
				const snapshot = handle.getSnapshot()
				const values = form().api.getValues()
				observed = {
					result,
					values: { name: values.name, t: values.t },
					stored: await readStored(storage.value),
					writes: storage.writes,
					phase: snapshot.phase,
					save:
						snapshot.save.status === "failed"
							? `failed ${snapshot.save.operation}`
							: snapshot.save.status,
				} satisfies StepResult
			} catch (caught) {
				// A broken snapshot is an observation, not a crash.
				observed = { crash: String(caught) }
			}
			observe(`step ${index}`, observed)
		}
	} finally {
		cleanup()
		vi.useRealTimers()
	}
}

// ---------------------------------------------------------------------------
// Checks.

type Facet = (actual: StepResult, owed: StepResult) => [unknown, unknown]

function checkFacet(law: string, facet: Facet) {
	return (
		history: History,
		observations: ReadonlyArray<Observation>,
		expected: Expected,
	): Verdict => {
		for (const index of history.steps.keys()) {
			const checkpoint = `step ${index}`
			const owed = expected.steps[index] as StepResult
			const actual = observations.find((o) => o.checkpoint === checkpoint)
				?.value as StepResult | undefined
			if (actual === undefined) {
				return differs(checkpoint, law, "no observation", owed) ?? pass
			}
			const [a, b] = facet(actual, owed)
			const verdict = differs(checkpoint, law, a, b)
			if (verdict !== undefined) return verdict
		}
		return pass
	}
}

const LAWS = {
	storage: "the adapter holds the documented draft after every step",
	restore:
		"restore returns the documented result and leaves the documented values",
	status: "the phase and save status follow the documented lifecycle",
} as const

const corruptStep =
	(index: number, change: (r: StepResult) => StepResult) =>
	(trace: ReadonlyArray<Observation>) =>
		trace.map((o) =>
			o.checkpoint === `step ${index}`
				? { ...o, value: change(o.value as StepResult) }
				: o,
		)

// ---------------------------------------------------------------------------
// Constructed histories.

const draft = (name: Lit, t: Lit): Values => ({ name, t })
const restore = (
	mw: Mw = "pass",
	edit: Lit | null = null,
	failing = false,
): Step => ({
	kind: "restore",
	mw,
	edit,
	fail: failing,
})
const editName = (value: Lit, via: "update" | "raw" = "update"): Step => ({
	kind: "edit",
	via,
	key: "name",
	value,
})
const built =
	(initial: Initial, steps: Step[]) =>
	(base: History): History => ({
		initial,
		steps: [...steps, ...base.steps].slice(0, 7),
	})

const constructed = [
	{
		name: "restore, edit, autosave, and clear",
		enters: ["restore-applied", "autosave", "cleared"],
		build: built({ kind: "current", values: draft("b", "a") }, [
			restore(),
			editName(""),
			{ kind: "wait", fail: false, during: null },
			{ kind: "clear", fail: false, during: null },
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "an edit while load is pending, then start",
		enters: ["conflict", "start-conflict"],
		build: built({ kind: "current", values: draft("b", "b") }, [
			restore("pass", "b"),
			restore(),
			{ kind: "start" },
		]),
	},
	{
		name: "a migrated and transformed restore",
		enters: ["migrated", "restore-transformed"],
		build: built({ kind: "old", values: draft("b", "a") }, [
			restore("transform"),
			{ kind: "edit", via: "raw", key: "t", value: "b" },
			{ kind: "flush", fail: false, during: null },
		]),
	},
	{
		name: "failures of load, autosave, flush, and clear",
		enters: [
			"load-failed",
			"autosave-failed",
			"flush-failed",
			"clear-failed",
			"start-failed",
		],
		build: built({ kind: "none" }, [
			restore("pass", null, true),
			{ kind: "start" },
			editName("b", "raw"),
			{ kind: "wait", fail: true, during: null },
			{ kind: "flush", fail: true, during: null },
			{ kind: "clear", fail: true, during: null },
			{ kind: "flush", fail: false, during: null },
		]),
	},
	{
		name: "edits while a save and a clear are pending",
		enters: ["edit-during-write", "autosave", "cleared"],
		build: built({ kind: "none" }, [
			restore(),
			editName("b"),
			{ kind: "wait", fail: false, during: "" },
			{ kind: "wait", fail: false, during: null },
			{ kind: "clear", fail: false, during: "a" },
			{ kind: "flush", fail: true, during: "b" },
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "a cancelled restore of an older draft",
		enters: ["cancelled-migration", "save-skipped"],
		build: built({ kind: "old", values: draft("b", "a") }, [
			restore("cancel"),
			restore(),
			editName(""),
			editName("b"),
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "an edit undone before autosave",
		enters: ["restore-applied", "save-skipped"],
		build: built({ kind: "current", values: draft("b", "a") }, [
			restore(),
			editName(""),
			editName("b"),
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "a failed flush cancels the pending autosave",
		enters: ["flush-failed", "empty"],
		build: built({ kind: "none" }, [
			restore(),
			editName("b"),
			{ kind: "flush", fail: true, during: null },
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "edits after a cancelled restore, then start",
		enters: ["restore-cancelled", "start-with-edits", "autosave"],
		build: built({ kind: "current", values: draft("b", "b") }, [
			restore("cancel"),
			editName(""),
			{ kind: "start" },
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "a corrupt draft, cleared",
		enters: ["corrupt", "empty"],
		build: built({ kind: "corrupt" }, [
			restore(),
			{ kind: "clear", fail: false, during: null },
			restore(),
		]),
	},
	{
		name: "a cancelled restore, then an applied one",
		enters: ["restore-cancelled", "restore-applied"],
		build: built({ kind: "current", values: draft("b", "b") }, [
			restore("cancel"),
			restore(),
		]),
	},
	{
		name: "an empty restore and a second restore",
		enters: ["empty", "restore-again"],
		build: built({ kind: "none" }, [
			restore(),
			editName("b"),
			restore(),
			{ kind: "wait", fail: false, during: null },
		]),
	},
	{
		name: "start without restore",
		enters: ["start-idle", "flush"],
		build: built({ kind: "current", values: draft("b", "b") }, [
			{ kind: "start" },
			{ kind: "flush", fail: false, during: null },
			restore(),
		]),
	},
]

const STATES = [
	"restore-applied",
	"restore-transformed",
	"restore-cancelled",
	"restore-again",
	"migrated",
	"empty",
	"corrupt",
	"conflict",
	"load-failed",
	"autosave",
	"autosave-failed",
	"flush",
	"flush-failed",
	"cleared",
	"clear-failed",
	"start-idle",
	"start-conflict",
	"start-failed",
	"edit-inactive",
	"edit-during-write",
	"cancelled-migration",
	"save-skipped",
	"start-with-edits",
]
const AUTHORITY = "docs-site/src/pages/persistence.mdx"
const LIMITS =
	"usePersistence mounting (the usePersistence oracle owns it), concurrent operations, codecs, onError, several forms on one key, and RHF metadata after a restore are not generated."

function property(
	key: keyof typeof LAWS,
	statement: string,
	states: string[],
	facet: Facet,
	calibration: {
		history: string
		step: number
		change: (r: StepResult) => StepResult
	},
) {
	oracleProperty({
		id: `persistence/${key}`,
		law: { statement, authority: AUTHORITY, limits: LIMITS },
		owns: ["src/persistence/persistence.ts"],
		histories: {
			arbitrary: histories,
			runs: 40,
			fixedSeeds: [20261209],
			states,
			measured: STATES.filter((s) => !states.includes(s)),
			constructed: constructed.map((c) => ({
				...c,
				enters: c.enters.filter((state) => states.includes(state)),
			})),
			bases: 2,
		},
		resolve: (history: History) => history,
		model,
		reached: (_history, _trace, expected) => expected.states,
		driver,
		check: checkFacet(LAWS[key], facet),
		calibrations: [
			{
				name: `${key} rejects a corrupted step`,
				law: LAWS[key],
				history: { constructed: calibration.history },
				corrupt: corruptStep(calibration.step, calibration.change),
			},
		],
	})
}

property(
	"storage",
	"After every step, the adapter holds the documented draft after the documented number of saves: an active edit is saved after the trailing delay, flush saves the current input, clear removes the draft until the next edit, a migrated or transformed restore is rewritten at once in the current version, an autosave whose input equals the last saved input writes nothing, an edit during a pending write is saved by the next autosave, a conflict or a failed write leaves storage unchanged, a start after a conflict or failure saves the current input, and a normal start saves edits made before it after the usual delay but never the unchanged default values.",
	[
		"autosave",
		"cleared",
		"migrated",
		"restore-transformed",
		"conflict",
		"start-conflict",
		"autosave-failed",
		"edit-during-write",
		"cancelled-migration",
		"save-skipped",
		"start-with-edits",
	],
	(actual, owed) => [
		{ stored: actual.stored, writes: actual.writes },
		{ stored: owed.stored, writes: owed.writes },
	],
	{
		history: "restore, edit, autosave, and clear",
		step: 3,
		change: (r) => ({ ...r, stored: { version: 1, values: r.values } }),
	},
)

property(
	"restore",
	"Every step returns the documented result and leaves the documented live values: restore is applied, empty, cancelled, transformed, a conflict that keeps the local edit, or a failure; a second restore after a restore returns the first result.",
	[
		"restore-applied",
		"restore-transformed",
		"restore-cancelled",
		"empty",
		"conflict",
		"corrupt",
		"load-failed",
		"restore-again",
	],
	(actual, owed) => [
		{ result: actual.result, values: actual.values },
		{ result: owed.result, values: owed.values },
	],
	{
		history: "an edit while load is pending, then start",
		step: 0,
		change: (r) => ({ ...r, result: "applied" }),
	},
)

property(
	"status",
	"After every step, the phase and save status are the documented ones: a scheduled save after an active edit, idle after a save, failed with its operation after a failed save or clear, and the failed, conflict, idle, or active phase after a restore.",
	[
		"autosave-failed",
		"flush-failed",
		"clear-failed",
		"load-failed",
		"conflict",
		"start-idle",
		"start-failed",
		"edit-during-write",
		"start-with-edits",
	],
	(actual, owed) => [
		{ phase: actual.phase, save: actual.save },
		{ phase: owed.phase, save: owed.save },
	],
	{
		history: "failures of load, autosave, flush, and clear",
		step: 3,
		change: (r) => ({ ...r, save: "idle" }),
	},
)
