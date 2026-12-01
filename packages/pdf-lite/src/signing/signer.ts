import { PdfObjectReference } from '../core/objects/pdf-object-reference.js'
import { ByteArray } from '../types.js'
import { concatUint8Arrays } from '../utils/concatUint8Arrays.js'
import { PdfDocumentSecurityStoreObject } from './document-security-store.js'
import {
    PdfSignatureObject,
    PdfSignatureDictionary,
} from './signatures/index.js'
import {
    PdfSignatureVerificationResult,
    CertificateValidationOptions,
    PdfSignatureSubType,
} from './types.js'
import { PdfNumber } from '../core/objects/pdf-number.js'
import { PdfIndirectObject } from '../core/objects/pdf-indirect-object.js'
import { PdfDictionary } from '../core/objects/pdf-dictionary.js'
import { PdfArray } from '../core/objects/pdf-array.js'
import { PdfObject } from '../core/objects/pdf-object.js'
import { PdfNameToken } from '../core/tokens/name-token.js'
import { PdfCommentToken } from '../core/tokens/comment-token.js'
import { PdfDocument } from '../pdf/pdf-document.js'
import { PdfToken } from '../core/tokens/token.js'
import { PdfHexadecimalToken } from '../core/tokens/hexadecimal-token.js'
/**
 * Result of verifying all signatures in a this.document.
 */
export type PdfDocumentVerificationResult = {
    /** Whether all signatures in the document are valid. */
    valid: boolean
    /** Individual signature verification results. */
    signatures: {
        /** The signature subfilter type. */
        type: PdfSignatureSubType
        /** Index of the signature in the this.document. */
        index: number
        /** The signature object. */
        signature: PdfSignatureObject
        /** The verification result. */
        result: PdfSignatureVerificationResult
    }[]
}

/**
 * Handles digital signing operations for PDF documents.
 * Processes signature objects and optionally stores revocation information in the DSS.
 *
 * @example
 * ```typescript
 * const signer = new PdfSigner()
 * const signedDoc = await signer.sign(document)
 * ```
 */
export class PdfSigner {
    /** The PDF document to be signed. */
    document: PdfDocument
    /** Whether to use the Document Security Store for revocation information. */
    useDocumentSecurityStore: boolean = true

    constructor(options: {
        useDocumentSecurityStore?: boolean
        document: PdfDocument
    }) {
        this.document = options.document
        if (options?.useDocumentSecurityStore !== undefined) {
            this.useDocumentSecurityStore = options.useDocumentSecurityStore
        }
    }

    /**
     * Signs all signature objects in the this.document.
     * Computes byte ranges, generates signatures, and optionally adds revocation info to DSS.
     *
     * @param document - The PDF document to sign.
     * @returns The signed this.document.
     */
    async sign(): Promise<void> {
        const manager = this.document.objectManager

        // Signatures added since the last write. Signatures from earlier
        // revisions are already signed and must not be touched.
        const pending = manager
            .pendingObjects()
            .filter((x): x is PdfIndirectObject =>
                PdfSignatureObject.isSignatureDictionary(x),
            )
        if (pending.length === 0) return

        // Each signature gets its own revision so its /ByteRange covers
        // everything written before it (including earlier signatures).
        // Number them now and hold them back, so references to them (e.g. a
        // field's /V) can be written in earlier revisions without pulling
        // the signature itself in early.
        manager.delete(...pending)
        manager.assignObjectNumbers(pending)

        const dss = this.useDocumentSecurityStore
            ? this.findDocumentSecurityStore()
            : undefined

        for (const raw of pending) {
            const signature = PdfSignatureObject.fromIndirectObject(raw)
            raw.compressed = false
            manager.append(raw)

            // First pass: placeholder /Contents, to find where it lands.
            const draft = this.document.toBytes()
            const { start, end } = PdfSigner.locateContents(
                draft,
                raw.offset.resolve(),
            )
            signature.setByteRange([0, start, end, draft.length - end])

            // Second pass: ByteRange filled in (fixed width, same length).
            const bytes = this.document.toBytes()
            if (bytes.length !== draft.length) {
                throw new Error(
                    'Signing failed: document length changed after setting /ByteRange',
                )
            }
            const toSign = concatUint8Arrays([
                bytes.slice(0, start),
                bytes.slice(end),
            ])

            const { signedBytes, revocationInfo } = await signature.sign({
                bytes: toSign,
                embedRevocationInfo: !dss,
            })
            signature.setSignedBytes(signedBytes)
            if (dss && revocationInfo) {
                dss.addRevocationInfo(revocationInfo)
            }

            this.document.startNewRevision()
        }

        if (dss && !dss.isEmpty()) {
            this.setDocumentSecurityStore(dss)
        }
    }

    /**
     * Finds the `<...>` hex string of /Contents in the signature object
     * written at `objectOffset`. Returns the byte span including the angle
     * brackets, which is the part /ByteRange excludes.
     */
    private static locateContents(
        bytes: ByteArray,
        objectOffset: number,
    ): { start: number; end: number } {
        const key = [0x2f, 0x43, 0x6f, 0x6e, 0x74, 0x65, 0x6e, 0x74, 0x73] // /Contents
        const endobj = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a] // endobj
        const matchAt = (i: number, pattern: number[]) =>
            pattern.every((c, j) => bytes[i + j] === c)

        for (let i = objectOffset; i < bytes.length; i++) {
            if (matchAt(i, endobj)) break
            if (!matchAt(i, key)) continue
            // /Contents must be followed by a delimiter, not e.g. /ContentsX
            let j = i + key.length
            while (j < bytes.length && bytes[j] !== 0x3c) {
                if (bytes[j] > 0x20) break
                j++
            }
            if (bytes[j] !== 0x3c) continue // '<'
            let k = j + 1
            while (k < bytes.length && bytes[k] !== 0x3e) k++ // '>'
            return { start: j, end: k + 1 }
        }
        throw new Error(
            `Signing failed: no /Contents placeholder in signature at offset ${objectOffset}`,
        )
    }

    /** The catalog's existing /DSS, or a new (empty) one. */
    private findDocumentSecurityStore(): PdfDocumentSecurityStoreObject {
        const ref = this.document.root.content
            .get('DSS')
            ?.as(PdfObjectReference)
        return ref
            ? ref.resolve(PdfDocumentSecurityStoreObject)
            : new PdfDocumentSecurityStoreObject()
    }

    /**
     * Instantiates the appropriate signature object based on SubFilter type.
     *
     * @param signatureDict - The signature dictionary.
     * @returns A properly typed PdfSignatureObject subclass.
     */
    static instantiateSignatureObject(
        signatureDict: PdfIndirectObject<PdfSignatureDictionary>,
    ): PdfSignatureObject {
        return PdfSignatureObject.fromIndirectObject(signatureDict)
    }

    /**
     * Verifies all signatures in the this.document.
     * First serializes the document to bytes and reloads it to ensure signatures
     * are properly deserialized into the correct classes before verification.
     * Then searches for signature objects, computes their byte ranges, and verifies each one.
     *
     * @param document - The PDF document to verify.
     * @param options - Optional verification options.
     * @returns The verification result for all signatures.
     *
     * @example
     * ```typescript
     * const signer = new PdfSigner()
     * const result = await signer.verify(document)
     * if (result.valid) {
     *     console.log('All signatures are valid')
     * } else {
     *     result.signatures.forEach(sig => {
     *         if (!sig.result.valid) {
     *             console.log(`Signature ${sig.index} invalid:`, sig.result.reasons)
     *         }
     *     })
     * }
     * ```
     */
    async verify(options?: {
        certificateValidation?: CertificateValidationOptions | boolean
    }): Promise<PdfDocumentVerificationResult> {
        const documentBytes = this.document.toBytes()

        const results: PdfDocumentVerificationResult['signatures'] = []
        let allValid = true
        const documentObjects = this.document.objects

        for (let i = 0; i < documentObjects.length; i++) {
            const obj = documentObjects[i]

            if (!(obj instanceof PdfIndirectObject)) {
                continue
            }

            if (!(obj.content instanceof PdfDictionary)) {
                continue
            }

            // Check if this is a signature dictionary by looking for Type = /Sig or SubFilter
            const typeEntry = obj.content.get('Type')
            const subFilterEntry = obj.content.get('SubFilter')

            // A signature can be identified by Type=/Sig or by having a SubFilter entry
            const isSignature =
                (typeEntry && typeEntry.toString() === '/Sig') ||
                (subFilterEntry &&
                    subFilterEntry.toString().startsWith('/adbe.')) ||
                subFilterEntry?.toString().startsWith('/ETSI.')

            if (!isSignature) {
                continue
            }

            const signatureDict =
                obj as PdfIndirectObject<PdfSignatureDictionary>

            const subFilter = signatureDict.content.get('SubFilter')!.value

            // Instantiate the correct signature type
            const signature =
                PdfSigner.instantiateSignatureObject(signatureDict)

            // Get the ByteRange from the signature dictionary
            const byteRangeEntry = signatureDict.content.get('ByteRange')
            if (!byteRangeEntry) {
                results.push({
                    type: subFilter,
                    index: i,
                    signature,
                    result: {
                        valid: false,
                        reasons: ['Signature is missing ByteRange entry'],
                    },
                })
                allValid = false
                continue
            }

            // Extract the byte range values
            const byteRangeArray = byteRangeEntry.as(PdfArray)
            if (!byteRangeArray) {
                results.push({
                    type: subFilter,
                    index: i,
                    signature,
                    result: {
                        valid: false,
                        reasons: ['ByteRange is not an array'],
                    },
                })
                allValid = false
                continue
            }

            const byteRange = byteRangeArray.items.map((item: PdfObject) => {
                if (item instanceof PdfNumber) {
                    return item.value
                }
                return 0
            })

            if (byteRange.length !== 4) {
                results.push({
                    type: subFilter,
                    index: i,
                    signature,
                    result: {
                        valid: false,
                        reasons: ['Invalid ByteRange format'],
                    },
                })
                allValid = false
                continue
            }

            // Compute the bytes that were signed (excluding the signature contents)
            const signedBytes = concatUint8Arrays([
                documentBytes.slice(byteRange[0], byteRange[0] + byteRange[1]),
                documentBytes.slice(byteRange[2], byteRange[2] + byteRange[3]),
            ])

            // Verify the signature
            const result = await signature.verify({
                bytes: signedBytes,
                certificateValidation: options?.certificateValidation,
            })

            results.push({
                type: subFilter,
                index: i,
                signature,
                result,
            })

            if (!result.valid) {
                allValid = false
            }
        }

        return {
            valid: allValid,
            signatures: results,
        }
    }

    /**
     * Sets the Document Security Store (DSS) for the this.document.
     * Used for long-term validation of digital signatures.
     *
     * @param dss - The Document Security Store object to set
     * @throws Error if the document has no root dictionary
     */
    setDocumentSecurityStore(dss: PdfDocumentSecurityStoreObject): void {
        const root = this.document.root
        if (!root?.content) {
            throw new Error('Cannot set DSS - document has no root dictionary')
        }

        // Add DSS in a new incremental revision so it doesn't change
        // byte positions in earlier revisions (which have signed ByteRanges).
        this.document.startNewRevision()

        // Point the catalog at the DSS; the edited catalog is written in
        // this revision.
        root.content.set('DSS', dss.reference)
        this.document.add(dss)
    }
}
