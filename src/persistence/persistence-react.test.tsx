"use client"

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { StrictMode, useMemo, useState } from "react"
import { useFormState } from "react-hook-form"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import type { FormBinding } from "../create-form-kit.js"
import { createFormKit } from "../create-form-kit.js"
import { createDefaultSlots } from "../default-slots/index.js"
import { createNativeControls } from "../native-controls/index.js"
import { attachValueCoordinatorCapability } from "../value-middleware.js"
import {
	decodePersistenceEnvelope,
	encodePersistenceEnvelope,
	type JsonValue,
} from "./encoding.js"
import {
	createPersistenceMiddleware,
	type FormPersistenceAdapter,
	type PersistenceHandle,
} from "./persistence.js"
import { type UsePersistenceResult, usePersistence } from "./use-persistence.js"

const schema = z.object({
	items: z.array(z.object({ name: z.string() })),
	name: z.string().min(2),
})

const kit = createFormKit({
	controls: createNativeControls(),
	slots: createDefaultSlots(),
})
/** Builds the UI that every persistence form in this file shares. */
const buildDefinition: Parameters<typeof kit.defineForm<typeof schema>>[1] = (
	ui,
) => [ui.field("name", { control: "text", label: "Name" })]

describe("persistence React Hook Form integration", () => {
	it("restores once in Strict Mode and publishes the current snapshot", async () => {
		const storage = createMemoryAdapter()
		storage.value = await encodePersistenceEnvelope(
			{ items: [], name: "Persisted" },
			{ codecs: [], version: 1 },
		)
		const feature = createPersistenceMiddleware({
			adapter: storage.adapter,
			key: "profile",
			version: 1,
		})
		const definition = kit.defineForm(schema, buildDefinition, {
			middleware: [feature],
		})
		let persistence!: UsePersistenceResult

		function View() {
			const form = kit.useForm(definition, {
				defaultValues: { items: [], name: "Ada" },
			})
			persistence = usePersistence(form, feature)
			return (
				<kit.AutoForm form={form}>
					<output data-testid="persistence-phase">
						{persistence.snapshot.phase}
					</output>
				</kit.AutoForm>
			)
		}

		render(
			<StrictMode>
				<View />
			</StrictMode>,
		)

		await waitFor(() =>
			expect(screen.getByTestId("persistence-phase").textContent).toBe(
				"active",
			),
		)
		expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
			"Persisted",
		)
		expect(storage.loadCalls).toBe(1)
		expect(persistence.snapshot).toBe(persistence.getSnapshot())
	})

	it("reports an automatic restore failure through the hook snapshot", async () => {
		const failure = new Error("load unavailable")
		const onError = vi.fn()
		const feature = createPersistenceMiddleware({
			adapter: {
				async load() {
					throw failure
				},
				async remove() {},
				async save() {},
			},
			key: "profile",
			onError,
			version: 1,
		})
		const definition = kit.defineForm(schema, buildDefinition, {
			middleware: [feature],
		})
		let persistence!: UsePersistenceResult

		function View() {
			const form = kit.useForm(definition, {
				defaultValues: { items: [], name: "Ada" },
			})
			persistence = usePersistence(form, feature)
			return <output>{persistence.snapshot.phase}</output>
		}

		render(<View />)
		await waitFor(() => expect(screen.getByText("failed")).toBeDefined())
		expect(persistence.snapshot).toEqual({
			error: failure,
			phase: "failed",
			save: { status: "idle" },
		})
		expect(onError).toHaveBeenCalledWith(failure, { operation: "restore" })
	})

	it("restores a draft while preserving defaults and clearing transient form state", async () => {
		const storage = createMemoryAdapter()
		storage.value = await encodePersistenceEnvelope(
			{ items: [], name: "" },
			{ codecs: [], version: 1 },
		)
		const feature = createPersistenceMiddleware({
			adapter: storage.adapter,
			key: "profile",
			version: 1,
		})
		const definition = kit.defineForm(schema, buildDefinition, {
			middleware: [feature],
		})
		let form!: FormBinding<typeof schema>
		let persistence!: PersistenceHandle

		function View() {
			form = kit.useForm(definition, {
				defaultValues: { items: [], name: "Ada" },
				mode: "onChange",
			})
			persistence = feature.handle(form)
			const state = useFormState({ control: form.api.control })
			return (
				<kit.AutoForm form={form}>
					<output data-testid="state">
						{JSON.stringify({
							dirty: state.isDirty,
							error: state.errors.name?.message,
							isSubmitted: state.isSubmitted,
							isSubmitSuccessful: state.isSubmitSuccessful,
							submitCount: state.submitCount,
							touched: state.touchedFields.name,
						})}
					</output>
				</kit.AutoForm>
			)
		}

		render(<View />)
		const name = screen.getByLabelText("Name")
		fireEvent.change(name, { target: { value: "Grace" } })
		fireEvent.blur(name)
		await act(async () => {
			await form.api.handleSubmit(() => undefined)()
			form.api.setError("name", { message: "Temporary", type: "manual" })
		})
		await waitFor(() =>
			expect(readState()).toMatchObject({
				dirty: true,
				error: "Temporary",
				isSubmitted: true,
				isSubmitSuccessful: true,
				submitCount: 1,
				touched: true,
			}),
		)

		await act(async () => {
			expect(await persistence.restore()).toBe("applied")
		})
		await waitFor(() =>
			expect(readState()).toEqual({
				dirty: true,
				isSubmitted: false,
				isSubmitSuccessful: false,
				submitCount: 0,
			}),
		)
		expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("")
		expect(form.api.formState.defaultValues).toEqual({
			items: [],
			name: "Ada",
		})
		expect(storage.saveCalls).toHaveLength(0)
	})

	it("saves edits made while no persistence hook was mounted", async () => {
		vi.useFakeTimers()
		try {
			const storage = createMemoryAdapter()
			const feature = createPersistenceMiddleware({
				adapter: storage.adapter,
				key: "profile",
				saveDelay: 50,
				version: 1,
			})
			const definition = kit.defineForm(schema, buildDefinition, {
				middleware: [feature],
			})
			let form!: FormBinding<typeof schema>
			let persistence!: UsePersistenceResult

			function Status() {
				persistence = usePersistence(form, feature)
				return null
			}
			function View({ status }: { readonly status: boolean }) {
				form = kit.useForm(definition, {
					defaultValues: { items: [], name: "Ada" },
				})
				return <kit.AutoForm form={form}>{status && <Status />}</kit.AutoForm>
			}

			const view = render(<View status />)
			await act(async () => persistence.restore())
			view.rerender(<View status={false} />)
			act(() => form.api.setValue("name", "Edited while unmounted"))
			view.rerender(<View status />)
			await act(async () => vi.advanceTimersByTimeAsync(50))

			expect(storage.saveCalls).toHaveLength(1)
			expect(
				(
					await decodePersistenceEnvelope(storage.value as JsonValue, {
						codecs: [],
						version: 1,
					})
				).value,
			).toEqual({ items: [], name: "Edited while unmounted" })
		} finally {
			vi.useRealTimers()
		}
	})

	it("reports a conflict for edits made after the last hook unmounts during restore", async () => {
		const storage = createMemoryAdapter()
		storage.value = await encodePersistenceEnvelope(
			{ items: [], name: "Persisted" },
			{ codecs: [], version: 1 },
		)
		let releaseLoad!: () => void
		const loaded = new Promise<void>((resolve) => {
			releaseLoad = resolve
		})
		const feature = createPersistenceMiddleware({
			adapter: {
				...storage.adapter,
				load: async (key) => {
					await loaded
					return storage.adapter.load(key)
				},
			},
			key: "profile",
			version: 1,
		})
		const definition = kit.defineForm(schema, buildDefinition, {
			middleware: [feature],
		})
		let form!: FormBinding<typeof schema>

		function Status() {
			usePersistence(form, feature)
			return null
		}
		function View({ status }: { readonly status: boolean }) {
			form = kit.useForm(definition, {
				defaultValues: { items: [], name: "Ada" },
			})
			return <kit.AutoForm form={form}>{status && <Status />}</kit.AutoForm>
		}

		const view = render(<View status />)
		const restore = feature.handle(form).restore()
		view.rerender(<View status={false} />)
		act(() => form.api.setValue("name", "Live edit"))
		releaseLoad()

		await expect(restore).resolves.toBe("conflict")
		expect(form.api.getValues().name).toBe("Live edit")
	})

	it("starts without writing a baseline that reset replaced", async () => {
		vi.useFakeTimers()
		try {
			const storage = createMemoryAdapter()
			const feature = createPersistenceMiddleware({
				adapter: storage.adapter,
				key: "profile",
				saveDelay: 50,
				version: 1,
			})
			const definition = kit.defineForm(schema, buildDefinition, {
				middleware: [feature],
			})
			let form!: FormBinding<typeof schema>

			function View() {
				form = kit.useForm(definition, {
					defaultValues: { items: [], name: "Ada" },
				})
				return null
			}

			render(<View />)
			const handle = feature.handle(form)
			act(() => {
				form.api.reset({ items: [], name: "Server" })
				handle.start()
			})
			await act(() => vi.advanceTimersByTimeAsync(100))
			expect(storage.saveCalls).toEqual([])
		} finally {
			vi.useRealTimers()
		}
	})

	it("releases RHF observation on unmount without discarding a scheduled save", async () => {
		vi.useFakeTimers()
		try {
			const storage = createMemoryAdapter()
			const feature = createPersistenceMiddleware({
				adapter: storage.adapter,
				key: "profile",
				saveDelay: 50,
				version: 1,
			})
			const definition = kit.defineForm(schema, buildDefinition, {
				middleware: [feature],
			})
			let activeSubscriptions = 0
			let persistence!: UsePersistenceResult

			function View() {
				const form = kit.useForm(definition, {
					defaultValues: { items: [], name: "Ada" },
				})
				const observedForm = useMemo(() => {
					const api = Object.create(form.api) as typeof form.api
					Object.defineProperty(api, "subscribe", {
						value: (options: Parameters<typeof form.api.subscribe>[0]) => {
							activeSubscriptions++
							const unsubscribe = form.api.subscribe(options)
							let active = true
							return () => {
								if (!active) return
								active = false
								activeSubscriptions--
								unsubscribe()
							}
						},
					})
					const binding = { ...form, api }
					attachValueCoordinatorCapability(binding, form)
					return binding
				}, [form])
				persistence = usePersistence(observedForm, feature)
				return <kit.AutoForm form={form} />
			}

			const view = render(<View />)
			await act(async () => persistence.restore())
			expect(activeSubscriptions).toBe(1)

			fireEvent.change(screen.getByLabelText("Name"), {
				target: { value: "Grace" },
			})
			expect(persistence.getSnapshot().save.status).toBe("scheduled")

			view.unmount()
			expect(activeSubscriptions).toBe(0)
			await act(async () => vi.advanceTimersByTimeAsync(50))

			expect(storage.saveCalls).toHaveLength(1)
			expect(
				(
					await decodePersistenceEnvelope(storage.value as JsonValue, {
						codecs: [],
						version: 1,
					})
				).value,
			).toEqual({ items: [], name: "Grace" })
		} finally {
			vi.useRealTimers()
		}
	})

	it("saves the last observed input when a scheduled save outlives the last hook", async () => {
		vi.useFakeTimers()
		try {
			const storage = createMemoryAdapter()
			const feature = createPersistenceMiddleware({
				adapter: storage.adapter,
				key: "profile",
				saveDelay: 50,
				version: 1,
			})
			const definition = kit.defineForm(schema, buildDefinition, {
				middleware: [feature],
			})
			let form!: FormBinding<typeof schema>
			let hideHook!: () => void

			function Hook() {
				usePersistence(form, feature)
				return null
			}
			function View() {
				form = kit.useForm(definition, {
					defaultValues: { items: [], name: "Ada" },
				})
				const [hook, setHook] = useState(true)
				hideHook = () => setHook(false)
				return hook ? <Hook /> : null
			}

			render(<View />)
			await act(async () => vi.advanceTimersByTimeAsync(0))
			act(() => form.api.setValue("name", "Grace"))
			act(() => hideHook())
			act(() => form.api.setValue("name", "Unobserved"))
			await act(async () => vi.advanceTimersByTimeAsync(50))

			expect(
				(
					await decodePersistenceEnvelope(storage.value as JsonValue, {
						codecs: [],
						version: 1,
					})
				).value,
			).toEqual({ items: [], name: "Grace" })
		} finally {
			vi.useRealTimers()
		}
	})
})

function createMemoryAdapter() {
	let storedValue: JsonValue | undefined
	let loadCalls = 0
	const saveCalls: JsonValue[] = []
	const adapter: FormPersistenceAdapter = {
		async load() {
			loadCalls++
			return storedValue
		},
		async remove() {
			storedValue = undefined
		},
		async save(_key, nextValue) {
			storedValue = nextValue
			saveCalls.push(nextValue)
		},
	}
	return {
		adapter,
		get loadCalls() {
			return loadCalls
		},
		saveCalls,
		get value() {
			return storedValue
		},
		set value(next: JsonValue | undefined) {
			storedValue = next
		},
	}
}

function readState(): unknown {
	return JSON.parse(screen.getByTestId("state").textContent ?? "null")
}
