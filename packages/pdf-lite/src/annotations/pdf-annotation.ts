import { PdfWrapper, wrap, unwrap } from '../core/objects/pdf-wrapper.js'
import { PdfDictionary } from '../core/objects/pdf-dictionary.js'
import { PdfIndirectObject } from '../core/objects/pdf-indirect-object.js'
import { PdfObjectReference } from '../core/objects/pdf-object-reference.js'
import { PdfArray } from '../core/objects/pdf-array.js'
import { PdfNumber } from '../core/objects/pdf-number.js'
import { PdfAnnotationFlags } from './pdf-annotation-flags.js'
import { PdfName } from '../core/objects/pdf-name.js'
import { PdfString } from '../core/objects/pdf-string.js'
import { PdfPage } from '../pdf/pdf-page.js'

export type PdfAppearanceStreamDictionary = PdfDictionary<{
    N: PdfObjectReference | PdfDictionary
    R?: PdfObjectReference | PdfDictionary
    D?: PdfObjectReference | PdfDictionary
}>

/**
 * Base class for all PDF annotations.
 */
export class PdfAnnotation extends PdfWrapper<
    PdfDictionary<{
        Type: PdfName
        Subtype: PdfName
        AS: PdfName
        Ff: PdfNumber
        FT: PdfName
        T: PdfString
        DV: PdfString | PdfName
        V: PdfString | PdfName | PdfObjectReference
        DA: PdfString
        DR: PdfDictionary | PdfObjectReference
        Opt: PdfArray<PdfString | PdfArray<PdfString>> | PdfObjectReference
        MaxLen: PdfNumber
        Q: PdfNumber
        Kids: PdfArray<PdfObjectReference>
        Rect: PdfArray<PdfNumber>
        F: PdfNumber
        AP?: PdfAppearanceStreamDictionary | PdfObjectReference
        BS?: PdfDictionary
        P?: PdfObjectReference
        Parent?: PdfObjectReference
        A?: PdfDictionary<{
            Type?: PdfName
            S?: PdfName
            D?: PdfArray | PdfDictionary
            T?: PdfString
            F?: PdfNumber
            Win?: PdfDictionary
            JS?: PdfString
        }>
        AA?: PdfDictionary<{
            D?: PdfObjectReference | PdfDictionary
            U?: PdfObjectReference | PdfDictionary
            Fo?: PdfObjectReference | PdfDictionary
            Bl?: PdfObjectReference | PdfDictionary
            PO?: PdfObjectReference | PdfDictionary
            K?: PdfObjectReference | PdfDictionary
            V?: PdfObjectReference | PdfDictionary
            C?: PdfObjectReference | PdfDictionary
            F?: PdfObjectReference | PdfDictionary
        }>
    }>
> {
    /**
     * A view of /F. Reading flags never edits the dictionary; changing a
     * flag writes the new value back to /F.
     */
    private get flags_(): PdfAnnotationFlags {
        const current = this.content.get('F')
        if (current instanceof PdfAnnotationFlags) return current
        const flags = new PdfAnnotationFlags(current?.as(PdfNumber)?.value ?? 0)
        flags.onFlagsChange = (f) => this.content.set('F', f)
        return flags
    }

    constructor(options?: { other?: PdfIndirectObject | PdfWrapper<any> }) {
        super(
            options?.other ??
                new PdfIndirectObject({ content: new PdfDictionary() }),
        )
        // A brand-new annotation starts with explicit (empty) flags.
        if (!options?.other) {
            this.content.set('F', new PdfAnnotationFlags(0))
        }
    }

    get rect(): [number, number, number, number] | null {
        const rectArray = this.content.get('Rect')?.as(PdfArray<PdfNumber>)
        if (!rectArray) return null
        return rectArray.items.map((num) => num.value) as [
            number,
            number,
            number,
            number,
        ]
    }

    set rect(rect: [number, number, number, number] | null) {
        if (rect === null) {
            this.content.delete('Rect')
            return
        }
        const rectArray = new PdfArray<PdfNumber>(
            rect.map((num) => new PdfNumber(num)),
        )
        this.content.set('Rect', rectArray)
        this.updateAppearance()
    }

    get annotationFlags(): number {
        return this.flags_.annotationFlags
    }

    set annotationFlags(flags: number) {
        this.flags_.annotationFlags = flags
    }

    get invisible(): boolean {
        return this.flags_.invisible
    }

    set invisible(value: boolean) {
        this.flags_.invisible = value
    }

    get hidden(): boolean {
        return this.flags_.hidden
    }

    set hidden(value: boolean) {
        this.flags_.hidden = value
    }

    get print(): boolean {
        return this.flags_.print
    }

    set print(value: boolean) {
        this.flags_.print = value
    }

    get noZoom(): boolean {
        return this.flags_.noZoom
    }

    set noZoom(value: boolean) {
        this.flags_.noZoom = value
    }

    get noRotate(): boolean {
        return this.flags_.noRotate
    }

    set noRotate(value: boolean) {
        this.flags_.noRotate = value
    }

    get noView(): boolean {
        return this.flags_.noView
    }

    set noView(value: boolean) {
        this.flags_.noView = value
    }

    get locked(): boolean {
        return this.flags_.locked
    }

    set locked(value: boolean) {
        this.flags_.locked = value
    }

    get borderWidth(): number {
        const bs = this.content.get('BS')?.as(PdfDictionary)
        if (bs) {
            return bs.get('W')?.as(PdfNumber)?.value ?? 1
        }
        return 0
    }

    set borderWidth(width: number) {
        let bs = this.content.get('BS')?.as(PdfDictionary)
        if (!bs) {
            bs = new PdfDictionary()
            bs.set('S', new PdfName('S')) // Solid style
            this.content.set('BS', bs)
        }
        bs.set('W', new PdfNumber(width))
        this.updateAppearance()
    }

    get appearanceStreamDict(): PdfAppearanceStreamDictionary | null {
        const apDict = this.content.get('AP')
        if (!apDict) return null

        if (apDict instanceof PdfObjectReference) {
            const resolved = apDict.resolve()
            if (resolved.content instanceof PdfDictionary) {
                return resolved.content as PdfAppearanceStreamDictionary
            } else {
                throw new Error('Invalid AP reference: not a dictionary')
            }
        } else if (apDict instanceof PdfDictionary) {
            return apDict as PdfAppearanceStreamDictionary
        } else {
            throw new Error(
                'Invalid AP entry: must be a dictionary or reference',
            )
        }
    }

    set appearanceStreamDict(dict: PdfAppearanceStreamDictionary | null) {
        if (dict === null) {
            this.content.delete('AP')
            return
        }
        this.content.set('AP', dict)
    }

    get parentRef(): PdfObjectReference | null {
        const ref = this.content.get('P')?.as(PdfObjectReference)
        return ref ?? null
    }

    set parentRef(ref: PdfObjectReference | null) {
        if (ref === null) {
            this.content.delete('P')
        } else {
            this.content.set('P', ref)
        }
    }

    get page(): PdfPage | null {
        return this.parentRef?.resolve(PdfPage) ?? null
    }

    updateAppearance() {
        // Base annotation doesn't have a default appearance, but subclasses can override this method to regenerate it when properties change
    }
}
