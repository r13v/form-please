import { type Field, get } from "react-hook-form"
import {
	formDiagnosticNow,
	hasFormDiagnosticSink,
	publishFormDiagnosticEvent,
} from "./diagnostics.js"
import type { FormRuntime } from "./form-runtime.js"
import { hasFieldError } from "./standard-schema-resolver.js"

/** Publishes the observed invalid-submit focus destination when requested. */
function publishFocusDiagnostic(
	form: FormRuntime,
	target: "field" | "summary" | "unavailable",
	path?: string,
): void {
	if (!hasFormDiagnosticSink(form.diagnosticTarget)) return
	publishFormDiagnosticEvent(form.diagnosticTarget, {
		kind: "focus",
		...(path === undefined ? {} : { path }),
		target,
		time: formDiagnosticNow(),
	})
}

/** Focuses an issue field after render, or the error summary when it is unavailable. */
export function focusIssue(form: FormRuntime, target: string | true): void {
	setTimeout(() => {
		// The render snapshot in formState can lag the submit that set the errors.
		const errors = form.api.control._formState.errors
		// The first invalid mounted field, in RHF registration order; an array
		// name has no `_f`, and a hidden field keeps its name but is unmounted.
		// When that field cannot take focus, the summary does.
		const { _fields, _names } = form.api.control
		const path =
			target === true
				? [..._names.mount].find((name) => {
						const field: Partial<Field> | undefined = get(_fields, name)
						return field?._f?.mount === true && hasFieldError(errors, name)
					})
				: target
		if (path !== undefined && focusField(form, path)) {
			publishFocusDiagnostic(form, "field", path)
			return
		}
		const summary = form.errorSummaryRef.current
		if (summary === null) {
			publishFocusDiagnostic(form, "unavailable")
			return
		}
		summary.focus()
		publishFocusDiagnostic(form, "summary")
	}, 0)
}

/** Focuses one registered field when it is enabled and visible. */
function focusField(form: FormRuntime, path: string): boolean {
	const input = form.inputRefs.get(path)
	if (input?.matches(":disabled")) return false
	const document = form.formElement?.ownerDocument ?? globalThis.document
	if (input !== undefined) {
		input.focus()
		const active = document.activeElement
		return active !== null && (input === active || input.contains(active))
	}
	// An application-owned field is registered only with RHF.
	const before = document.activeElement
	form.api.setFocus(path)
	const active = document.activeElement
	if (active === null || active === document.body) return false
	return active !== before || active.getAttribute("name") === path
}
