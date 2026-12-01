import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { PdfDocument } from '../../src/pdf/pdf-document'
import { PdfPage } from '../../src/pdf/pdf-page'
import { PdfObjectReference } from '../../src/core/objects/pdf-object-reference'
import { wrap } from '../../src/core/objects/pdf-wrapper'

const fixture = (name: string) =>
    new Uint8Array(readFileSync(`./test/unit/fixtures/${name}`))

describe('lazy loading', () => {
    it('parses almost nothing when a document is opened', async () => {
        const doc = await PdfDocument.fromBytes([
            fixture('CA_BC_PST_Registration.pdf'),
        ])
        const stats = doc.objectManager.getLoadStats()
        expect(stats.total).toBeGreaterThan(1000)
        expect(stats.loaded).toBeLessThanOrEqual(2)
    })

    it('loads only the objects a getter needs', async () => {
        const doc = await PdfDocument.fromBytes([
            fixture('CA_BC_PST_Registration.pdf'),
        ])
        expect(doc.pages.count).toBe(4)
        expect(doc.objectManager.getLoadStats().loaded).toBeLessThanOrEqual(10)
    })

    it('reading pages and fields does not modify the document', async () => {
        const bytes = fixture('CA_BC_PST_Registration.pdf')
        const doc = await PdfDocument.fromBytes([bytes])

        const fields = doc.acroform!.fields
        expect(fields.length).toBeGreaterThan(100)
        for (const field of fields) {
            void field.name
            void field.value
            void field.rect
        }
        for (const page of doc.pages) {
            void page.mediaBox
            void page.annotations
        }

        expect(doc.isModified()).toBe(false)
        expect(doc.toBytes()).toEqual(bytes)
    })

    it('saves an untouched encrypted document unchanged', async () => {
        const bytes = fixture('encrypted_v1/basic-aes-256.pdf')
        const doc = await PdfDocument.fromBytes([bytes], {
            ownerPassword: 'ownerpass',
        })
        void doc.pages.get(0).mediaBox
        expect(doc.toBytes()).toEqual(bytes)
    })
})

describe('wrappers', () => {
    it('returns the same wrapper for the same object and class', async () => {
        const doc = await PdfDocument.fromBytes([fixture('template.pdf')])
        const ref = doc.pages.content
            .get('Kids')!
            .items[0].as(PdfObjectReference)!
        const a = ref.resolve(PdfPage)
        const b = ref.resolve(PdfPage)
        expect(a).toBe(b)
        expect(wrap(a.raw, PdfPage)).toBe(a)
        expect(doc.pages.get(0)).toBe(a)
    })

    it('writes edits made through a wrapper to the raw object', async () => {
        const doc = await PdfDocument.fromBytes([fixture('template.pdf')])
        const page = doc.pages.get(0)
        page.rotate = 90
        expect(page.raw.isModified()).toBe(true)

        const reloaded = await PdfDocument.fromBytes([doc.toBytes()])
        expect(reloaded.pages.get(0).rotate).toBe(90)
    })
})
