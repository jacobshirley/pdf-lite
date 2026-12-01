import { PdfEndObjectToken } from '../tokens/end-object-token.js'
import { PdfStartObjectToken } from '../tokens/start-object-token.js'
import { PdfToken } from '../tokens/token.js'
import { PdfWhitespaceToken } from '../tokens/whitespace-token.js'
import { PdfNull } from './pdf-null.js'
import { PdfObject } from './pdf-object.js'
import { PdfObjectReference } from './pdf-object-reference.js'
import { PdfStream } from './pdf-stream.js'
import { Ref } from '../ref.js'
import { PdfByteOffsetToken } from '../tokens/byte-offset-token.js'

export type PdfIndirectObjectOptions<T extends PdfObject = PdfObject> =
    | {
          objectNumber?: number
          generationNumber?: number
          content?: T
          offset?: number | Ref<number>
          encryptable?: boolean
          compressed?: boolean
      }
    | T
    | PdfIndirectObject
    | undefined

export class PdfIndirectObject<
    T extends PdfObject = PdfObject,
> extends PdfObject {
    static readonly MAX_ORDER_INDEX = 2147483647

    objectNumber: number
    generationNumber: number
    offset: Ref<number>
    private _content!: T
    /** Set while the content has not been parsed yet (see {@link lazy}). */
    private _loader?: () => T
    encryptable?: boolean
    compressed?: boolean
    orderIndex?: number

    constructor(options?: PdfIndirectObjectOptions<T>) {
        if (options instanceof PdfIndirectObject) {
            super()
            this.objectNumber = options.objectNumber
            this.generationNumber = options.generationNumber
            this.content = options.content as T
            this.offset = options.offset
            this.compressed = options.compressed
            return
        }

        if (options instanceof PdfObject) {
            super()
            this.objectNumber = -1
            this.generationNumber = 0
            this.content = options
            this.offset = new Ref(0)
            return
        }

        super()
        this.objectNumber = options?.objectNumber ?? -1
        this.generationNumber = options?.generationNumber ?? 0
        this.content = options?.content ?? (new PdfNull() as unknown as T)
        this.offset =
            options?.offset instanceof Ref
                ? options.offset
                : new Ref(options?.offset ?? 0)
        this.encryptable = options?.encryptable
        this.compressed = options?.compressed
    }

    /**
     * The object's value. For objects created with {@link lazy}, the first
     * access parses (and decrypts) the object from the source bytes.
     */
    get content(): T {
        if (this._loader) {
            const load = this._loader
            this._loader = undefined
            this._content = load()
        }
        return this._content
    }

    set content(value: T) {
        this._loader = undefined
        this._content = value
    }

    /** False until a lazily-created object's content has been parsed. */
    isLoaded(): boolean {
        return this._loader === undefined
    }

    /**
     * Creates an object whose content is produced by `load` on first access.
     * Identity fields are available immediately without parsing.
     */
    static lazy<T extends PdfObject = PdfObject>(
        options: {
            objectNumber: number
            generationNumber?: number
            offset?: number | Ref<number>
        },
        load: () => T,
    ): PdfIndirectObject<T> {
        const obj = new PdfIndirectObject<T>({
            objectNumber: options.objectNumber,
            generationNumber: options.generationNumber,
            offset: options.offset,
        })
        obj._loader = load
        // Nothing has been changed yet; loading must not count as an edit.
        obj.setModified(false)
        return obj
    }

    get reference(): PdfObjectReference<this> {
        const original = this
        return new Proxy(
            new PdfObjectReference(this.objectNumber, this.generationNumber),
            {
                get: (_target, prop) => {
                    // Always read from the live indirect object so objectNumber
                    // stays current even after the object is added to a document.
                    if (prop === 'resolve') {
                        return original.resolve.bind(original)
                    } else if (prop === 'resolver') {
                        // Signal that this proxy reference is resolvable
                        // so collectMissingReferences can discover it
                        return {
                            resolve: () => original,
                        }
                    } else if (prop === 'objectNumber') {
                        return original.objectNumber
                    } else if (prop === 'generationNumber') {
                        return original.generationNumber
                    }
                    const value = new PdfObjectReference(
                        original.objectNumber,
                        original.generationNumber,
                    )
                    return value[prop as keyof PdfObjectReference]
                },
            },
        )
    }

    isEncryptable() {
        if (this.encryptable === undefined) {
            if (
                this.content instanceof PdfStream &&
                this.content.isType('XRef')
            ) {
                return false
            }
        }

        return this.encryptable ?? true
    }

    /**
     * Returns true if this object may be stored inside a compressed object
     * stream (PDF 1.5+, §7.5.7).  The spec forbids: stream objects, objects
     * with generation > 0, and objects whose offset must be in the xref
     * (e.g. xref streams themselves).
     */
    isObjStmCompatible(): boolean {
        if (this.generationNumber !== 0) return false
        // Unencrypted objects (notably the /Encrypt dictionary) must stay
        // readable without the key, and an ObjStm is itself encrypted.
        if (this.encryptable === false) return false
        if (this.content instanceof PdfStream) return false
        return true
    }

    static createPlaceholder<T extends PdfObject>(
        objectNumber?: number,
        generationNumber?: number,
        content?: T,
    ): PdfIndirectObject<T extends unknown ? PdfNull : T> {
        return new PdfIndirectObject({
            objectNumber: objectNumber ?? -1,
            generationNumber: generationNumber ?? 0,
            content: content ?? (new PdfNull() as any),
            offset: -1,
        })
    }

    inPdf() {
        return this.objectNumber >= 1
    }

    matchesReference(ref?: PdfObjectReference) {
        if (!ref) {
            return false
        }
        return (
            this.objectNumber === ref.objectNumber &&
            this.generationNumber === ref.generationNumber
        )
    }

    protected tokenize(): PdfToken[] {
        return [
            new PdfByteOffsetToken(this.offset),
            new PdfStartObjectToken(this.objectNumber, this.generationNumber),
            ...(this.content.preTokens ? [] : [PdfWhitespaceToken.NEWLINE]),
            ...this.content.toTokens(),
            ...(this.content.postTokens ? [] : [PdfWhitespaceToken.NEWLINE]),
            new PdfEndObjectToken(),
        ]
    }

    copyFrom(other: PdfIndirectObject) {
        this.objectNumber = other.objectNumber
        this.generationNumber = other.generationNumber
        this.content = other.content.clone() as T
        this.offset = other.offset.clone()
        this.modified = true
    }

    cloneImpl(): this {
        return new PdfIndirectObject({
            objectNumber: this.objectNumber,
            generationNumber: this.generationNumber,
            content: this.content.clone(),
            offset: this.offset.resolve(),
            encryptable: this.encryptable,
            compressed: this.compressed,
        }) as this
    }

    toJSON() {
        return {
            type: 'indirect-object',
            objectNumber: this.objectNumber,
            generationNumber: this.generationNumber,
            content: this.content.toJSON(),
        }
    }

    order(): number {
        return this.orderIndex ?? 0
    }

    setModified(modified = true): void {
        super.setModified(modified)
        // Unloaded content is by definition unmodified; don't force a parse.
        if (this.isLoaded()) this.content.setModified(modified)
        this.offset.setModified(modified)
    }

    isModified(): boolean {
        return (
            super.isModified() ||
            (this.isLoaded() && this.content.isModified()) ||
            this.offset.isModified()
        )
    }

    setImmutable(immutable?: boolean): void {
        super.setImmutable(immutable)
        this.content.setImmutable(immutable)
        this.offset.setImmutable(immutable)
    }

    becomes<T extends PdfIndirectObject>(
        cls: new (options: PdfIndirectObject) => T,
    ): T {
        if (this instanceof cls) {
            return this as T
        }
        // Preserve identity-critical properties that subclass constructors
        // may inadvertently reset (e.g. PdfFont's super() creates a fresh
        // PdfIndirectObject with objectNumber = -1, and PdfFormField's
        // super() chain creates a fresh empty PdfDictionary as content).
        const savedObjectNumber = this.objectNumber
        const savedGenerationNumber = this.generationNumber
        const savedOffset = this.offset
        const savedContent = this.content
        const savedModified = this.modified
        const savedEncryptable = this.encryptable
        const savedCompressed = this.compressed
        const newObject = new cls(this)
        Object.setPrototypeOf(this, cls.prototype)
        Object.assign(this, newObject)
        this.objectNumber = savedObjectNumber
        this.generationNumber = savedGenerationNumber
        this.offset = savedOffset
        if (!(newObject.content instanceof PdfNull)) {
            this.content = newObject.content as any
        } else {
            this.content = savedContent
        }
        this.modified = savedModified
        this.encryptable = savedEncryptable
        this.compressed = savedCompressed
        return this as unknown as T
    }

    resolve<T extends PdfIndirectObject>(
        cls?: new (options: PdfIndirectObject) => T,
    ): T {
        if (cls) {
            return this.becomes(cls)
        }
        return this as unknown as T
    }

    get key(): string {
        return `${this.objectNumber}/${this.generationNumber}`
    }
}
