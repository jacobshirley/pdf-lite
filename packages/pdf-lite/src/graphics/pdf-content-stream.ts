import { PdfWrapper, wrap, unwrap } from '../core/objects/pdf-wrapper.js'
import { PdfIndirectObject } from '../core/objects/pdf-indirect-object'
import { PdfStream } from '../core/objects/pdf-stream'
import { PdfArray, PdfDictionary } from '../core'
import type { PdfPage } from '../pdf/pdf-page'
import type { PdfDocument } from '../pdf/pdf-document'
import { PdfName } from '../core/objects/pdf-name'
import { PdfNumber } from '../core/objects/pdf-number'
import { PdfObjectReference } from '../core/objects/pdf-object-reference'
import { ByteArray } from '../types'
import { stringToBytes } from '../utils'
import { PdfToken } from '../core/tokens/token'
import { ContentOp } from './ops/base'
import { BeginTextOp, EndTextOp } from './ops/text'
import { PathOp } from './ops/path'
import { EndPathOp, ClipOp, ClipEvenOddOp, PaintOp } from './ops/paint'
import { ColorOp } from './ops/color'
import {
    SaveStateOp,
    RestoreStateOp,
    StateOp,
    InvokeXObjectOp,
    SetMatrixOp,
} from './ops/state'
import { PdfContentStreamTokeniser } from './tokeniser'
import {
    ContentNode,
    GraphicsBlock,
    ImageNode,
    LineNode,
    RectangleNode,
    RawShapeNode,
    StateNode,
    TextBlock,
    TextRun,
    VirtualTextBlock,
} from './nodes'
import { MoveToOp, LineToOp, RectangleOp } from './ops/path'
import {
    StrokeOp,
    CloseAndStrokeOp,
    FillOp,
    FillAlternateOp,
    FillAndStrokeOp,
    CloseFillAndStrokeOp,
} from './ops/paint'
import {
    SetFillColorRGBOp,
    SetFillColorCMYKOp,
    SetFillColorGrayOp,
    SetStrokeColorRGBOp,
    SetStrokeColorCMYKOp,
    SetStrokeColorGrayOp,
} from './ops/color'
import { SetLineWidthOp } from './ops/state'
import { RGBColor } from './color/rgb-color'
import { CMYKColor } from './color/cmyk-color'
import { GrayColor } from './color/gray-color'
import type { Color } from './color'
import { ArraySegment, MultiArray } from '../utils/arrays'

export {
    ContentNode,
    GraphicsBlock,
    ImageNode,
    StateNode,
    TextBlock,
    TextRun,
    VirtualTextBlock,
}

export { isJpeg, getJpegDimensions } from '../utils/jpeg-utils'
import { isJpeg, getJpegDimensions } from '../utils/jpeg-utils'

function extractColor(ops: ContentOp[], fill: boolean): Color | undefined {
    for (const op of ops) {
        if (fill) {
            if (op instanceof SetFillColorRGBOp)
                return new RGBColor(op.r, op.g, op.b)
            if (op instanceof SetFillColorCMYKOp)
                return new CMYKColor(op.c, op.m, op.y, op.k)
            if (op instanceof SetFillColorGrayOp) return new GrayColor(op.gray)
        } else {
            if (op instanceof SetStrokeColorRGBOp)
                return new RGBColor(op.r, op.g, op.b)
            if (op instanceof SetStrokeColorCMYKOp)
                return new CMYKColor(op.c, op.m, op.y, op.k)
            if (op instanceof SetStrokeColorGrayOp)
                return new GrayColor(op.gray)
        }
    }
    return undefined
}

function extractStrokeWidth(ops: ContentOp[]): number | undefined {
    for (const op of ops) {
        if (op instanceof SetLineWidthOp) return op.lineWidth
    }
    return undefined
}

function parseGraphicsOpsToBlock(
    ops: ContentOp[],
    page?: PdfPage,
): GraphicsBlock {
    const paintOp = ops[ops.length - 1]
    const isStrokeOnly =
        paintOp instanceof StrokeOp || paintOp instanceof CloseAndStrokeOp
    const isFillOnly =
        paintOp instanceof FillOp || paintOp instanceof FillAlternateOp
    const isFillAndStroke =
        paintOp instanceof FillAndStrokeOp ||
        paintOp instanceof CloseFillAndStrokeOp

    const pathOps = ops.filter(
        (op) =>
            op instanceof MoveToOp ||
            op instanceof LineToOp ||
            op instanceof RectangleOp,
    )

    // Detect Line: exactly MoveTo + LineTo + stroke (no fill)
    if (
        isStrokeOnly &&
        pathOps.length === 2 &&
        pathOps[0] instanceof MoveToOp &&
        pathOps[1] instanceof LineToOp
    ) {
        const block = new GraphicsBlock(page)
        block.addChild(
            new LineNode({
                x1: pathOps[0].x,
                y1: pathOps[0].y,
                x2: pathOps[1].x,
                y2: pathOps[1].y,
                strokeColor: extractColor(ops, false),
                strokeWidth: extractStrokeWidth(ops),
            }),
        )
        return block
    }

    // Detect Rectangle: exactly RectangleOp + fill/stroke
    if (pathOps.length === 1 && pathOps[0] instanceof RectangleOp) {
        const rOp = pathOps[0] as RectangleOp
        const block = new GraphicsBlock(page)
        block.addChild(
            new RectangleNode({
                x: rOp.x,
                y: rOp.y,
                width: rOp.width,
                height: rOp.height,
                fillColor:
                    isFillOnly || isFillAndStroke
                        ? extractColor(ops, true)
                        : undefined,
                strokeColor:
                    isStrokeOnly || isFillAndStroke
                        ? extractColor(ops, false)
                        : undefined,
                strokeWidth: extractStrokeWidth(ops),
            }),
        )
        return block
    }

    // Unknown/complex shape — use RawShapeNode
    const block = new GraphicsBlock(page)
    block.addChild(new RawShapeNode([...ops]))
    return block
}

export class PdfContentStream extends PdfStream {
    private _page?: PdfPage
    /** Parsed operators; undefined until first accessed. */
    private _ops?: ContentOp[]
    private _nodes?: ContentNode[]
    /**
     * Serialization of the ops/nodes as first built. The stream counts as
     * modified only once its current serialization differs from this.
     */
    private _baseline?: string

    get page(): PdfPage | undefined {
        return this._page
    }

    set page(value: PdfPage | undefined) {
        // Keep any pending edits before the node tree is discarded.
        this.commitOps()
        this._page = value
        this._nodes = undefined
        this._baseline = this._ops ? this.serialize() : undefined
    }

    constructor(
        options:
            | {
                  header: PdfDictionary
                  original: ByteArray | string
                  isModified?: boolean
              }
            | ByteArray
            | string = '',
    ) {
        super(options)
    }

    /** Content operators, parsed from the stream bytes on first access. */
    get ops(): ContentOp[] {
        if (!this._ops) {
            const decoded = PdfStream.decode(
                super.raw,
                this.getFilters(),
                this.predictor,
            )
            this._ops = PdfContentStreamTokeniser.tokenise(decoded)
            this._baseline = this.serialize()
        }
        return this._ops
    }

    /** Lazily-parsed node tree over `this.ops`. */
    get nodes(): ContentNode[] {
        if (!this._nodes) {
            const ops = this.ops
            // Keep pending op edits before re-baselining on the node tree.
            this.commitOps()
            const backing = new MultiArray<ContentOp>([ops])
            this._nodes = PdfContents.buildNodeTree(
                ops,
                this.page,
                backing,
            ).getChildren()
            this._baseline = this.serialize()
        }
        return this._nodes
    }

    /** Text form of the current ops (or node tree, once built). */
    private serialize(): string {
        if (this._nodes) {
            return this._nodes.map((n) => n.toString()).join('\n') + '\n'
        }
        return (this._ops ?? [])
            .map((op) => {
                const s = op.toString()
                return s.endsWith('\n') || s.endsWith(' ') ? s : s + '\n'
            })
            .join('')
    }

    /** True if ops/nodes were changed since they were parsed. */
    private opsChanged(): boolean {
        return (
            this._ops !== undefined &&
            this._baseline !== undefined &&
            this.serialize() !== this._baseline
        )
    }

    /**
     * Writes edited ops back into the stream bytes. Untouched streams keep
     * their original bytes (and stay unmodified).
     */
    private commitOps(): void {
        if (!this.opsChanged()) return
        const text = this.serialize()
        super.raw = PdfStream.encode(
            stringToBytes(text),
            this.getFilters(),
            this.predictor,
        )
        this._baseline = text
    }

    override get raw(): ByteArray {
        this.commitOps()
        return super.raw
    }

    override set raw(value: ByteArray) {
        super.raw = value
        this._ops = undefined
        this._nodes = undefined
        this._baseline = undefined
    }

    override isModified(): boolean {
        return super.isModified() || this.opsChanged()
    }

    protected override tokenize(): PdfToken[] {
        this.commitOps()
        return super.tokenize()
    }
}

export class PdfContentStreamObject extends PdfWrapper<PdfContentStream> {
    static ContentNode = ContentNode
    static StateNode = StateNode
    static GraphicsBlock = GraphicsBlock
    static TextBlock = TextBlock

    private _page?: PdfPage

    constructor(object?: PdfIndirectObject | PdfWrapper<any>) {
        const raw = PdfWrapper.toRaw(
            object,
            () =>
                new PdfContentStream({
                    header: new PdfDictionary(),
                    original: '',
                }),
        )
        super(raw)

        const src = raw.content
        if (!(src instanceof PdfStream)) {
            throw new Error('Content stream object must have a stream content')
        }
        // Upgrade a plain stream to a PdfContentStream view of the same
        // bytes; this is not an edit, so it must not mark the object dirty.
        if (!(src instanceof PdfContentStream)) {
            const wasModified = raw.isModified()
            raw.content = new PdfContentStream({
                header: src.header,
                original: src.raw,
            })
            if (!wasModified) raw.setModified(false)
        }
    }

    get page(): PdfPage | undefined {
        return this._page
    }

    set page(value: PdfPage | undefined) {
        this._page = value
        this.content.page = value
    }

    textBlock(): TextBlock {
        const block = new TextBlock(this.page)
        return block
    }

    graphicsBlock(): GraphicsBlock {
        const block = new GraphicsBlock()
        block.page = this.page
        return block
    }

    add(node: ContentNode) {
        this.content.dataAsString += node.toString() + '\n'
    }

    addImage(
        document: PdfDocument,
        options: {
            imageBytes: Uint8Array
            x: number
            y: number
            displayWidth: number
            displayHeight: number
            xobjectName?: string
        },
    ): { stateNode: StateNode; imageNode: ImageNode; xobjectName: string } {
        const page = this.page
        if (!page) throw new Error('Content stream has no page set')

        const imageBytes = options.imageBytes
        const jpeg = isJpeg(imageBytes)
        let imgWidth = options.displayWidth
        let imgHeight = options.displayHeight
        if (jpeg) {
            const dims = getJpegDimensions(imageBytes)
            imgWidth = dims.width
            imgHeight = dims.height
        }

        const xobjectName =
            options.xobjectName ?? `Im${Date.now().toString(36)}`

        // Create image XObject stream
        const header = new PdfDictionary()
        header.set('Type', new PdfName('XObject'))
        header.set('Subtype', new PdfName('Image'))
        header.set('Width', new PdfNumber(imgWidth))
        header.set('Height', new PdfNumber(imgHeight))
        header.set('ColorSpace', new PdfName('DeviceRGB'))
        header.set('BitsPerComponent', new PdfNumber(8))
        if (jpeg) {
            header.set('Filter', new PdfName('DCTDecode'))
        }
        const imgStream = new PdfStream({
            header,
            original: imageBytes as Uint8Array<ArrayBuffer>,
        })
        const imgObj = new PdfIndirectObject({ content: imgStream })
        document.add(imgObj)

        // Register in page /Resources/XObject
        const rawResources = page.content.get('Resources')
        const resolvedResources =
            rawResources instanceof PdfObjectReference
                ? rawResources.resolve()?.content
                : rawResources
        let resources: PdfDictionary
        if (resolvedResources instanceof PdfDictionary) {
            resources = resolvedResources
        } else {
            resources = new PdfDictionary()
            page.content.set('Resources', resources)
        }
        const rawXobjDict = resources.get('XObject')
        const resolvedXobjDict =
            rawXobjDict instanceof PdfObjectReference
                ? rawXobjDict.resolve()?.content
                : rawXobjDict
        let xobjDict: PdfDictionary
        if (resolvedXobjDict instanceof PdfDictionary) {
            xobjDict = resolvedXobjDict
        } else {
            xobjDict = new PdfDictionary()
            resources.set('XObject', xobjDict)
        }
        xobjDict.set(xobjectName, imgObj.reference)

        // Build StateNode with cm + ImageNode: q <cm> <Do> Q
        const stateNode = new StateNode(page)
        stateNode.addDirectOp(
            SetMatrixOp.create(
                options.displayWidth,
                0,
                0,
                options.displayHeight,
                options.x,
                options.y,
            ),
        )
        const imageNode = new ImageNode(page, [
            InvokeXObjectOp.create(xobjectName),
        ])
        stateNode.addChild(imageNode)
        this.add(stateNode)

        return { stateNode, imageNode, xobjectName }
    }

    get dataAsString(): string {
        return this.content.dataAsString
    }

    set dataAsString(value: string) {
        this.content.dataAsString = value
    }

    get ops(): Array<ContentOp> {
        return this.content.ops
    }

    get nodes(): ContentNode[] {
        return this.content.nodes
    }

    get textBlocks(): TextBlock[] {
        const collect = (nodes: ContentNode[]): TextBlock[] => {
            const result: TextBlock[] = []
            for (const node of nodes) {
                if (node instanceof TextBlock) result.push(node)
                else if (node instanceof StateNode)
                    result.push(...collect(node.getChildren()))
            }
            return result
        }
        return collect(this.nodes)
    }

    get graphicsBlocks(): GraphicsBlock[] {
        const collect = (nodes: ContentNode[]): GraphicsBlock[] => {
            const result: GraphicsBlock[] = []
            for (const node of nodes) {
                if (node instanceof GraphicsBlock) result.push(node)
                else if (node instanceof StateNode)
                    result.push(...collect(node.getChildren()))
            }
            return result
        }
        return collect(this.nodes)
    }
}

/**
 * In-memory view over all of a page's content streams, in order, with the
 * node tree built across them. Not itself a PDF object: assigning it to
 * {@link PdfPage.contents} writes an array of references to its streams.
 */
export class PdfContents {
    private _page?: PdfPage
    nodes: ContentNode[] = []
    readonly streams: PdfContentStreamObject[]

    constructor(streams: PdfContentStreamObject[] = []) {
        this.streams = streams
        this.parseNodes()
    }

    get ops(): MultiArray<ContentOp> {
        const allOps = this.streams.map((stream) => stream.ops)
        return new MultiArray(allOps)
    }

    add(node: ContentNode): void {
        const stream = new PdfContentStreamObject()
        stream.page = this.page
        stream.add(node)
        this.streams.push(stream)
        this.nodes.push(...stream.content.nodes)
    }

    private parseNodes(): void {
        const backing = this.ops
        this.nodes = PdfContents.buildNodeTree(
            [...backing],
            this.page,
            backing,
        ).getChildren()
    }

    get page(): PdfPage | undefined {
        return this._page
    }

    set page(value: PdfPage) {
        for (const stream of this.streams) {
            stream.page = value
        }
        this._page = value
        this.parseNodes()
    }

    get textBlocks(): TextBlock[] {
        const collect = (nodes: ContentNode[]): TextBlock[] => {
            const result: TextBlock[] = []
            for (const node of nodes) {
                if (node instanceof TextBlock) result.push(node)
                else if (node instanceof StateNode) {
                    result.push(...collect(node.getChildren()))
                }
            }
            return result
        }
        // Return text blocks as-is for round-trip preservation
        // Users can call regroupTextBlocksByLine() explicitly if they want visual regrouping
        return collect(this.nodes)
    }

    /**
     * Regroup text blocks by visual line position.
     * This converts positioning operators (Td, TD) to absolute matrices (Tm) for each run.
     */
    regroupTextBlocksByLine(): VirtualTextBlock[] {
        return VirtualTextBlock.regroupTextBlocks(this.textBlocks)
    }

    get graphicsBlocks(): GraphicsBlock[] {
        const collect = (nodes: ContentNode[]): GraphicsBlock[] => {
            const result: GraphicsBlock[] = []
            for (const node of nodes) {
                if (node instanceof GraphicsBlock) result.push(node)
                else if (node instanceof StateNode) {
                    result.push(...collect(node.getChildren()))
                }
            }
            return result
        }
        return collect(this.nodes)
    }

    get renderedText(): string {
        return this.textBlocks.map((b) => b.text).join('')
    }

    static buildNodeTree(
        ops: ContentOp[],
        page?: PdfPage,
        /** When supplied, TextBlocks are created as attached views over this
         *  backing array so that run mutations flow through to the source. */
        backing?: MultiArray<ContentOp>,
    ): StateNode {
        const root = new StateNode(page)
        const stateStack: StateNode[] = []

        let btOp: BeginTextOp | undefined
        let textOps: ContentOp[] = []
        let graphicsOps: (PaintOp | PathOp | ColorOp)[] = []
        let currentState: StateNode = root
        let inTextBlock = false
        // Track the previous TextBlock so runs can inherit font state
        // across BT/ET boundaries without modifying the original ops.
        let lastTextBlock: TextBlock | undefined
        // Save/restore lastTextBlock along with the graphics state stack
        // so that q/Q correctly revert font inheritance across BT blocks.
        const textBlockStack: (TextBlock | undefined)[] = []

        for (const op of ops) {
            if (op instanceof BeginTextOp) {
                // Flush any stray graphics ops (e.g. color state) before BT
                for (const g of graphicsOps) currentState.ops.push(g)
                graphicsOps = []
                btOp = op
                textOps.push(op)
                inTextBlock = true
                continue
            }

            if (op instanceof EndTextOp) {
                textOps.push(op)
                inTextBlock = false
                // Build the TextBlock — attached if a backing array is
                // provided, otherwise detached (copies ops).
                let block: TextBlock
                if (backing && btOp) {
                    const run = new ArraySegment<ContentOp>(
                        backing,
                        btOp,
                        op,
                        0, // include BT
                        1, // include ET
                    )
                    block = new TextBlock(run, undefined, lastTextBlock)
                } else {
                    block = new TextBlock(page, textOps, lastTextBlock)
                }
                if (block.getRuns().length > 0) {
                    currentState.addChild(block)
                    lastTextBlock = block
                }
                textOps = []
                btOp = undefined
                continue
            }

            // If we're inside a text block, collect ALL ops (not just TextOps)
            // This includes marked content operators like BDC, EMC
            if (inTextBlock) {
                textOps.push(op)
                continue
            }

            if (op instanceof SaveStateOp) {
                // Flush any stray graphics ops before entering a new state
                for (const g of graphicsOps) currentState.ops.push(g)
                graphicsOps = []
                const group = new StateNode(page)
                currentState.addChild(group)
                stateStack.push(currentState)
                textBlockStack.push(lastTextBlock)
                currentState = group
                continue
            }

            if (op instanceof RestoreStateOp) {
                for (const g of graphicsOps) currentState.ops.push(g)
                graphicsOps = []
                if (stateStack.length > 0) {
                    currentState = stateStack.pop()!
                    lastTextBlock = textBlockStack.pop()
                }
                continue
            }

            if (op instanceof InvokeXObjectOp) {
                // Image invocation — create an ImageNode child.
                // The cm/gs stay on the StateNode as directOps.
                let img: ImageNode
                if (backing) {
                    const segment = new ArraySegment<ContentOp>(
                        backing,
                        op,
                        op,
                        0,
                        1,
                    )
                    img = new ImageNode(page, segment)
                } else {
                    img = new ImageNode(page, [op])
                }
                currentState.addChild(img)
                continue
            }

            if (op instanceof StateOp) {
                currentState.addDirectOp(op)
                continue
            }

            // Outside text block: graphics
            // Check ClipOp, ClipEvenOddOp, and EndPathOp BEFORE PaintOp
            // because they extend PaintOp but need different handling.
            if (op instanceof ClipOp || op instanceof ClipEvenOddOp) {
                graphicsOps.push(op)
            } else if (op instanceof EndPathOp) {
                if (
                    graphicsOps.some(
                        (g) =>
                            g instanceof ClipOp || g instanceof ClipEvenOddOp,
                    )
                ) {
                    // Clip path — push to current StateNode's directOps so
                    // it round-trips. The clip belongs to the q/Q group;
                    // a child ImageNode will handle the actual image.
                    for (const g of graphicsOps) currentState.addDirectOp(g)
                    currentState.addDirectOp(op)
                    graphicsOps = []
                } else {
                    // Plain end-path with no clip — discard path ops
                    graphicsOps = []
                }
            } else if (op instanceof PaintOp) {
                graphicsOps.push(op)
                const gBlock = parseGraphicsOpsToBlock(graphicsOps, page)
                currentState.addChild(gBlock)
                graphicsOps = []
            } else if (op instanceof PathOp || op instanceof ColorOp) {
                graphicsOps.push(op)
            } else {
                // Preserve all other ops (e.g. marked-content BDC/EMC,
                // XObject invocations, inline images, etc.) so they
                // round-trip faithfully through serialization.
                for (const g of graphicsOps) currentState.ops.push(g)
                graphicsOps = []
                currentState.ops.push(op)
            }
        }

        for (const op of graphicsOps) {
            currentState.ops.push(op)
        }

        return root
    }
}
