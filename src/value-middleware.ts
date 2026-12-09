import {
	type Draft,
	enableMapSet,
	enablePatches,
	Immer,
	type Patch,
} from "immer"
import type { FieldValues } from "react-hook-form"

import {
	formDiagnosticNow,
	hasFormDiagnosticSink,
	type ManagedDiagnosticEvent,
	publishFormDiagnosticEvent,
} from "./diagnostics.js"
import { errorMessage } from "./error-codes.js"
import { cloneFormValue } from "./form-value.js"
import type { ArrayFieldPath, DeepReadonly, FieldPath } from "./types.js"

enableMapSet()
enablePatches()

const valueImmer = new Immer({ autoFreeze: false })

/** One authoritative Immer operation in a proposed value update. */
export type ValuePatch = Readonly<
	Omit<Patch, "path" | "value"> & {
		/** Path segments understood by Immer rather than an RHF dot path. */
		readonly path: readonly (string | number)[]
		/** Replacement or added value when the operation carries one. */
		readonly value?: unknown
	}
>

/** A replacement value or the empty result of a mutating Immer recipe. */
// biome-ignore lint/suspicious/noConfusingVoidType: A mutating Immer recipe intentionally returns void.
type FormUpdateRecipeResult<Input> = Input | undefined | void

/** A synchronous Immer recipe used to derive one managed value update. */
export type FormUpdateRecipe<Input> = (
	draft: Draft<Input>,
) => FormUpdateRecipeResult<Input>

/** Identifies the managed operation that proposed a value transaction. */
export type ValueTransactionSource<Input extends FieldValues> =
	| {
			readonly type: "control"
			readonly path: FieldPath<Input>
	  }
	| {
			readonly type: "array"
			readonly path: ArrayFieldPath<Input>
			readonly action: "append"
			readonly index: number
	  }
	| {
			readonly type: "array"
			readonly path: ArrayFieldPath<Input>
			readonly action: "remove"
			readonly index: number
	  }
	| {
			readonly type: "array"
			readonly path: ArrayFieldPath<Input>
			readonly action: "move"
			readonly fromIndex: number
			readonly toIndex: number
	  }
	| {
			readonly type: "array"
			readonly path: ArrayFieldPath<Input>
			readonly action: "reconcile"
	  }
	| {
			readonly type: "update"
	  }
	| {
			readonly type: "history"
			readonly action: "undo" | "redo" | "seek" | "import"
	  }
	| {
			readonly type: "persistence"
			readonly action: "restore"
	  }

/** A proposed or final managed value update used by hooks and middleware. */
export type ValueTransaction<Input extends FieldValues, Context = unknown> = {
	/** Values before the managed update began. */
	readonly previousValues: DeepReadonly<Input>
	/** Values derived by applying `patches` to `previousValues`. */
	readonly nextValues: DeepReadonly<Input>
	/** The authoritative operations used to derive `nextValues`. */
	readonly patches: readonly ValuePatch[]
	/** The generated or imperative operation that proposed the update. */
	readonly source: ValueTransactionSource<Input>
	/** Current application context for this form binding. */
	readonly context: DeepReadonly<Context>
}

/** Accepts an adjusted proposal or cancels it before middleware. */
// biome-ignore lint/suspicious/noConfusingVoidType: Accepting a mutating hook intentionally returns void.
export type BeforeUpdateResult = false | void

/** Adjusts or cancels one proposed managed value update. */
export type BeforeUpdate<Input extends FieldValues, Context = unknown> = (
	draft: Draft<Input>,
	transaction: ValueTransaction<Input, Context>,
) => BeforeUpdateResult

/** One value write that a field `whenHidden` action adds to a transaction. */
export type HiddenFieldWrite = {
	/** The absolute React Hook Form path of the hidden field. */
	readonly path: string
	/** The value written to the field. */
	readonly value: unknown
}

/** One round of the `whenHidden` cascade. */
export type HiddenFieldRound = {
	/** The values the edit proposed, before any write: rows pair against them. */
	readonly proposal: unknown
	/** The fields that an earlier round decided: their actions do not run again. */
	readonly decided: ReadonlySet<string>
}

/** The fields that one round decides, and the writes among them. */
export type HiddenFieldDecisions = {
	readonly decided: readonly string[]
	readonly writes: readonly HiddenFieldWrite[]
}

/** Resolves one round of `whenHidden` writes for fields that a transaction hides. */
type HiddenFieldWriteResolver<Input extends FieldValues, Context> = (
	transaction: ValueTransaction<Input, Context>,
	round: HiddenFieldRound,
) => HiddenFieldDecisions

/** Observes one final managed value transaction after commit. */
export type AfterUpdate<Input extends FieldValues, Context = unknown> = (
	transaction: ValueTransaction<Input, Context>,
) => void

/**
 * The outcome of one managed update. `transaction` is the final committed
 * value transaction; `result` is the value that the middleware chain returned,
 * which can be a Promise, or `undefined` when the chain did not run or
 * returned nothing.
 */
export type FormUpdateResult<Input extends FieldValues, Context = unknown> =
	| {
			readonly committed: true
			readonly transaction: ValueTransaction<Input, Context>
			readonly result: unknown
	  }
	| { readonly committed: false; readonly result: unknown }

/** Operations available while configuring middleware for one form. */
export type FormMiddlewareApi<Input extends FieldValues, Context = unknown> = {
	/** Reads the current RHF values as a synchronous readonly view. */
	getValues(): DeepReadonly<Input>
	/** Starts a managed update when no transaction is currently active. */
	update(recipe: FormUpdateRecipe<Input>): FormUpdateResult<Input, Context>
}

/** Forwards authoritative patches to the next middleware or terminal. */
export type FormMiddlewareNext = (patches: readonly ValuePatch[]) => unknown

/** One synchronous Redux-shaped value middleware. */
export type FormMiddleware<Input extends FieldValues, Context = unknown> = (
	api: FormMiddlewareApi<Input, Context>,
) => (
	next: FormMiddlewareNext,
) => (transaction: ValueTransaction<Input, Context>) => unknown

/** Applies a terminal transaction to the RHF-owned runtime. */
export type ValueTransactionCommit<Input extends FieldValues, Context> = (
	transaction: ValueTransaction<Input, Context>,
) => void

/** How a feature restore commits complete values. The feature chooses it. */
export type RestorePolicy = {
	/**
	 * `true` keeps RHF errors, touched, and submit state and revalidates by
	 * the form mode, as history navigation does. `false` clears that state
	 * and does not validate, as loading a stored draft does.
	 */
	readonly keepFormState: boolean
}

/** Commits a feature restore with the policy that the feature chose. */
type ValueRestoreCommit<Input extends FieldValues, Context> = (
	transaction: ValueTransaction<Input, Context>,
	policy: RestorePolicy,
) => void

/** Coordinator rules for one transaction source type. */
type SourcePolicy = {
	/**
	 * The source changes the structure of the array at its path. Its patches
	 * are kept as proposed so the structural array check sees them, and
	 * `whenHidden` skips fields in that array because rows move.
	 */
	readonly reshapesSourceArray: boolean
}

/** The rules for each source type. A new source type must be listed here. */
export const sourcePolicies = {
	array: { reshapesSourceArray: true },
	control: { reshapesSourceArray: false },
	history: { reshapesSourceArray: false },
	persistence: { reshapesSourceArray: false },
	update: { reshapesSourceArray: false },
} as const satisfies Record<
	ValueTransactionSource<FieldValues>["type"],
	SourcePolicy
>

type CoordinatorOptions<Input extends FieldValues, Context> = {
	readonly middleware: readonly FormMiddleware<Input, Context>[]
	readonly getValues: () => Input
	readonly getContext: () => Context
	readonly beforeUpdate?: BeforeUpdate<Input, Context>
	readonly afterUpdate?: AfterUpdate<Input, Context>
	readonly resolveHiddenFieldWrites?: HiddenFieldWriteResolver<Input, Context>
	readonly commit: ValueTransactionCommit<Input, Context>
	readonly restore?: ValueRestoreCommit<Input, Context>
}

type ManagedDispatchOptions<Input extends FieldValues, Context> = {
	readonly allowTopLevelRemoval?: boolean
	readonly commit?: ValueTransactionCommit<Input, Context>
	/** Marks a feature restore: complete values that skip `whenHidden`. */
	readonly restore?: RestorePolicy
	readonly arrayPath?: readonly (string | number)[]
}

/** Internal managed-update coordinator used by one form binding. */
export type ValueCoordinator<Input extends FieldValues, Context> = {
	/** Starts an imperative update with an `update` source. */
	update(recipe: FormUpdateRecipe<Input>): FormUpdateResult<Input, Context>
	/** Starts a generated control or array update. */
	dispatch(
		recipe: FormUpdateRecipe<Input>,
		source: ValueTransactionSource<Input>,
		options?: ManagedDispatchOptions<Input, Context>,
	): FormUpdateResult<Input, Context>
}

/** Package-private operations shared with optional managed-value features. */
export type ValueCoordinatorCapability<Input extends FieldValues, Context> = {
	/** Reads the current RHF-owned values. */
	getValues(): DeepReadonly<Input>
	/** Reads the terminal commit while a middleware frame is active. */
	getCommittedTransaction(): ValueTransaction<Input, Context> | undefined
	/** Reports whether the active transaction is a feature restore. */
	isRestoring(): boolean
	/** Dispatches a complete feature restore through the managed pipeline. */
	restore(
		recipe: FormUpdateRecipe<Input>,
		source: Extract<
			ValueTransactionSource<Input>,
			{ type: "history" | "persistence" }
		>,
		policy: RestorePolicy,
	): FormUpdateResult<Input, Context>
}

const valueCoordinatorCapabilityKey = Symbol.for(
	"form-please.value-coordinator-capability",
)

/** Reads the package-private coordinator capability from an integration host. */
export function getValueCoordinatorCapability<
	Input extends FieldValues,
	Context = unknown,
>(target: object): ValueCoordinatorCapability<Input, Context> {
	const capability =
		target === null ||
		(typeof target !== "object" && typeof target !== "function")
			? undefined
			: (target as Record<PropertyKey, unknown>)[valueCoordinatorCapabilityKey]
	if (capability === undefined) {
		throw new TypeError(
			errorMessage(
				"FP313",
				"Managed value feature requires a current Form Please form binding",
			),
		)
	}
	return capability as ValueCoordinatorCapability<Input, Context>
}

/** Copies one package-private coordinator capability to another integration host. */
export function attachValueCoordinatorCapability(
	target: object,
	source: object,
): void {
	const capability = getValueCoordinatorCapability(source)
	Object.defineProperty(target, valueCoordinatorCapabilityKey, {
		value: capability,
	})
}

/** Claims one managed feature slot on a coordinator capability; throws when the slot is taken. */
export function claimFeature(
	capability: object,
	key: symbol,
	feature: object,
	name: string,
): void {
	if (readFeatureClaim(capability, key) !== undefined) {
		throw new TypeError(
			errorMessage("FP314", `A form can configure only one ${name} feature`),
		)
	}
	Object.defineProperty(capability, key, { value: feature })
}

/** Reads the feature that claimed one slot on a coordinator capability. */
export function readFeatureClaim(capability: object, key: symbol): unknown {
	return (capability as Record<PropertyKey, unknown>)[key]
}

type TransactionDispatch<Input extends FieldValues, Context> = (
	transaction: ValueTransaction<Input, Context>,
) => unknown

type ActiveDispatch<Input extends FieldValues, Context> = {
	readonly allowTopLevelRemoval: boolean
	readonly commit: ValueTransactionCommit<Input, Context>
	committed?: ValueTransaction<Input, Context>
	readonly restoring: boolean
	/** Present only while a diagnostic sink is attached. */
	readonly trace?: ManagedTrace
	readonly arrayStructure?: {
		readonly path: readonly (string | number)[]
		readonly patches: readonly ValuePatch[]
	}
}

/** The result of an update that committed nothing. */
const notCommitted = Object.freeze({
	committed: false as const,
	result: undefined,
})

/** Creates one fixed middleware chain around an RHF terminal. */
export function createValueCoordinator<
	Input extends FieldValues,
	Context = unknown,
>(
	options: CoordinatorOptions<Input, Context>,
): ValueCoordinator<Input, Context> {
	let activeDispatch: ActiveDispatch<Input, Context> | undefined
	let pipelineReady = false
	let pipeline: TransactionDispatch<Input, Context>

	const api: FormMiddlewareApi<Input, Context> = {
		getValues: () => options.getValues() as DeepReadonly<Input>,
		update: (recipe) => dispatch(recipe, { type: "update" }),
	}
	const capability: ValueCoordinatorCapability<Input, Context> = {
		getCommittedTransaction: () => activeDispatch?.committed,
		getValues: api.getValues,
		isRestoring: () => activeDispatch?.restoring === true,
		restore: (recipe, source, policy) => {
			const commitRestore = options.restore
			if (commitRestore === undefined) {
				throw new TypeError(
					errorMessage(
						"FP315",
						"This form binding does not support value restore",
					),
				)
			}
			return dispatch(recipe, source, {
				allowTopLevelRemoval: true,
				commit: (transaction) => commitRestore(transaction, policy),
				restore: policy,
			})
		},
	}
	Object.defineProperty(api, valueCoordinatorCapabilityKey, {
		value: capability,
	})

	const terminal: TransactionDispatch<Input, Context> = (transaction) => {
		if (activeDispatch === undefined) {
			throw new TypeError(
				errorMessage(
					"FP316",
					"Value middleware next called outside a transaction",
				),
			)
		}
		const { trace } = activeDispatch
		trace?.publish({ outcome: "start", phase: "commit", transaction })
		try {
			activeDispatch.commit(transaction)
			activeDispatch.committed = transaction
		} catch (error) {
			trace?.publish({ error, outcome: "failed", phase: "commit", transaction })
			throw error
		}
		trace?.publish({ outcome: "success", phase: "commit", transaction })
		return transaction
	}

	pipeline = options.middleware.reduceRight<
		TransactionDispatch<Input, Context>
	>((nextDispatch, middleware, index) => {
		let frame:
			| {
					called: boolean
					forwardedPatches?: readonly ValuePatch[]
					readonly transaction: ValueTransaction<Input, Context>
			  }
			| undefined
		const configured = middleware(api)
		const handle = configured((patches) => {
			if (frame === undefined) {
				throw new TypeError(
					errorMessage(
						"FP317",
						`Value middleware ${index} must call next synchronously`,
					),
				)
			}
			if (frame.called) {
				throw new TypeError(
					errorMessage(
						"FP318",
						`Value middleware ${index} cannot call next more than once`,
					),
				)
			}
			frame.called = true
			frame.forwardedPatches = patches
			const replacement = createTransaction(
				frame.transaction.previousValues as Input,
				patches,
				frame.transaction.source,
				frame.transaction.context as Context,
				activeDispatch?.allowTopLevelRemoval === true,
			)
			assertActiveArrayStructure(replacement.patches, activeDispatch)
			return nextDispatch(replacement)
		})
		const name = middleware.name.length === 0 ? {} : { name: middleware.name }
		return (transaction) => {
			frame = { called: false, transaction }
			const trace = activeDispatch?.trace
			trace?.publish({ index, ...name, phase: "middleware-enter", transaction })
			try {
				const result = handle(transaction)
				trace?.publish({
					...forwarded(frame),
					index,
					...name,
					outcome: frame.called ? "forwarded" : "cancelled",
					phase: "middleware-exit",
					result,
				})
				return result
			} catch (error) {
				trace?.publish({
					error,
					...forwarded(frame),
					index,
					...name,
					outcome: "failed",
					phase: "middleware-exit",
				})
				throw error
			} finally {
				frame = undefined
			}
		}
	}, terminal)
	pipelineReady = true

	function dispatch(
		recipe: FormUpdateRecipe<Input>,
		source: ValueTransactionSource<Input>,
		dispatchOptions: ManagedDispatchOptions<Input, Context> = {},
	): FormUpdateResult<Input, Context> {
		if (!pipelineReady) {
			throw new TypeError(
				errorMessage(
					"FP319",
					"Form middleware cannot update values while the pipeline initializes",
				),
			)
		}
		if (activeDispatch !== undefined) {
			throw new TypeError(
				errorMessage(
					"FP320",
					"Form middleware cannot start a nested value transaction",
				),
			)
		}
		// RHF getValues is a shallow copy; its nested objects change on commit.
		const previousValues = cloneFormValue(options.getValues())
		const [, producedPatches] = valueImmer.produceWithPatches(
			previousValues,
			(draft) => {
				const result = recipe(draft)
				if (isPromiseLike(result)) {
					// The synchronous error reports the cause; later draft writes fail on a revoked proxy.
					result.then(undefined, () => {})
					throw new TypeError(
						errorMessage("FP321", "Managed update recipes must be synchronous"),
					)
				}
				return result as Draft<Input> | undefined
			},
		)
		if (producedPatches.length === 0) return notCommitted

		const patches = producedPatches as readonly ValuePatch[]
		const transaction = createTransaction(
			previousValues,
			patches,
			source,
			options.getContext(),
			dispatchOptions.allowTopLevelRemoval === true,
		)
		const arrayStructure =
			dispatchOptions.arrayPath === undefined
				? undefined
				: {
						path: dispatchOptions.arrayPath,
						patches: structuralArrayPatches(patches, dispatchOptions.arrayPath),
					}
		activeDispatch = {
			allowTopLevelRemoval: dispatchOptions.allowTopLevelRemoval === true,
			commit: dispatchOptions.commit ?? options.commit,
			restoring: dispatchOptions.restore !== undefined,
			...(hasFormDiagnosticSink(capability)
				? { trace: new ManagedTrace(capability) }
				: {}),
			...(arrayStructure === undefined ? {} : { arrayStructure }),
		}
		const { trace } = activeDispatch
		trace?.publish({ phase: "start", transaction })
		try {
			let effectiveTransaction: ValueTransaction<Input, Context> | undefined
			try {
				effectiveTransaction = applyBeforeUpdate(
					transaction,
					options.beforeUpdate,
					activeDispatch.allowTopLevelRemoval,
				)
				// A restore brings back complete values, so hidden fields keep theirs.
				if (effectiveTransaction !== undefined && !activeDispatch.restoring) {
					effectiveTransaction = applyHiddenFieldWrites(
						effectiveTransaction,
						options.resolveHiddenFieldWrites,
						activeDispatch.allowTopLevelRemoval,
					)
				}
			} catch (error) {
				trace?.publish({ error, outcome: "failed", phase: "before-update" })
				throw error
			}
			if (effectiveTransaction === undefined) {
				trace?.publish({ outcome: "cancelled", phase: "before-update" })
				trace?.end("cancelled")
				return notCommitted
			}
			trace?.publish({
				outcome:
					effectiveTransaction === transaction ? "unchanged" : "adjusted",
				phase: "before-update",
				transaction: effectiveTransaction,
			})
			assertActiveArrayStructure(effectiveTransaction.patches, activeDispatch)

			let result: unknown
			let pipelineError: unknown
			let pipelineFailed = false
			try {
				result = pipeline(effectiveTransaction)
			} catch (error) {
				pipelineError = error
				pipelineFailed = true
			}

			const committed = activeDispatch.committed
			let afterError: unknown
			let afterFailed = false
			if (committed !== undefined) {
				try {
					const afterResult = options.afterUpdate?.(committed)
					assertSynchronousHookResult(afterResult, "afterUpdate")
					trace?.publish({
						outcome: "success",
						phase: "after-update",
						transaction: committed,
					})
				} catch (error) {
					afterError = error
					afterFailed = true
					trace?.publish({
						error,
						outcome: "failed",
						phase: "after-update",
						transaction: committed,
					})
				}
			} else {
				trace?.publish({ outcome: "skipped", phase: "after-update" })
			}

			if (pipelineFailed) {
				const error = afterFailed
					? updateAggregateError(pipelineError, afterError)
					: pipelineError
				trace?.end("failed", { error })
				throw error
			}
			// afterUpdate runs only after a commit, so a failure implies one.
			if (committed === undefined || !afterFailed) {
				trace?.end(committed === undefined ? "cancelled" : "committed", {
					result,
				})
				trace?.settle(result)

				return committed === undefined
					? { committed: false, result }
					: { committed: true, transaction: committed, result }
			}
			if (!isPromiseLike(result)) {
				trace?.end("failed", { error: afterError })
				throw afterError
			}
			const combined = Promise.resolve(result).then(
				() => {
					throw afterError
				},
				(error: unknown) => {
					throw updateAggregateError(error, afterError)
				},
			)
			trace?.end("failed", { error: afterError, result: combined })
			trace?.settle(combined)
			return { committed: true, transaction: committed, result: combined }
		} catch (error) {
			trace?.end("failed", { error })
			throw error
		} finally {
			activeDispatch = undefined
		}
	}

	const coordinator: ValueCoordinator<Input, Context> = {
		dispatch,
		update: api.update,
	}
	Object.defineProperty(coordinator, valueCoordinatorCapabilityKey, {
		value: capability,
	})
	return coordinator
}

/** One managed diagnostic stage before the trace adds its identity and time. */
type ManagedStage = ManagedDiagnosticEvent extends infer Event
	? Event extends { readonly phase: "end" | "settled" }
		? never
		: Event extends unknown
			? Omit<Event, "kind" | "time" | "token">
			: never
	: never

/** Publishes the diagnostic stages of one managed update to an attached sink. */
class ManagedTrace {
	readonly #capability: object
	readonly #token = {}
	readonly #startedAt = formDiagnosticNow()
	#ended = false

	constructor(capability: object) {
		this.#capability = capability
	}

	publish(stage: ManagedStage): void {
		this.#publish({
			...stage,
			time: stage.phase === "start" ? this.#startedAt : formDiagnosticNow(),
		})
	}

	/** Publishes the final synchronous outcome once. */
	end(
		outcome: "cancelled" | "committed" | "failed",
		details: { readonly error?: unknown; readonly result?: unknown } = {},
	): void {
		if (this.#ended) return
		this.#ended = true
		const time = formDiagnosticNow()
		this.#publish({
			...details,
			duration: time - this.#startedAt,
			outcome,
			phase: "end",
			time,
		})
	}

	/** Observes asynchronous middleware work without changing its returned Promise. */
	settle(result: unknown): void {
		if (!isPromiseLike(result)) return
		const settled = (
			outcome: "fulfilled" | "rejected",
			error?: { readonly error: unknown },
		) => {
			const time = formDiagnosticNow()
			this.#publish({
				...error,
				duration: time - this.#startedAt,
				outcome,
				phase: "settled",
				time,
			})
		}
		void Promise.resolve(result).then(
			() => settled("fulfilled"),
			(error: unknown) => settled("rejected", { error }),
		)
	}

	#publish(event: object): void {
		publishFormDiagnosticEvent(this.#capability, {
			...event,
			kind: "managed",
			token: this.#token,
		} as ManagedDiagnosticEvent)
	}
}

/** Copies the patches that a middleware forwarded, when it called `next`. */
function forwarded(frame: {
	readonly forwardedPatches?: readonly ValuePatch[]
}): { readonly forwardedPatches?: readonly ValuePatch[] } {
	return frame.forwardedPatches === undefined
		? {}
		: { forwardedPatches: frame.forwardedPatches }
}

/** Applies the current before-update hook and rebuilds its effective patches. */
function applyBeforeUpdate<Input extends FieldValues, Context>(
	transaction: ValueTransaction<Input, Context>,
	beforeUpdate: BeforeUpdate<Input, Context> | undefined,
	allowTopLevelRemoval: boolean,
): ValueTransaction<Input, Context> | undefined {
	if (beforeUpdate === undefined) return transaction

	const hookState = { cancelled: false }
	const [nextValues, adjustmentPatches] = valueImmer.produceWithPatches(
		transaction.nextValues as Input,
		(draft) => {
			const hookResult = beforeUpdate(draft, transaction)
			assertSynchronousHookResult(hookResult, "beforeUpdate")
			hookState.cancelled = hookResult === false
		},
	)
	if (hookState.cancelled) return undefined
	if (adjustmentPatches.length === 0) return transaction
	return extendTransaction(
		transaction,
		nextValues,
		adjustmentPatches as readonly ValuePatch[],
		allowTopLevelRemoval,
	)
}

/**
 * Appends patches to a transaction. A source that reshapes its array keeps
 * every patch; other sources keep only the patches that still change a value.
 * Returns `undefined` when nothing changes.
 */
function extendTransaction<Input extends FieldValues, Context>(
	transaction: ValueTransaction<Input, Context>,
	nextValues: Input,
	extraPatches: readonly ValuePatch[],
	allowTopLevelRemoval: boolean,
): ValueTransaction<Input, Context> | undefined {
	const combinedPatches = [...transaction.patches, ...extraPatches]
	const patches = sourcePolicies[transaction.source.type].reshapesSourceArray
		? combinedPatches
		: effectivePatches(
				transaction.previousValues as Input,
				nextValues,
				combinedPatches,
			)
	if (patches.length === 0) return undefined
	return createTransaction(
		transaction.previousValues as Input,
		patches,
		transaction.source,
		transaction.context as Context,
		allowTopLevelRemoval,
	)
}

/** Adds `whenHidden` writes until no additional field becomes hidden. */
function applyHiddenFieldWrites<Input extends FieldValues, Context>(
	transaction: ValueTransaction<Input, Context>,
	resolveWrites: HiddenFieldWriteResolver<Input, Context> | undefined,
	allowTopLevelRemoval: boolean,
): ValueTransaction<Input, Context> | undefined {
	if (resolveWrites === undefined) return transaction

	// Each field is decided once, so the loop ends.
	const decided = new Set<string>()
	const proposal = transaction.nextValues
	let current = transaction
	for (;;) {
		const round = resolveWrites(current, { proposal, decided })
		if (round.decided.length === 0) return current
		for (const path of round.decided) decided.add(path)

		const [nextValues, writePatches] = valueImmer.produceWithPatches(
			current.nextValues as Input,
			(draft) => {
				for (const write of round.writes) {
					writeDraftPath(draft, write.path, write.value)
				}
			},
		)
		if (writePatches.length === 0) continue
		const extended = extendTransaction(
			current,
			nextValues,
			writePatches as readonly ValuePatch[],
			allowTopLevelRemoval,
		)
		if (extended === undefined) return undefined
		current = extended
	}
}

/** Writes one value at an RHF dot path and creates missing plain objects. */
function writeDraftPath(draft: unknown, path: string, value: unknown): void {
	const segments = path.split(".")
	const key = segments.pop() as string
	let target = draft as Record<string, unknown>
	for (const segment of segments) {
		const child = target[segment]
		if (child === null || typeof child !== "object") {
			if (value === undefined) return
			target[segment] = {}
		}
		target = target[segment] as Record<string, unknown>
	}
	if (value === undefined && !Object.hasOwn(target, key)) return
	target[key] = value
}

/** Removes superseded proposal operations and keeps only their final values. */
function effectivePatches<Input extends FieldValues>(
	previousValues: Input,
	nextValues: Input,
	patches: readonly ValuePatch[],
): readonly ValuePatch[] {
	const paths = patches.some((patch) => patch.path.length === 0)
		? Array.from(
				new Set([...Object.keys(previousValues), ...Object.keys(nextValues)]),
				(key) => [key] as const,
			)
		: compactPatchPaths(patches.map((patch) => patch.path))
	return paths.flatMap((path): readonly ValuePatch[] => {
		const previous = readPatchTarget(previousValues, path)
		const next = readPatchTarget(nextValues, path)
		if (
			previous.exists === next.exists &&
			Object.is(previous.value, next.value)
		) {
			return []
		}
		if (!next.exists) return [{ op: "remove", path }]
		return [
			{
				op: previous.exists ? "replace" : "add",
				path,
				value: next.value,
			},
		]
	})
}

/** Selects the shallowest unique paths that contain every affected value. */
function compactPatchPaths(
	paths: readonly (readonly (string | number)[])[],
): readonly (readonly (string | number)[])[] {
	const compacted: (readonly (string | number)[])[] = []
	for (const path of paths) {
		if (compacted.some((candidate) => isPathPrefix(candidate, path))) continue
		for (let index = compacted.length - 1; index >= 0; index -= 1) {
			if (isPathPrefix(path, compacted[index] ?? [])) compacted.splice(index, 1)
		}
		if (!compacted.some((candidate) => samePath(candidate, path))) {
			compacted.push(path)
		}
	}
	return compacted
}

/** Reads whether one Immer path exists and the value currently stored there. */
export function readPatchTarget(
	root: unknown,
	path: readonly (string | number)[],
): { readonly exists: boolean; readonly value: unknown } {
	let current = root
	for (const segment of path) {
		if (current === null || typeof current !== "object") {
			return { exists: false, value: undefined }
		}
		if (!Object.hasOwn(current, segment)) {
			return { exists: false, value: undefined }
		}
		current = (current as Record<string | number, unknown>)[segment]
	}
	return { exists: true, value: current }
}

/** Reports whether the first Immer path contains the second path. */
function isPathPrefix(
	prefix: readonly (string | number)[],
	path: readonly (string | number)[],
): boolean {
	return (
		prefix.length < path.length &&
		prefix.every((segment, index) => segment === path[index])
	)
}

function samePath(
	left: readonly (string | number)[],
	right: readonly (string | number)[],
): boolean {
	return (
		left.length === right.length &&
		left.every((segment, index) => segment === right[index])
	)
}

/** Rejects a Promise-like value returned by a synchronous update hook. */
function assertSynchronousHookResult(
	result: unknown,
	hook: "beforeUpdate" | "afterUpdate",
): void {
	if (!isPromiseLike(result)) return
	void Promise.resolve(result).catch(() => undefined)
	throw new TypeError(errorMessage("FP322", `${hook} must be synchronous`))
}

/** Detects Promise-like results without constraining their concrete class. */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		"then" in value &&
		typeof value.then === "function"
	)
}

/** Preserves both failures when committed middleware and afterUpdate throw. */
function updateAggregateError(
	primary: unknown,
	after: unknown,
): AggregateError {
	return new AggregateError(
		[primary, after],
		errorMessage("FP323", "Managed update failed after commit"),
	)
}

/** Creates a consistent immutable-view transaction from authoritative patches. */
function createTransaction<Input extends FieldValues, Context>(
	previousValues: Input,
	patches: readonly ValuePatch[],
	source: ValueTransactionSource<Input>,
	context: Context,
	allowTopLevelRemoval: boolean,
): ValueTransaction<Input, Context> {
	const nextValues = valueImmer.applyPatches(
		previousValues,
		patches as readonly Patch[],
	)
	if (!allowTopLevelRemoval) {
		assertNoTopLevelRemoval(previousValues, nextValues, patches)
	}
	return {
		context: context as DeepReadonly<Context>,
		nextValues: nextValues as DeepReadonly<Input>,
		patches,
		previousValues: previousValues as DeepReadonly<Input>,
		source,
	}
}

/** Rejects a value shape that RHF `setValues` cannot represent exactly. */
function assertNoTopLevelRemoval(
	previousValues: FieldValues,
	nextValues: FieldValues,
	patches: readonly ValuePatch[],
): void {
	const removesTopLevel = patches.some(
		(patch) => patch.op === "remove" && patch.path.length === 1,
	)
	const omitsPreviousKey = Object.keys(previousValues).some(
		(key) => !Object.hasOwn(nextValues, key),
	)
	if (removesTopLevel || omitsPreviousKey) {
		throw new TypeError(
			errorMessage(
				"FP324",
				"Managed updates cannot remove a top-level form value; assign undefined instead",
			),
		)
	}
}

/** Keeps an array action's length and ordering patches unchanged. */
function assertActiveArrayStructure<Input extends FieldValues, Context>(
	patches: readonly ValuePatch[],
	active: ActiveDispatch<Input, Context> | undefined,
): void {
	if (active?.arrayStructure === undefined) return
	const actual = structuralArrayPatches(patches, active.arrayStructure.path)
	const expected = active.arrayStructure.patches
	if (
		actual.length !== expected.length ||
		actual.some((patch, index) => !samePatch(patch, expected[index]))
	) {
		throw new TypeError(
			errorMessage(
				"FP325",
				"Array middleware cannot change length or order beyond the source action, or replace the active array or its parent",
			),
		)
	}
}

/** Selects patches that can replace an array or its direct row ordering. */
function structuralArrayPatches(
	patches: readonly ValuePatch[],
	arrayPath: readonly (string | number)[],
): readonly ValuePatch[] {
	return patches.filter((patch) => {
		const sharedLength = Math.min(patch.path.length, arrayPath.length)
		for (let index = 0; index < sharedLength; index += 1) {
			if (patch.path[index] !== arrayPath[index]) return false
		}
		return (
			patch.path.length <= arrayPath.length ||
			patch.path.length === arrayPath.length + 1
		)
	})
}

/** Compares structural patches without cloning their potentially opaque values. */
function samePatch(left: ValuePatch, right: ValuePatch | undefined): boolean {
	if (
		right === undefined ||
		left.op !== right.op ||
		!Object.is(left.value, right.value) ||
		!samePath(left.path, right.path)
	) {
		return false
	}
	return true
}
