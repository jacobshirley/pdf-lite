import {
    IPdfObjectResolver,
    PdfArray,
    PdfByteStreamTokeniser,
    PdfComment,
    PdfDecoder,
    PdfDictionary,
    PdfIndirectObject,
    PdfObject,
    PdfObjectReference,
    PdfObjectSerializer,
    PdfObjStream,
    PdfStartXRef,
    PdfStream,
    PdfTrailer,
    PdfTrailerEntries,
    PdfXRefStreamCompressedEntry,
    PdfXRefStreamEntry,
    PdfXRefTable,
    PdfXRefTableEntry,
} from '../core'
import { PdfSecurityHandler } from '../security'
import { Ref } from '../core/ref'
import { PdfHexadecimal } from '../core/objects/pdf-hexadecimal'
import { getRandomBytes } from '../utils/algos'
import type { PdfId } from '../security/types'
import { PdfWrapper, unwrap } from '../core/objects/pdf-wrapper'
import { ByteArray } from '../types'
import { bytesToString, concatUint8Arrays } from '../utils'
import { PdfXrefHandler } from './pdf-xref-handler'
import { PdfToken } from '../core/tokens/token'
import { PdfWhitespaceToken } from '../core/tokens/whitespace-token'

/** Key for {@link PdfObjectManager.objectCache}. */
function cacheKey(objectNumber: number, generationNumber: number): string {
    return `${objectNumber} ${generationNumber}`
}

export class PdfObjectManager implements IPdfObjectResolver {
    private _securityHandler?: PdfSecurityHandler
    xrefType: 'table' | 'stream' = 'stream'

    private documentBytes: ByteArray
    private offset: number
    /** Objects queued for the next write, in output order. */
    private toAdd: PdfObject[] = []
    /** Same membership as toAdd, for O(1) lookups. */
    private pending: Set<PdfObject> = new Set()
    /** Header set via updateHeader(); see there. */
    private _header?: PdfComment
    private toDelete: PdfObject[] = []
    protected xrefObject?: PdfXrefHandler
    protected objectCache: Map<string, PdfObject> = new Map()
    private _xrefEntriesCache?: Map<number, PdfXRefStreamEntry>

    constructor(documentBytes?: ByteArray, offset?: number) {
        if (!documentBytes || documentBytes.length === 0) {
            this.documentBytes = new Uint8Array()
            this.offset = 0
            this.xrefObject = new PdfXrefHandler({
                type: this.xrefType,
            })
            this.xrefObject.resolver = this
        } else {
            this.documentBytes = documentBytes
            this.offset = offset ?? this.getStartXRef()
        }
    }

    get insertOffset(): number {
        return this.xrefObject?.offset.resolve() ?? this.documentBytes.length
    }

    get staticBytes(): Uint8Array {
        return this.documentBytes.subarray(0, this.insertOffset)
    }

    get trailerDict(): PdfDictionary<PdfTrailerEntries> {
        return this.getXrefObject().trailerDict
    }

    /**
     * Uses `security` to decrypt objects as they load and to encrypt objects
     * on write, without writing a new /Encrypt dictionary (for documents that
     * already have one).
     */
    useSecurityHandler(security: PdfSecurityHandler | undefined): void {
        this._securityHandler = security
    }

    /** Sets the handler and writes a new /Encrypt dictionary for it. */
    set securityHandler(security: PdfSecurityHandler | undefined) {
        this._securityHandler = security

        if (!this._securityHandler) {
            return
        }

        // Key derivation (V1-V4) needs the trailer /ID: share it with the
        // handler, creating one if the document has none yet.
        const trailer = this.getXrefObject().trailerDict
        let id = trailer.get('ID') ?? this._securityHandler.getDocumentId()
        if (!id) {
            const bytes = getRandomBytes(16)
            id = new PdfArray([
                new PdfHexadecimal(bytes, 'bytes'),
                new PdfHexadecimal(bytes, 'bytes'),
            ]) as PdfId
        }
        trailer.set('ID', id)
        if (!this._securityHandler.getDocumentId()) {
            this._securityHandler.setDocumentId(id)
        }

        this._securityHandler.write()

        const encryptionDictObject = new PdfIndirectObject({
            content: this._securityHandler.dict,
            encryptable: false,
        })

        this.append(encryptionDictObject)

        const xref = this.getXrefObject()
        xref.trailerDict.set('Encrypt', encryptionDictObject.reference)
        if (!xref.trailerDict.get('ID')) {
            xref.trailerDict.set('ID', this._securityHandler.getDocumentId())
        }
    }

    get securityHandler(): PdfSecurityHandler | undefined {
        return this._securityHandler
    }

    getObject(
        objectNumber: number,
        generationNumber: number,
    ): PdfIndirectObject {
        const obj = this.getObjectByReference({
            objectNumber,
            generationNumber,
        })

        if (!obj) {
            throw new Error(
                `Object ${objectNumber} ${generationNumber} not found`,
            )
        }

        return obj
    }

    get xrefOffset(): number {
        return this.getXrefObject().offset.resolve()
    }

    private newRevision() {
        const prev = this.getXrefObject()
        const newXref = new PdfXrefHandler({
            type: this.xrefType,
            prev,
        })
        newXref.resolver = this
        for (const [key, val] of prev.trailerDict.entries()) {
            if (key !== 'Prev' && key !== 'Size' && val) {
                newXref.trailerDict.set(
                    key as keyof PdfTrailerEntries,
                    val as never,
                )
            }
        }
        return newXref
    }

    /**
     * Walks the direct contents of `objects` and returns new (not yet numbered)
     * indirect objects they reference that are not already queued. References
     * to objects that already exist in the file are never resolved, so this
     * does not force lazy objects to load.
     */
    private findNewReferences(
        objects: Iterable<PdfObject>,
    ): PdfIndirectObject[] {
        const seen = new Set<PdfObject>()
        const found = new Set<PdfIndirectObject>()
        const queue: PdfObject[] = [...objects]
        while (queue.length > 0) {
            const obj = queue.pop()!
            if (seen.has(obj)) continue
            seen.add(obj)

            if (obj instanceof PdfIndirectObject) {
                queue.push(obj.content)
            } else if (obj instanceof PdfObjectReference) {
                // Existing objects (positive object number) are left alone.
                if (obj.objectNumber >= 1 || !obj.resolver) continue
                let resolved: PdfObject | undefined
                try {
                    resolved = obj.resolve()
                } catch {
                    continue
                }
                if (
                    resolved instanceof PdfIndirectObject &&
                    !resolved.inPdf() &&
                    !this.pending.has(resolved) &&
                    !found.has(resolved)
                ) {
                    found.add(resolved)
                    queue.push(resolved)
                }
            } else if (obj instanceof PdfStream) {
                queue.push(obj.header)
            } else if (obj instanceof PdfDictionary) {
                for (const [, value] of obj.entries()) {
                    if (value) queue.push(value)
                }
            } else if (obj instanceof PdfArray) {
                for (const item of obj.items) queue.push(item)
            }
        }
        return [...found]
    }

    /** Queues objects (and any new objects they reference) for writing. */
    private enqueue(objects: PdfObject[], atFront: boolean): void {
        const accepted: PdfObject[] = []
        for (const object of objects) {
            if (this.pending.has(object)) continue
            if (object instanceof PdfIndirectObject && object.inPdf()) {
                const cached = this.objectCache.get(
                    cacheKey(object.objectNumber, object.generationNumber),
                )
                // Already tracked: modifications are picked up via isModified().
                if (cached === object) continue
                this.objectCache.set(
                    cacheKey(object.objectNumber, object.generationNumber),
                    object,
                )
            }
            this.pending.add(object)
            accepted.push(object)
        }
        if (accepted.length === 0) return

        const discovered = this.findNewReferences(accepted)
        for (const obj of discovered) this.pending.add(obj)

        // New objects get their object numbers now, so references to them
        // can be created (and resolved) straight away.
        const fresh = [...accepted, ...discovered].filter(
            (o): o is PdfIndirectObject =>
                o instanceof PdfIndirectObject && !o.inPdf(),
        )
        this.assignObjectNumbers(fresh)
        for (const obj of [...accepted, ...discovered]) {
            if (obj instanceof PdfIndirectObject) {
                this.objectCache.set(
                    cacheKey(obj.objectNumber, obj.generationNumber),
                    obj,
                )
                this.attachResolver(obj)
            }
        }

        if (atFront) {
            this.toAdd.unshift(...accepted, ...discovered)
        } else {
            this.toAdd.push(...accepted, ...discovered)
        }
    }

    private getBytes():
        | {
              newBytes: Uint8Array<ArrayBuffer>
              newXref: PdfXrefHandler
          }
        | undefined {
        const edited: PdfObject[] = []
        for (const obj of this.objectCache.values()) {
            if (!this.pending.has(obj) && obj.isModified()) {
                edited.push(obj)
            }
        }

        // Objects may have gained references to new objects since they were
        // queued (or, for edited objects, since they were loaded).
        const late = this.findNewReferences([...this.toAdd, ...edited])
        for (const obj of late) this.pending.add(obj)
        this.toAdd.push(...late)

        const added: PdfObject[] = [...this.toAdd]
        const deleted: PdfObject[] = [...this.toDelete]

        // Nothing happened, so just return the document bytes
        if (!added.length && !edited.length && !deleted.length) {
            return
        }

        const newXref = this.newRevision()

        for (const deleteable of deleted) {
            if (deleteable instanceof PdfIndirectObject) {
                newXref.removeObject(deleteable)
            }
        }

        // Partition: ObjStm-compatible objects go into a compressed stream;
        // streams, gen>0 objects, and non-indirect objects go direct.
        const forObjStream: PdfIndirectObject[] = []
        const directObjects: PdfObject[] = []
        for (const obj of [...added, ...edited]) {
            if (obj instanceof PdfIndirectObject && obj.isObjStmCompatible()) {
                forObjStream.push(obj)
            } else {
                directObjects.push(obj)
            }
        }

        // Number every new object before serializing anything: objects in
        // the ObjStm may reference direct objects (e.g. a page's content
        // stream), and would otherwise be written with "-1 0 R".
        for (const obj of [...forObjStream, ...directObjects]) {
            if (!(obj instanceof PdfIndirectObject)) continue
            if (!obj.inPdf()) {
                obj.objectNumber = newXref.size++
            } else {
                newXref.size = Math.max(newXref.size, obj.objectNumber + 1)
            }
        }

        // Build compressed ObjStream for compatible objects
        if (forObjStream.length > 0) {
            const objStreamContent = PdfObjStream.fromObjects(forObjStream, [
                'FlateDecode',
            ])
            // ObjStm containers are encrypted like any stream (§7.6.2);
            // the objects inside are not encrypted individually.
            const objStreamWrapper = new PdfIndirectObject({
                content: objStreamContent,
            })
            newXref.addObject(objStreamWrapper)

            // Register each contained object as a compressed xref entry
            for (let i = 0; i < forObjStream.length; i++) {
                const obj = forObjStream[i]
                newXref.entries.set(
                    obj.objectNumber,
                    new PdfXRefStreamCompressedEntry({
                        objectNumber: obj.objectNumber,
                        objectStreamNumber: objStreamWrapper.objectNumber,
                        index: i,
                    }),
                )
            }
            newXref.update()
            directObjects.push(objStreamWrapper)
        }

        // Register direct indirect objects in xref
        for (const obj of directObjects) {
            if (obj instanceof PdfIndirectObject) {
                newXref.addObject(obj)
            }
        }

        // A brand-new file starts with the header, unless the caller queued
        // one themselves as the first object.
        let headerBytes = new Uint8Array(0)
        const first = this.toAdd[0]
        const callerQueuedHeader =
            first instanceof PdfComment && first.isVersionComment()
        if (
            this.documentBytes.length === 0 &&
            this._header &&
            !callerQueuedHeader
        ) {
            headerBytes = new PdfObjectSerializer(0).toBytesOf(this._header)
        }
        const baseOffset = this.documentBytes.length + headerBytes.length

        // Phase 1: serialize direct objects → sets byteOffset Refs
        const objSerializer = new PdfObjectSerializer(
            baseOffset,
            this.securityHandler,
        )
        for (const obj of directObjects) {
            objSerializer.feed(obj)
        }
        const objectBytes = objSerializer.toBytes()

        // Phase 2: finalize xref stream object number, rebuild with correct offsets, serialize trailer
        newXref.finalizeObjectNumber()
        newXref.update()
        const trailerSerializer = new PdfObjectSerializer(
            baseOffset + objectBytes.length,
            this.securityHandler,
        )
        trailerSerializer.feed(...newXref.toTrailerSection())
        const trailerBytes = trailerSerializer.toBytes()

        const newBytes = concatUint8Arrays([
            headerBytes,
            objectBytes,
            trailerBytes,
        ])

        return {
            newBytes: concatUint8Arrays([this.documentBytes, newBytes]),
            newXref: newXref,
        }
    }

    write(): void {
        const bytes = this.getBytes()
        if (!bytes) {
            return
        }

        for (const obj of this.toAdd) {
            if (obj instanceof PdfIndirectObject && obj.inPdf()) {
                this.objectCache.set(
                    cacheKey(obj.objectNumber, obj.generationNumber),
                    obj,
                )
            }
        }
        this.objectCache.values().forEach((x) => x.setModified(false))
        this.toAdd = []
        this.pending.clear()
        this.toDelete = []
        this.documentBytes = bytes.newBytes
        this.xrefObject = bytes.newXref
        this._xrefEntriesCache = undefined
    }

    /**
     * Writes the whole document as a single revision: every live object
     * (including queued ones, minus deleted ones), one xref section, no
     * incremental history. Object numbers are kept and the same in-memory
     * objects stay valid (wrappers keep working); free numbers become gaps.
     *
     * The document stays encrypted if a security handler is set; use
     * {@link removeEncryption} to write it unencrypted.
     */
    rewrite(): void {
        const keepEncryption = !!this._securityHandler
        const trailer = this.getXrefObject().trailerDict
        const encryptRef = trailer.get('Encrypt')
        const isEncryptDict = (obj: PdfIndirectObject) =>
            encryptRef instanceof PdfObjectReference &&
            obj.objectNumber === encryptRef.objectNumber

        // ObjStm containers and xref streams are packaging; new ones are built.
        const containers = new Set<number>()
        for (const entry of this.getXrefEntries().values()) {
            if (entry instanceof PdfXRefStreamCompressedEntry) {
                containers.add(entry.objectStreamNumber.value)
            }
        }
        const deleted = new Set(
            this.toDelete.map((o) =>
                o instanceof PdfIndirectObject ? o.objectNumber : -1,
            ),
        )

        const queued = this.toAdd.filter(
            (o): o is PdfIndirectObject => o instanceof PdfIndirectObject,
        )
        this.assignObjectNumbers(queued)

        const byNumber = new Map<number, PdfIndirectObject>()
        for (const obj of [...this.getObjects(), ...queued]) {
            if (
                containers.has(obj.objectNumber) ||
                deleted.has(obj.objectNumber)
            )
                continue
            if (
                obj.content instanceof PdfStream &&
                (obj.content.isType('XRef') || obj.content.isType('ObjStm'))
            ) {
                continue
            }
            if (isEncryptDict(obj)) {
                if (!keepEncryption) continue
                obj.encryptable = false
            }
            byNumber.set(obj.objectNumber, obj) // queued objects win
        }
        const objects = [...byNumber.values()]

        const newXref = new PdfXrefHandler({ type: this.xrefType })
        newXref.resolver = this
        const keys = [
            'Root',
            'Info',
            'ID',
            ...(keepEncryption ? ['Encrypt'] : []),
        ]
        for (const key of keys as (keyof PdfTrailerEntries)[]) {
            const val = trailer.get(key)
            if (val) newXref.trailerDict.set(key, val as never)
        }
        for (const obj of objects) {
            newXref.size = Math.max(newXref.size, obj.objectNumber + 1)
        }

        const forObjStream = objects.filter((o) => o.isObjStmCompatible())
        const directObjects: PdfIndirectObject[] = objects.filter(
            (o) => !o.isObjStmCompatible(),
        )
        if (forObjStream.length > 0) {
            const container = new PdfIndirectObject({
                content: PdfObjStream.fromObjects(forObjStream, [
                    'FlateDecode',
                ]),
            })
            newXref.addObject(container)
            forObjStream.forEach((obj, index) => {
                newXref.entries.set(
                    obj.objectNumber,
                    new PdfXRefStreamCompressedEntry({
                        objectNumber: obj.objectNumber,
                        objectStreamNumber: container.objectNumber,
                        index,
                    }),
                )
            })
            newXref.update()
            directObjects.push(container)
        }
        for (const obj of directObjects) newXref.addObject(obj)

        const header = this.header
        const headerBytes = header
            ? new PdfObjectSerializer(0).toBytesOf(header)
            : new Uint8Array(0)
        const handler = keepEncryption ? this._securityHandler : undefined

        const objSerializer = new PdfObjectSerializer(
            headerBytes.length,
            handler,
        )
        for (const obj of directObjects) objSerializer.feed(obj)
        const objectBytes = objSerializer.toBytes()

        newXref.finalizeObjectNumber()
        newXref.update()
        const trailerBytes = new PdfObjectSerializer(
            headerBytes.length + objectBytes.length,
            handler,
        ).toBytesOf(...newXref.toTrailerSection())

        this.documentBytes = concatUint8Arrays([
            headerBytes,
            objectBytes,
            trailerBytes,
        ])
        this.xrefObject = newXref
        this._xrefEntriesCache = undefined
        // Keep the same objects so existing references and wrappers stay valid.
        this.objectCache = new Map()
        for (const obj of objects) {
            obj.setModified(false)
            this.objectCache.set(
                cacheKey(obj.objectNumber, obj.generationNumber),
                obj,
            )
        }
        this.toAdd = []
        this.pending.clear()
        this.toDelete = []
        this.offset = this.getStartXRef()
    }

    /**
     * Decrypts every object, drops the security handler and rewrites the
     * document without encryption.
     */
    removeEncryption(): void {
        this.changeEncryption(undefined)
    }

    /**
     * Switches the document to `handler` (or to no encryption). Every
     * existing object is decrypted with the current handler, the old
     * /Encrypt dictionary is dropped, and, if the file already has bytes,
     * the whole document is rewritten so all objects use the new key (an
     * incremental update cannot re-encrypt earlier revisions).
     */
    changeEncryption(handler: PdfSecurityHandler | undefined): void {
        if (handler === this._securityHandler) return
        const hasBytes = this.documentBytes.length > 0

        // Objects decrypt as they load, so load everything while the old
        // handler is still in place.
        if (hasBytes) {
            for (const obj of this.getObjects()) void obj.content
        }
        for (const obj of this.toAdd) {
            if (obj instanceof PdfIndirectObject) void obj.content
        }

        const trailer = this.getXrefObject().trailerDict
        const oldDict = trailer.get('Encrypt')
        if (oldDict instanceof PdfObjectReference) {
            const old = this.getObjectByReference(oldDict)
            if (old) this.delete(old)
        }
        trailer.delete('Encrypt')

        if (handler) {
            this.securityHandler = handler // writes a new /Encrypt dict
        } else {
            this._securityHandler = undefined
        }

        if (hasBytes) this.rewrite()
    }

    prepend(...objects: (PdfObject | PdfWrapper<any>)[]): void {
        this.enqueue(objects.map(unwrap), true)
    }

    append(...objects: (PdfObject | PdfWrapper<any>)[]): void {
        this.enqueue(objects.map(unwrap), false)
    }

    /**
     * How much of the document has been touched: objects with an in-memory
     * instance, and how many of those have actually been parsed.
     */
    getLoadStats(): { cached: number; loaded: number; total: number } {
        let loaded = 0
        for (const obj of this.objectCache.values()) {
            if (!(obj instanceof PdfIndirectObject) || obj.isLoaded()) loaded++
        }
        return {
            cached: this.objectCache.size,
            loaded,
            total: this.getXrefEntries().size,
        }
    }

    /** True if anything has been queued, edited or deleted since the last write. */
    hasChanges(): boolean {
        if (this.toAdd.length > 0 || this.toDelete.length > 0) return true
        for (const obj of this.objectCache.values()) {
            if (obj.isModified()) return true
        }
        return false
    }

    /** Objects queued for the next write, in output order. */
    pendingObjects(): PdfObject[] {
        return [...this.toAdd]
    }

    /**
     * Gives unnumbered objects their object numbers now, ahead of the write
     * that will contain them, so references to them can be written earlier.
     */
    assignObjectNumbers(objects: PdfIndirectObject[]): void {
        const xref = this.getXrefObject()
        for (const obj of objects) {
            if (!obj.inPdf()) obj.objectNumber = xref.reserveObjectNumbers(1)
        }
    }

    delete(...objects: (PdfObject | PdfWrapper<any>)[]): void {
        for (const obj of objects.map(unwrap)) {
            // Deleting something that was never written just un-queues it.
            if (
                this.pending.has(obj) &&
                !(
                    obj instanceof PdfIndirectObject &&
                    this.getXrefEntries().has(obj.objectNumber)
                )
            ) {
                if (obj instanceof PdfIndirectObject) {
                    this.objectCache.delete(
                        cacheKey(obj.objectNumber, obj.generationNumber),
                    )
                }
                this.pending.delete(obj)
                this.toAdd = this.toAdd.filter((x) => x !== obj)
                continue
            }
            this.toDelete.push(obj)
        }
    }

    toBytes(mode: 'append' | 'rewrite' = 'append'): ByteArray {
        if (mode === 'rewrite') {
            this.rewrite()
            return this.documentBytes
        }
        return this.getBytes()?.newBytes ?? this.documentBytes
    }

    /**
     * Sets the %PDF-x.y header. A new file is written with it; an existing
     * file's header cannot change in an incremental update, so it is used
     * the next time the document is rewritten.
     */
    updateHeader(comment: PdfComment): void {
        this._header = comment
    }

    /** The header this document has (or will be written with). */
    get header(): PdfComment | undefined {
        if (this._header) return this._header
        if (this.documentBytes.length === 0) return undefined
        const parsed = this.parseObject(0)
        return parsed instanceof PdfComment ? parsed : undefined
    }

    toString(): string {
        return bytesToString(this.toBytes())
    }

    tokensWithObjects(): {
        token: PdfToken
        object: PdfObject | undefined
    }[] {
        return this.getObjects().flatMap((obj) => {
            const tokens = obj.toTokens()
            if (
                tokens.length > 0 &&
                !(tokens[tokens.length - 1] instanceof PdfWhitespaceToken)
            ) {
                tokens.push(PdfWhitespaceToken.NEWLINE)
            }
            return tokens.map((token) => ({ token, object: obj }))
        })
    }

    parseObject(
        offset: number = this.offset,
        expectedObject?: new (...args: any[]) => PdfIndirectObject,
    ): PdfObject | undefined {
        const tokeniser = new PdfByteStreamTokeniser()
        const decoder = new PdfDecoder()
        let object: PdfObject | undefined
        const bytes = this.documentBytes

        // Feed growing chunks: the decoder restarts the current object on
        // every attempt, so byte-at-a-time feeding was quadratic in the
        // object's size. Doubling keeps the total work near-linear.
        let pos = offset
        let chunkSize = 256
        while (pos < bytes.length) {
            const end = Math.min(bytes.length, pos + chunkSize)
            tokeniser.feedBytes(bytes.subarray(pos, end))
            pos = end
            chunkSize = Math.min(chunkSize * 2, 1 << 20)

            for (const token of tokeniser.nextItems()) {
                decoder.feed(token)
            }

            for (const obj of decoder.nextItems()) {
                if (expectedObject && !(obj instanceof expectedObject)) {
                    continue
                }
                // Note: an upper bound on where the object ends.
                this.offset = pos
                object = this.attachResolver(obj)

                if (
                    object instanceof PdfIndirectObject &&
                    this.securityHandler &&
                    object.isEncryptable() &&
                    !this.isEncryptDictionary(object)
                ) {
                    this.securityHandler.decryptObject(object)
                }
                // Freshly parsed objects are, by definition, unmodified.
                object.setModified(false)

                return object
            }
        }

        return undefined
    }

    private findKeywordAfter(keyword: number[], fromOffset: number): number {
        const b = this.documentBytes
        const last = b.length - keyword.length
        outer: for (let i = Math.max(0, fromOffset); i <= last; i++) {
            for (let j = 0; j < keyword.length; j++) {
                if (b[i + j] !== keyword[j]) continue outer
            }
            return i
        }
        return -1
    }

    private findKeywordBefore(keyword: number[], beforeOffset: number): number {
        const b = this.documentBytes
        const start = Math.max(0, beforeOffset - keyword.length)
        for (let i = start; i >= 0; i--) {
            let match = true
            for (let j = 0; j < keyword.length; j++) {
                if (b[i + j] !== keyword[j]) {
                    match = false
                    break
                }
            }
            if (match) return i
        }
        return -1
    }

    /** The /Encrypt dictionary is never itself encrypted (§7.6.1). */
    private isEncryptDictionary(object: PdfIndirectObject): boolean {
        const ref = this.xrefObject?.trailerDict.get('Encrypt')
        return (
            ref instanceof PdfObjectReference &&
            ref.objectNumber === object.objectNumber &&
            ref.generationNumber === object.generationNumber
        )
    }

    getObjectAtOffset(offset: number): PdfObject {
        const obj = this.parseObject(offset)
        if (!obj) {
            throw new Error(`No object found at offset ${offset}`)
        }
        return obj
    }

    private getIndirectObject(
        offset: number,
        objectNumber: number,
        generationNumber: number,
    ): PdfIndirectObject {
        const key = cacheKey(objectNumber, generationNumber)
        const cached = this.objectCache.get(key)
        if (cached instanceof PdfIndirectObject) {
            return cached
        }

        const lazyObject = PdfIndirectObject.lazy(
            { objectNumber, generationNumber, offset },
            () => {
                const parsed = this.parseObject(offset)
                if (!(parsed instanceof PdfIndirectObject)) {
                    throw new Error(
                        `Expected object ${objectNumber} ${generationNumber} at offset ${offset}, got ${parsed?.objectType}`,
                    )
                }
                return parsed.content
            },
        )
        this.objectCache.set(key, lazyObject)

        return lazyObject
    }

    private attachResolver(obj: PdfObject): PdfObject {
        const seen = new Set<PdfObject>()
        const walk = (obj: PdfObject) => {
            if (seen.has(obj)) return
            seen.add(obj)

            if (
                obj instanceof PdfObjectReference &&
                !(obj instanceof PdfIndirectObject)
            ) {
                obj.resolver = this
            } else if (obj instanceof PdfStream) {
                walk(obj.header)
            } else if (obj instanceof PdfDictionary) {
                for (const [, value] of obj.entries()) {
                    if (value) walk(value)
                }
            } else if (obj instanceof PdfArray) {
                for (const item of obj.items) {
                    walk(item)
                }
            } else if (obj instanceof PdfIndirectObject) {
                walk(obj.content)
            }
        }

        walk(obj)
        return obj
    }

    getStartXRef(): number {
        const sByte = 0x73 // 's'
        const tByte = 0x74 // 't'
        const aByte = 0x61 // 'a'

        this.offset = this.documentBytes.length - 1

        while (this.offset >= 0) {
            if (
                this.documentBytes[this.offset] === sByte &&
                this.documentBytes[this.offset + 1] === tByte &&
                this.documentBytes[this.offset + 2] === aByte
            ) {
                const obj = this.parseObject()
                if (obj instanceof PdfStartXRef) {
                    return obj.offset.value
                }
            }
            this.offset--
        }

        throw new Error('StartXRef not found')
    }

    /**
     * Returns the newest xref section, parsing it (and linking the whole Prev
     * chain via {@link PdfXrefHandler.prev}) on first access.
     */
    getXrefObject(): PdfXrefHandler {
        if (this.xrefObject) {
            return this.xrefObject
        }

        const latest = this.parseXrefAt(this.offset)
        if (
            !latest.trailerDict.get('Root') &&
            !latest.trailerDict.get('Size')
        ) {
            throw new Error(
                `Missing trailer for xref section at offset ${this.offset}`,
            )
        }

        // Link the Prev chain once, newest to oldest. A broken older section
        // only hides older objects, so stop rather than fail the whole load.
        const seen = new Set<number>([latest.offset.resolve()])
        let current = latest
        while (true) {
            const prevOffset = current.trailerDict.get('Prev')?.value
            if (prevOffset === undefined || seen.has(prevOffset)) break
            seen.add(prevOffset)
            try {
                const prev = this.parseXrefAt(prevOffset)
                current.prev = prev
                current = prev
            } catch (e) {
                console.warn(
                    `pdf-lite: ignoring unreadable xref section at offset ${prevOffset}: ${(e as Error).message}`,
                )
                break
            }
        }

        this.xrefObject = latest
        this.attachResolverToDict(latest.trailerDict)
        return latest
    }

    private attachResolverToDict(dict: PdfDictionary<any>): void {
        for (const [, value] of dict.entries()) {
            if (
                value instanceof PdfObjectReference &&
                !(value instanceof PdfIndirectObject)
            ) {
                value.resolver = this
            }
        }
    }

    /** Parses the xref section (table + trailer, or xref stream) at `offset`. */
    private parseXrefAt(offset: number): PdfXrefHandler {
        const obj = this.parseObject(offset)
        if (!obj) throw new Error(`No xref object at offset ${offset}`)

        let xref: PdfXrefHandler
        if (obj instanceof PdfIndirectObject) {
            if (!(obj.content instanceof PdfStream)) {
                throw new Error(
                    'Expected xref stream, got ' + obj.content.objectType,
                )
            }
            xref = new PdfXrefHandler({
                type: 'stream',
                object: obj,
                trailerDict: obj.content.header,
            })
        } else if (obj instanceof PdfXRefTable) {
            // The trailer follows the table it belongs to.
            const trailerKeyword = [0x74, 0x72, 0x61, 0x69, 0x6c, 0x65, 0x72]
            const trailerOff = this.findKeywordAfter(trailerKeyword, offset)
            const trailer =
                trailerOff !== -1 ? this.parseObject(trailerOff) : undefined
            if (!(trailer instanceof PdfTrailer)) {
                throw new Error(
                    `Expected trailer after xref table at offset ${offset}`,
                )
            }
            xref = new PdfXrefHandler({
                type: 'table',
                object: obj,
                trailerDict: trailer.dict,
            })

            // Hybrid-reference file (§7.5.8.4): entries in the XRefStm stream
            // take precedence over the table for the same revision.
            const xrefStm = trailer.dict.get('XRefStm')?.value
            if (typeof xrefStm === 'number') {
                try {
                    const stm = this.parseXrefAt(xrefStm)
                    for (const [num, entry] of stm.entries) {
                        const existing = xref.entries.get(num)
                        if (
                            !existing ||
                            (existing instanceof PdfXRefTableEntry &&
                                !existing.inUse)
                        ) {
                            xref.entries.set(num, entry)
                        }
                    }
                } catch (e) {
                    console.warn(
                        `pdf-lite: ignoring unreadable XRefStm at offset ${xrefStm}: ${(e as Error).message}`,
                    )
                }
            }
        } else {
            throw new Error(
                'Expected xref table or stream, got ' + obj.objectType,
            )
        }
        // Fix tokenizer-relative offset to absolute document position
        xref.offset = new Ref(offset)
        xref.resolver = this
        return xref
    }

    /**
     * Merged view of all xref sections: for each object number, the entry
     * from the newest revision that mentions it.
     */
    getXrefEntries(): Map<number, PdfXRefStreamEntry> {
        if (this._xrefEntriesCache) return this._xrefEntriesCache

        const entries = new Map<number, PdfXRefStreamEntry>()
        let xref: PdfXrefHandler | undefined = this.getXrefObject()
        const seen = new Set<PdfXrefHandler>()
        while (xref && !seen.has(xref)) {
            seen.add(xref)
            for (const entry of xref.entriesValues) {
                const num = entry.objectNumber.value
                if (!entries.has(num)) {
                    entries.set(num, entry)
                }
            }
            xref = xref.prev
        }
        this._xrefEntriesCache = entries
        return entries
    }

    getObjects(): PdfIndirectObject[] {
        const results: PdfIndirectObject[] = []
        for (const entry of this.getXrefEntries().values()) {
            if (entry instanceof PdfXRefStreamCompressedEntry) {
                const obj = this.getObjectByReference({
                    objectNumber: entry.objectNumber.value,
                    generationNumber: 0,
                })
                if (obj) results.push(obj)
                continue
            }
            if (entry instanceof PdfXRefTableEntry && !entry.inUse) continue
            results.push(
                this.getIndirectObject(
                    entry.byteOffset.value,
                    entry.objectNumber.value,
                    entry.generationNumber.value,
                ),
            )
        }
        return results
    }

    getObjectByReference(ref: {
        objectNumber: number
        generationNumber?: number
    }): PdfIndirectObject | undefined {
        // Objects already in memory, including queued (not yet written) ones.
        const cached = this.objectCache.get(
            cacheKey(ref.objectNumber, ref.generationNumber ?? 0),
        )
        if (cached instanceof PdfIndirectObject) return cached

        const entries = this.getXrefEntries()
        const entry = entries.get(ref.objectNumber)
        if (!entry) {
            return undefined
        }

        if (entry instanceof PdfXRefTableEntry) {
            if (!entry.inUse) return undefined
            const offset = entry.byteOffset.value
            // Normalize generationNumber: default to entry's gen or 0 so cache keys are consistent
            const gen = ref.generationNumber ?? entry.generationNumber.value
            return this.getIndirectObject(offset, ref.objectNumber, gen)
        } else if (entry instanceof PdfXRefStreamCompressedEntry) {
            const key = cacheKey(ref.objectNumber, 0)
            if (this.objectCache.has(key)) {
                return this.objectCache.get(key) as PdfIndirectObject
            }
            const streamObj = this.getObjectByReference({
                objectNumber: entry.objectStreamNumber.value,
                generationNumber: 0,
            })
            if (!streamObj) return undefined
            const objStream = streamObj.content
                .as(PdfStream)
                ?.parseAs(PdfObjStream)
            if (!objStream) return undefined
            // Cache all objects from the stream at once to avoid re-decompressing,
            // but only objects whose current xref entry still points to THIS stream
            // (objects from older revisions of the same stream must not overwrite
            // entries that were superseded by newer revisions).
            for (const obj of objStream.getObjects()) {
                const objKey = cacheKey(obj.objectNumber, 0)
                if (!this.objectCache.has(objKey)) {
                    const objEntry = entries.get(obj.objectNumber)
                    if (
                        objEntry instanceof PdfXRefStreamCompressedEntry &&
                        objEntry.objectStreamNumber.value ===
                            entry.objectStreamNumber.value
                    ) {
                        this.attachResolver(obj)
                        obj.setModified(false)
                        this.objectCache.set(objKey, obj)
                    }
                }
            }
            return this.objectCache.get(key) as PdfIndirectObject | undefined
        }

        return undefined
    }

    [Symbol.iterator]() {
        return this.getObjects()[Symbol.iterator]()
    }
}

/** @deprecated Use PdfObjectManager */
export const PdfLazyObjectManager = PdfObjectManager
