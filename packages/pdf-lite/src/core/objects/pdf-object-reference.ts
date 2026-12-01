import { PdfToken } from '../tokens/token.js'
import { PdfObjectReferenceToken } from '../tokens/object-reference-token.js'
import { PdfObject } from './pdf-object.js'
import { PdfIndirectObject } from './pdf-indirect-object.js'
import type { PdfWrapper, PdfWrapperClass } from './pdf-wrapper.js'

export interface IPdfObjectResolver {
    getObject(objectNumber: number, generationNumber: number): PdfIndirectObject
    getObjectAtOffset(offset: number): PdfObject
}

export class PdfObjectReference<
    T extends PdfIndirectObject = PdfIndirectObject,
> extends PdfObject {
    objectNumber: number
    generationNumber: number
    resolver?: IPdfObjectResolver

    constructor(objectNumber: number, generationNumber: number) {
        super()
        this.objectNumber = objectNumber
        this.generationNumber = generationNumber
    }

    protected tokenize(): PdfToken[] {
        return [
            new PdfObjectReferenceToken(
                this.objectNumber,
                this.generationNumber,
            ),
        ]
    }

    cloneImpl(): this {
        const cloned = new PdfObjectReference(
            this.objectNumber,
            this.generationNumber,
        ) as this
        return cloned
    }

    toJSON() {
        return {
            type: 'reference',
            objectNumber: this.objectNumber,
            generationNumber: this.generationNumber,
        }
    }

    /**
     * Resolves the referenced object. With a wrapper class, returns the
     * (cached) wrapper around it; with an indirect-object class, checks the
     * object's type.
     */
    resolve(): T
    resolve<W extends PdfWrapper<any>>(cls: PdfWrapperClass<W>): W
    resolve<U extends PdfIndirectObject>(cls: new (...args: any[]) => U): U
    resolve(cls?: Function): PdfIndirectObject | PdfWrapper<any> {
        if (!this.resolver) {
            throw new Error(
                `No resolver set for PdfObjectReference '${this.objectNumber} ${this.generationNumber}'`,
            )
        }

        const object = this.resolver.getObject(
            this.objectNumber,
            this.generationNumber,
        )
        return resolveAs(object, cls)
    }

    get key(): string {
        return `${this.objectNumber}/${this.generationNumber}`
    }
}

/**
 * Set by pdf-wrapper.ts when it loads (a hook rather than an import, to keep
 * this module out of an import cycle with the object classes).
 */
let wrapperResolver:
    | ((
          object: PdfIndirectObject,
          cls: Function,
      ) => PdfWrapper<any> | undefined)
    | undefined

/** @internal */
export function setWrapperResolver(fn: typeof wrapperResolver): void {
    wrapperResolver = fn
}

/** Shared by PdfObjectReference.resolve and PdfIndirectObject.resolve. */
export function resolveAs(
    object: PdfIndirectObject,
    cls?: Function,
): PdfIndirectObject | PdfWrapper<any> {
    if (!cls) return object
    const wrapped = wrapperResolver?.(object, cls)
    if (wrapped) return wrapped
    if (!(object instanceof cls)) {
        throw new Error(
            `Object ${object.objectNumber} ${object.generationNumber} is not a ${cls.name}`,
        )
    }
    return object
}
