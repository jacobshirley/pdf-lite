import { PdfWrapper, wrap, unwrap } from '../core/objects/pdf-wrapper.js'
import { PdfDictionary } from '../core/objects/pdf-dictionary.js'
import { PdfArray } from '../core/objects/pdf-array.js'
import { PdfString } from '../core/objects/pdf-string.js'
import { PdfObjectReference } from '../core/objects/pdf-object-reference.js'
import { PdfIndirectObject } from '../core/objects/pdf-indirect-object.js'
import { PdfBoolean } from '../core/objects/pdf-boolean.js'
import { PdfNumber } from '../core/objects/pdf-number.js'
import { PdfFormField } from './fields/pdf-form-field.js'
// Import subclasses to trigger static registration blocks
import './fields/pdf-text-form-field.js'
import './fields/pdf-button-form-field.js'
import './fields/pdf-choice-form-field.js'
import './fields/pdf-signature-form-field.js'
import { PdfDefaultResourcesDictionary } from '../annotations/pdf-default-resources.js'
import { buildEncodingMap } from '../utils/decodeWithFontEncoding.js'
import { PdfXfaForm } from './xfa/pdf-xfa-form.js'
import type { PdfJsEngine, PdfJsEvent } from './js/pdf-js-engine.js'

export class PdfAcroForm<
    T extends Record<string, string> = Record<string, string>,
> extends PdfWrapper<
    PdfDictionary<{
        Fields: PdfArray<PdfObjectReference> | PdfObjectReference
        NeedAppearances?: PdfBoolean
        SigFlags?: PdfNumber
        CO?: PdfArray<PdfObjectReference>
        DR?: PdfDefaultResourcesDictionary
        DA?: PdfString
        Q?: PdfNumber
        XFA?: PdfArray<PdfObjectReference>
    }>
> {
    constructor(options?: PdfIndirectObject) {
        super(
            options ??
                new PdfIndirectObject({
                    content: new PdfDictionary(),
                }),
        )
    }

    get needAppearances(): boolean {
        return (
            this.content.get('NeedAppearances')?.as(PdfBoolean)?.value ?? false
        )
    }

    set needAppearances(value: boolean) {
        this.content.set('NeedAppearances', new PdfBoolean(value))
    }

    get signatureFlags(): number {
        return this.content.get('SigFlags')?.as(PdfNumber)?.value ?? 0
    }

    set signatureFlags(flags: number) {
        this.content.set('SigFlags', new PdfNumber(flags))
    }

    get defaultAppearance(): string | null {
        return this.content.get('DA')?.as(PdfString)?.value ?? null
    }

    set defaultAppearance(da: string) {
        this.content.set('DA', new PdfString(da))
    }

    get defaultQuadding(): number {
        return this.content.get('Q')?.as(PdfNumber)?.value ?? 0
    }

    set defaultQuadding(q: number) {
        this.content.set('Q', new PdfNumber(q))
    }

    get defaultResources(): PdfDefaultResourcesDictionary | null {
        return this.content.get('DR')?.as(PdfDictionary) ?? null
    }

    set defaultResources(resources: PdfDefaultResourcesDictionary | null) {
        if (resources === null) {
            this.content.delete('DR')
        } else {
            this.content.set('DR', resources)
        }
    }

    get fields(): ReadonlyArray<PdfFormField> {
        const result: PdfFormField[] = []
        const seen = new Set<string>()
        const collect = (refs: PdfObjectReference[]) => {
            for (const ref of refs) {
                const key = ref.key
                if (seen.has(key)) continue
                seen.add(key)
                const resolved = ref.resolve()
                if (!(resolved?.content instanceof PdfDictionary)) continue
                const dict = resolved.content
                const tEntry = dict.get('T')
                const tValue = tEntry instanceof PdfString ? tEntry.value : null
                const hasFt = dict.has('FT')
                if (tValue) {
                    const field = PdfFormField.create(resolved)
                    field.form = this
                    result.push(field)
                }
                // Only recurse into Kids for non-terminal (group) fields — those
                // without FT. Terminal fields may have Kids that are pure widget
                // annotations (no T) which would produce duplicate names.
                if (!hasFt) {
                    const kids = dict.get('Kids')
                    if (kids instanceof PdfArray && kids.items.length > 0) {
                        collect(kids.items as PdfObjectReference[])
                    }
                }
            }
        }
        const fieldsRaw = this.content.get('Fields')
        const resolvedFields =
            fieldsRaw instanceof PdfObjectReference
                ? fieldsRaw.resolve()?.content
                : fieldsRaw
        collect(
            resolvedFields instanceof PdfArray
                ? (resolvedFields.items as PdfObjectReference[])
                : [],
        )
        return result
    }

    addField(...fields: PdfFormField[]): void {
        const content = this.content
        const fieldsRaw = content.get('Fields')
        let fieldsArray: PdfArray<PdfObjectReference> =
            fieldsRaw instanceof PdfObjectReference
                ? (fieldsRaw.resolve()?.content as PdfArray<PdfObjectReference>)
                : (fieldsRaw as PdfArray<PdfObjectReference>)
        if (!fieldsArray) {
            fieldsArray = new PdfArray<PdfObjectReference>()
            content.set('Fields', fieldsArray)
        }
        for (const field of fields) {
            fieldsArray.items.push(field.reference)
            this._addWidgetToPage(field)

            // Also register any child widgets (e.g. radio button group kids)
            for (const child of field.children) {
                this._addWidgetToPage(child)
            }
        }
    }

    private _addWidgetToPage(field: PdfFormField): void {
        const page = field.page
        if (!page) return
        const annots = page.annotations
        // Unregistered fields all share key "-1/0", so compare by object
        // identity (via resolve()) rather than by key.
        const alreadyPresent = annots.items.some((r) => {
            if (!(r instanceof PdfObjectReference)) return false
            try {
                return field.is(r.resolve())
            } catch {
                return false
            }
        })
        if (!alreadyPresent) {
            annots.items.push(field.reference)
        }
    }

    set fields(newFields: PdfFormField[]) {
        this.content.set('Fields', PdfArray.refs(newFields))
    }

    setValues(values: Partial<T>): void {
        for (const field of this.fields) {
            const name = field.name
            if (name in values && values[name] !== undefined) {
                const result = this._fireValidate(field, values[name])
                if (!result.rc) continue
                field.value = result.value
            }
        }
        this._fireCalculate()
    }

    importData(fields: T): void {
        for (const field of this.fields) {
            const name = field.name
            if (name && name in fields) {
                const saved = field.defaultGenerateAppearance
                field.defaultGenerateAppearance = false
                field.value = fields[name]
                field.defaultGenerateAppearance = saved
            }
        }
    }

    private _fireValidate(
        field: PdfFormField,
        value: string,
    ): { rc: boolean; value: string } {
        const validateAction = field.actions?.validate
        if (!validateAction?.code) return { rc: true, value }
        const event: PdfJsEvent = {
            fieldName: field.name,
            value,
            willCommit: true,
            rc: true,
        }
        validateAction.execute(event)
        return { rc: event.rc, value: event.value }
    }

    private _fireCalculate(): void {
        const co = this.content.get('CO')
        if (!(co instanceof PdfArray)) return
        const allFields = this.fields
        const fieldsByObjNum = new Map<number, PdfFormField>()
        for (const field of allFields) {
            if (field.objectNumber != null) {
                fieldsByObjNum.set(field.objectNumber, field)
            }
        }
        for (const item of co.items) {
            if (!(item instanceof PdfObjectReference)) continue
            const resolved = item.resolve()
            if (!resolved) continue
            const field = fieldsByObjNum.get(resolved.objectNumber)
            if (!field) continue
            const calcAction = field.actions?.calculate
            if (!calcAction?.code) continue
            const event: PdfJsEvent = {
                fieldName: field.name,
                value: field.value,
                rc: true,
            }
            calcAction.execute(event)
            if (event.rc && event.value !== field.value) {
                field.value = event.value
            }
        }
    }

    exportData(): Partial<T> {
        const result: any = {}
        for (const field of this.fields) {
            const name = field.name
            if (name) {
                result[name] = field.value
            }
        }
        return result
    }

    jsEngine?: PdfJsEngine

    fontEncodingMaps: Map<string, Map<number, string>> = new Map()

    getFontEncodingMap(fontName: string): Map<number, string> | null {
        if (this.fontEncodingMaps.has(fontName)) {
            return this.fontEncodingMaps.get(fontName)!
        }

        const dr = this.defaultResources
        const fontRaw = dr?.get('Font')
        let fontDict: PdfDictionary | undefined
        if (fontRaw instanceof PdfObjectReference) {
            const resolved = fontRaw.resolve()?.content
            if (resolved instanceof PdfDictionary) fontDict = resolved
        } else if (fontRaw instanceof PdfDictionary) {
            fontDict = fontRaw
        }
        if (!fontDict) return null

        const fontEntry = fontDict.get(fontName)
        if (!fontEntry) return null

        let fontObj: PdfDictionary | undefined
        if (fontEntry instanceof PdfObjectReference) {
            const resolved = fontEntry.resolve()
            if (resolved?.content instanceof PdfDictionary) {
                fontObj = resolved.content
            }
        } else if (fontEntry instanceof PdfDictionary) {
            fontObj = fontEntry
        }

        if (!fontObj) return null

        let encObj = fontObj.get('Encoding')
        if (encObj instanceof PdfObjectReference) {
            encObj = encObj.resolve()?.content
        }

        const encDict = encObj instanceof PdfDictionary ? encObj : undefined
        const diffs = encDict?.get('Differences')?.as(PdfArray)
        if (!diffs) return null

        const map = buildEncodingMap(diffs)
        if (map) {
            this.fontEncodingMaps.set(fontName, map)
        }
        return map
    }

    get xfa(): PdfXfaForm | null {
        const xfaEntry = this.content.get('XFA')
        if (!xfaEntry) return null

        if (!(xfaEntry instanceof PdfArray)) {
            return null
        }

        return new PdfXfaForm(xfaEntry)
    }
}
