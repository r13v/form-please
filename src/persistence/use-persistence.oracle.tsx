/**
 * This oracle owns the `usePersistence` lifecycle: when a mounted hook starts
 * `restore()`, how mounting and unmounting hooks change what persistence
 * observes and saves, and the snapshot that each hook renders. It owns
 * `src/persistence/use-persistence.ts`.
 *
 * ```ts
 * mount; load "empty"; unmount; mount     // one load: an empty result loads at most once
 * mount; load fails; unmount; mount       // two loads: a failed restore loads again
 * mount; unmount; edit; load              // "conflict": the edit happened while load was pending
 * mount; load; unmount; edit; mount; wait // the edit made without a hook is saved
 * ```
 *
 * A hook mounts, the load returns no draft, and the hook unmounts. The user
 * edits `name` to "x". Nothing is saved yet. A hook mounts again and the save
 * delay passes. What does the adapter hold? "x": "Persistence also saves
 * edits made while no usePersistence hook is mounted. The next mount records
 * them as one change."
 *
 * For every step, the number of adapter loads, the phase, the live input, the
 * stored draft and the number of saves, and the phase that each mounted hook
 * renders equal those of a reference built from
 * docs-site/src/pages/persistence.mdx: § Configure and restore ("starts
 * restore() after mount. It loads at most once after a successful or empty
 * result"), § Resolve a restore conflict ("also when usePersistence unmounts
 * before the load ends"), and § Observe and control saves.
 *
 * The model is the hook count, the subscription, the phase, the observed and
 * live input, the save timer, and the stored draft; it never calls
 * production. The histories generate an initial stored draft and up to eight
 * steps: mount and unmount one of up to two hooks, a raw edit, the end of the
 * pending load (success or failure), and the save delay. The driver renders
 * `kit.useForm` with a list of hook components, fake timers, and an adapter
 * whose load waits for the history.
 *
 * Limits: middleware, start, flush, clear, save failures, codecs, and RHF
 * metadata are not generated; the persistence oracle owns them.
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
import { useState } from "react"
import { vi } from "vitest"

import { createFormKit } from "../create-form-kit.js"
import { createDefaultSlots } from "../default-slots/index.js"
import { createNativeControls } from "../native-controls/index.js"
import {
	decodePersistenceEnvelope,
	encodePersistenceEnvelope,
	type JsonValue,
} from "./encoding.js"
import {
	createPersistenceMiddleware,
	type PersistenceHandle,
} from "./persistence.js"
import { usePersistence } from "./use-persistence.js"

// ---------------------------------------------------------------------------
// Histories.

type Lit = "" | "x" | "y"
type Step =
	| { kind: "mount" | "unmount" | "wait" }
	| { kind: "edit"; value: Lit }
	| { kind: "load"; fail: boolean }
type History = { stored: "none" | "d"; steps: Step[] }

const SAVE_DELAY = 500
const stepArb: fc.Arbitrary<Step> = fc.oneof(
	{ arbitrary: fc.record({ kind: fc.constant("mount" as const) }), weight: 3 },
	{
		arbitrary: fc.record({ kind: fc.constant("unmount" as const) }),
		weight: 2,
	},
	{
		arbitrary: fc.record({
			kind: fc.constant("edit" as const),
			value: fc.constantFrom<Lit>("", "x", "y"),
		}),
		weight: 3,
	},
	{
		arbitrary: fc.record({
			kind: fc.constant("load" as const),
			fail: fc.constantFrom(false, false, true),
		}),
		weight: 2,
	},
	{ arbitrary: fc.record({ kind: fc.constant("wait" as const) }), weight: 2 },
) as fc.Arbitrary<Step>
const histories: fc.Arbitrary<History> = fc.record({
	stored: fc.constantFrom<"none" | "d">("none", "d"),
	steps: fc.array(stepArb, { minLength: 1, maxLength: 8 }),
})

// ---------------------------------------------------------------------------
// Model.

type Phase = "idle" | "restoring" | "active" | "conflict" | "failed"
type StepResult = {
	loads: number
	phase: Phase
	live: string
	stored: string | null
	saves: number
	/** The phase that each mounted hook renders, in mount order. */
	hooks: Phase[]
}
type Expected = { steps: StepResult[]; states: string[] }

function model(history: History): Expected {
	const states = new Set<string>()
	let hooks = 0
	let subscribed = false
	let phase: Phase = "idle"
	let live = ""
	let observed = ""
	let revision = 0
	let startRevision = 0
	let savedRevision = -1
	let suppressedRevision = -1
	let savedValues: string | undefined
	let timer = false
	let stored: string | null = history.stored === "d" ? "d" : null
	let saves = 0
	let loads = 0
	let everLoaded = false

	const observe = (value: string) => {
		if (value === observed) return
		observed = value
		revision++
		if (phase === "active") timer = true
	}
	const release = () => {
		if (hooks === 0) subscribed = false
	}

	const steps = history.steps.map((step): StepResult => {
		switch (step.kind) {
			case "mount": {
				if (hooks >= 2) break
				if (hooks === 0 && !subscribed && live !== observed) {
					states.add("edit-without-hook")
				}
				hooks++
				if (!subscribed) {
					subscribed = true
					observe(live)
				}
				if (phase === "idle" || phase === "failed") {
					if (phase === "failed") states.add("reload-after-failure")
					loads++
					phase = "restoring"
					timer = false
					startRevision = revision
				} else if (everLoaded && phase === "active") {
					states.add("no-second-load")
				}
				if (hooks === 2) states.add("two-hooks")
				break
			}
			case "unmount": {
				if (hooks === 0) break
				hooks--
				if (hooks === 0 && phase === "restoring") {
					states.add("unmount-while-loading")
				}
				if (hooks === 0 && timer) states.add("unmount-with-scheduled-save")
				if (phase !== "restoring") release()
				break
			}
			case "edit":
				live = step.value
				if (subscribed) observe(live)
				break
			case "load": {
				if (phase !== "restoring") break
				everLoaded = true
				if (step.fail) {
					states.add("load-failed")
					phase = "failed"
				} else if (revision !== startRevision) {
					states.add("conflict")
					if (hooks === 0) states.add("conflict-without-hook")
					phase = "conflict"
				} else if (stored === null) {
					states.add("empty")
					phase = "active"
					suppressedRevision = revision
				} else {
					states.add("applied")
					live = stored
					observed = stored
					savedValues = stored
					savedRevision = revision
					phase = "active"
				}
				release()
				break
			}
			case "wait": {
				if (!timer) break
				timer = false
				if (revision <= savedRevision || revision <= suppressedRevision) break
				// "still saves the last observed input"
				const values = observed
				if (values === savedValues) {
					savedRevision = revision
					break
				}
				if (!subscribed) states.add("save-after-unmount")
				saves++
				stored = values
				savedValues = values
				savedRevision = revision
				states.add("saved")
				break
			}
		}
		return {
			loads,
			phase,
			live,
			stored,
			saves,
			hooks: Array.from({ length: hooks }, () => phase),
		}
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Driver.

type Values = { name: string }
const passThrough: StandardSchemaV1<Values> = {
	"~standard": {
		version: 1,
		vendor: "use-persistence",
		validate: (value) => ({ value: value as Values }),
	},
}
const kit = createFormKit({
	controls: createNativeControls(),
	slots: createDefaultSlots(),
})

const settle = async () => {
	for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0)
}

async function readStored(value: JsonValue | undefined) {
	if (value === undefined) return null
	const decoded = await decodePersistenceEnvelope(value, {
		codecs: [],
		version: 1,
	})
	return (decoded.value as Values).name
}

async function driver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const storage: {
		value: JsonValue | undefined
		saves: number
		loads: number
	} = {
		value:
			history.stored === "d"
				? await encodePersistenceEnvelope(
						{ name: "d" },
						{
							codecs: [],
							version: 1,
						},
					)
				: undefined,
		saves: 0,
		loads: 0,
	}
	const loads: { resolve: () => void; reject: (error: Error) => void }[] = []
	const feature = createPersistenceMiddleware({
		adapter: {
			load: () => {
				storage.loads++
				return new Promise<JsonValue | undefined>((resolve, reject) => {
					loads.push({ resolve: () => resolve(storage.value), reject })
				})
			},
			save: async (_key, value) => {
				storage.saves++
				storage.value = value
			},
			remove: async () => {
				storage.value = undefined
			},
		},
		key: "draft",
		version: 1,
		saveDelay: SAVE_DELAY,
	})
	const definition = kit.defineForm(
		passThrough,
		(ui) => [ui.field("name", { control: "text", label: "name" })],
		{ middleware: [feature] },
	)
	const forms: ReturnType<typeof useDraftForm>[] = []
	function useDraftForm() {
		return kit.useForm(definition, { defaultValues: { name: "" } })
	}
	const control: { setHooks?: (count: number) => void } = {}
	function Hook({ form }: { form: ReturnType<typeof useDraftForm> }) {
		const persistence = usePersistence(form, feature)
		return <output data-hook="">{persistence.snapshot.phase}</output>
	}
	function View() {
		const form = useDraftForm()
		forms[0] = form
		const [count, setCount] = useState(0)
		control.setHooks = setCount
		return (
			<>
				{Array.from({ length: count }, (_, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: hooks mount and unmount at the end.
					<Hook form={form} key={index} />
				))}
			</>
		)
	}

	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	try {
		const root = render(<View />).container
		const form = () => forms[0] as ReturnType<typeof useDraftForm>
		const handle = () => feature.handle(form()) as PersistenceHandle
		let hooks = 0
		for (const [index, step] of history.steps.entries()) {
			await act(async () => {
				switch (step.kind) {
					case "mount":
						if (hooks < 2) control.setHooks?.(++hooks)
						break
					case "unmount":
						if (hooks > 0) control.setHooks?.(--hooks)
						break
					case "edit":
						form().api.setValue("name", step.value)
						break
					case "load": {
						const pending = loads.shift()
						if (step.fail) pending?.reject(new Error("load failure"))
						else pending?.resolve()
						break
					}
					case "wait":
						await vi.advanceTimersByTimeAsync(SAVE_DELAY + 1)
						break
				}
				await settle()
			})
			observe(`step ${index}`, {
				loads: storage.loads,
				phase: handle().getSnapshot().phase as Phase,
				live: form().api.getValues().name,
				stored: await readStored(storage.value),
				saves: storage.saves,
				hooks: [...root.querySelectorAll("[data-hook]")].map(
					(e) => e.textContent as Phase,
				),
			} satisfies StepResult)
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
	lifecycle: "a mounted hook restores once and a pending load detects edits",
	storage: "edits are saved also around unmounts",
	snapshot: "each mounted hook renders the current phase",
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

const built =
	(stored: "none" | "d", steps: Step[]) =>
	(base: History): History => ({
		stored,
		steps: [...steps, ...base.steps].slice(0, 8),
	})
const mount: Step = { kind: "mount" }
const unmount: Step = { kind: "unmount" }
const wait: Step = { kind: "wait" }
const load = (fail = false): Step => ({ kind: "load", fail })
const edit = (value: Lit): Step => ({ kind: "edit", value })

const constructed = [
	{
		name: "an edit without a hook is saved after the next mount",
		enters: ["empty", "edit-without-hook", "no-second-load", "saved"],
		build: built("none", [mount, load(), unmount, edit("x"), mount, wait]),
	},
	{
		name: "a failed load loads again on the next mount",
		enters: ["load-failed", "reload-after-failure", "applied", "two-hooks"],
		build: built("d", [mount, load(true), unmount, mount, load(), mount]),
	},
	{
		name: "an edit after the hook unmounts during load is a conflict",
		enters: ["unmount-while-loading", "conflict", "conflict-without-hook"],
		build: built("d", [mount, unmount, edit("x"), load()]),
	},
	{
		name: "a scheduled save runs after the last hook unmounts",
		enters: ["unmount-with-scheduled-save", "save-after-unmount", "saved"],
		build: built("none", [mount, load(), edit("x"), unmount, edit("y"), wait]),
	},
]

const STATES = [
	"empty",
	"applied",
	"edit-without-hook",
	"no-second-load",
	"saved",
	"load-failed",
	"reload-after-failure",
	"two-hooks",
	"unmount-while-loading",
	"conflict",
	"conflict-without-hook",
	"unmount-with-scheduled-save",
	"save-after-unmount",
]
const AUTHORITY = "docs-site/src/pages/persistence.mdx"
const LIMITS =
	"Middleware, start, flush, clear, save failures, codecs, and RHF metadata are not generated; the persistence oracle owns them."

function property(
	key: keyof typeof LAWS,
	statement: string,
	options: {
		states: string[]
		facet: Facet
		calibration: {
			history: string
			step: number
			change: (r: StepResult) => StepResult
		}
	},
) {
	oracleProperty({
		id: `use-persistence/${key}`,
		law: { statement, authority: AUTHORITY, limits: LIMITS },
		owns: ["src/persistence/use-persistence.ts"],
		histories: {
			arbitrary: histories,
			runs: 40,
			fixedSeeds: [20261209],
			states: options.states,
			measured: STATES.filter((s) => !options.states.includes(s)),
			constructed: constructed.map((c) => ({
				...c,
				enters: c.enters.filter((state) => options.states.includes(state)),
			})),
			bases: 2,
		},
		model,
		reached: (_history, _trace, expected) => expected.states,
		driver,
		check: checkFacet(LAWS[key], options.facet),
		calibrations: [
			{
				name: `${key} rejects a corrupted step`,
				law: LAWS[key],
				history: { constructed: options.calibration.history },
				corrupt: corruptStep(
					options.calibration.step,
					options.calibration.change,
				),
			},
		],
	})
}

property(
	"lifecycle",
	"For every step, the number of loads, the phase, and the live input equal the documented ones: a mounted hook starts restore, a successful or empty result loads at most once, a failed restore loads again on the next mount, and an edit while the load is pending is a conflict also after the last hook unmounts.",
	{
		states: [
			"empty",
			"applied",
			"no-second-load",
			"load-failed",
			"reload-after-failure",
			"unmount-while-loading",
			"conflict",
			"conflict-without-hook",
		],
		facet: (actual, owed) => [
			{ loads: actual.loads, phase: actual.phase, live: actual.live },
			{ loads: owed.loads, phase: owed.phase, live: owed.live },
		],
		calibration: {
			history: "a failed load loads again on the next mount",
			step: 3,
			change: (r) => ({ ...r, loads: r.loads - 1 }),
		},
	},
)

property(
	"storage",
	"For every step, the stored draft and the number of saves equal the documented ones: an edit made while no hook is mounted is recorded at the next mount and saved after the delay, and a save that is scheduled when the last hook unmounts still saves the last observed input.",
	{
		states: [
			"edit-without-hook",
			"saved",
			"unmount-with-scheduled-save",
			"save-after-unmount",
		],
		facet: (actual, owed) => [
			{ stored: actual.stored, saves: actual.saves },
			{ stored: owed.stored, saves: owed.saves },
		],
		calibration: {
			history: "an edit without a hook is saved after the next mount",
			step: 5,
			change: (r) => ({ ...r, stored: null }),
		},
	},
)

property(
	"snapshot",
	"For every step, each mounted hook renders the current persistence phase.",
	{
		states: ["two-hooks", "load-failed", "conflict"],
		facet: (actual, owed) => [actual.hooks, owed.hooks],
		calibration: {
			history: "a failed load loads again on the next mount",
			step: 5,
			change: (r) => ({ ...r, hooks: r.hooks.slice(1) }),
		},
	},
)
