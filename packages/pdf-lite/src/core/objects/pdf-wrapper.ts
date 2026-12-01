import type { PdfDictionary } from './pdf-dictionary.js'
import { PdfIndirectObject } from './pdf-indirect-object.js'
import { PdfObject } from './pdf-object.js'
import {
    PdfObjectReference,
    setWrapperResolver,
} from './pdf-object-reference.js'

/** A wrapper class that can be constructed around an existing raw object. */
export type PdfWrapperClass<W extends PdfWrapper<any> = PdfWrapper<any>> = new (
    raw: PdfIndirectObject<any>,
) => W

/**
 * One wrapper instance per (raw object, wrapper class), so state held on a
 * wrapper (e.g. a field's form, a font's resource name) survives repeated
 * lookups and `wrap(raw, Cls) === wrap(raw, Cls)`.
 */
const wrapperCache = new WeakMap<
    PdfIndirectObject<any>,
    Map<Function, PdfWrapper<any>>
>()

/**
 * Typed, synchronous view over a raw {@link PdfIndirectObject}.
 *
 * Wrappers hold no PDF data of their own: every getter reads `raw.content`
 * and every setter edits it, so the raw object is always the source of
 * truth and is what gets written. The raw object is loaded lazily, on the
 * first access to `content`.
 *
 * Subclass constructors take the raw object to wrap as their first
 * argument; when called without one they create a fresh raw object.
 */
export abstract class PdfWrapper<T extends PdfObject = PdfDictionary> {
    /** The wrapped indirect object. */
    readonly raw: PdfIndirectObject<T>

    /**
     * @param raw - The object to wrap. Passing another wrapper wraps the same
     *   underlying object (a different typed view of it, not a copy).
     */
    constructor(raw: PdfIndirectObject<any> | PdfWrapper<any>) {
        this.raw = unwrap(raw) as PdfIndirectObject<T>
        register(this.raw, new.target as Function, this)
    }

    /**
     * For constructors that accept either an object to wrap or bare content:
     * returns `value` if it is (or wraps) an indirect object, otherwise a new
     * indirect object holding `value` (or `makeDefault()` when undefined).
     */
    protected static toRaw<C extends PdfObject>(
        value: PdfIndirectObject<any> | PdfWrapper<any> | C | undefined,
        makeDefault: () => C,
    ): PdfIndirectObject<any> {
        if (value instanceof PdfWrapper) return value.raw
        if (value instanceof PdfIndirectObject) return value
        return new PdfIndirectObject({ content: value ?? makeDefault() })
    }

    /**
     * A new wrapper of the same class around a deep copy of the raw object.
     * Subclasses with extra in-memory state should override and copy it.
     */
    clone(): this {
        const cls = this.constructor as PdfWrapperClass<this>
        return new cls(this.raw.clone())
    }

    /** The raw object's value (loads it on first access). */
    get content(): T {
        return this.raw.content
    }

    set content(value: T) {
        this.raw.content = value
    }

    get reference(): PdfObjectReference {
        return this.raw.reference
    }

    get objectNumber(): number {
        return this.raw.objectNumber
    }

    get generationNumber(): number {
        return this.raw.generationNumber
    }

    /** True once the raw object has been written to a document. */
    inPdf(): boolean {
        return this.raw.inPdf()
    }

    isModified(): boolean {
        return this.raw.isModified()
    }

    setModified(modified = true): void {
        this.raw.setModified(modified)
    }

    /** True if `other` is this wrapper, another wrapper of the same raw object, or the raw object itself. */
    is(other: PdfWrapper<any> | PdfIndirectObject<any> | undefined): boolean {
        if (!other) return false
        return unwrap(other) === this.raw
    }

    toString(): string {
        return this.raw.toString()
    }
}

function register(
    raw: PdfIndirectObject<any>,
    cls: Function,
    wrapper: PdfWrapper<any>,
): void {
    let byClass = wrapperCache.get(raw)
    if (!byClass) {
        byClass = new Map()
        wrapperCache.set(raw, byClass)
    }
    // First wrapper wins so wrap() stays stable for a given class.
    if (!byClass.has(cls)) byClass.set(cls, wrapper)
}

/**
 * Returns the `cls` wrapper for `raw`, creating it on first use. Passing a
 * wrapper re-wraps its raw object (e.g. viewing a form field as a widget).
 */
export function wrap<W extends PdfWrapper<any>>(
    raw: PdfIndirectObject<any> | PdfWrapper<any>,
    cls: PdfWrapperClass<W>,
): W {
    const object = unwrap(raw)
    const existing = wrapperCache.get(object)?.get(cls)
    if (existing) return existing as W
    return new cls(object)
}

/** The raw object behind a wrapper; raw objects are returned unchanged. */
export function unwrap<T extends PdfObject>(
    value: PdfWrapper<T> | PdfIndirectObject<T>,
): PdfIndirectObject<T>
export function unwrap(value: PdfObject | PdfWrapper<any>): PdfObject
export function unwrap(value: PdfObject | PdfWrapper<any>): PdfObject {
    return value instanceof PdfWrapper ? value.raw : value
}

export function isWrapperClass(cls: unknown): cls is PdfWrapperClass {
    return (
        typeof cls === 'function' &&
        (cls === PdfWrapper || cls.prototype instanceof PdfWrapper)
    )
}

setWrapperResolver((object, cls) =>
    isWrapperClass(cls) ? wrap(object, cls) : undefined,
)
