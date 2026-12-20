/**
 * Messages between the server and its drawing process (service.ts <-> worker.ts),
 * sent over the child's IPC channel with structured cloning (bytes stay bytes).
 *
 * The drawing process runs the CLIENT's own code (src/): its text layout with
 * real font metrics and the MathJax formulas, its sanitiser, its graph model
 * and its canvas renderer on a Skia canvas (@napi-rs/canvas). It holds no
 * keys and no database: the server hands it plain elements and file bytes.
 */

/** A stored element as the room holds it (mcp-elements.ts El). */
export type WireElement = Readonly<Record<string, unknown>>;

/** What decides the size of a text, a note or a shape's label. */
export interface LayoutRequest {
  readonly type: string;
  readonly text: string;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly strokeWidth: number;
  readonly cornerRadius?: number;
  readonly w: number;
  readonly h: number;
}

export interface LayoutResult {
  /** The box the client's relayout() gives: text takes its layout size, a note grows to fit, shapes keep theirs. */
  readonly w: number;
  readonly h: number;
  /** False when the label does not fit inside its shape (it would spill over the outline). */
  readonly fits: boolean;
}

/** A graph to make (`base` null) or change (`base` = the stored element). */
export interface GraphRequest {
  readonly base: WireElement | null;
  readonly spec: Readonly<Record<string, unknown>>;
}

export type GraphResult =
  | { readonly content: Readonly<Record<string, unknown>> }
  | { readonly error: string };

export interface AssetBytes {
  readonly id: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

export interface Frame {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** What `inspect` says about one element (only the parts that apply). */
export interface Inspected {
  /** text / note: the size the app gives it. */
  readonly w?: number;
  readonly h?: number;
  /** A shape or note with a label: does it fit? */
  readonly fits?: boolean;
  /** graph: its curves as the lines of the app's expression list, and its sliders. */
  readonly equations?: readonly string[];
  /** graph: what is wrong with a curve, by index (absent = all fine). */
  readonly problems?: readonly string[];
}

export type RenderRequest =
  | { readonly op: 'prepare'; readonly layouts: readonly LayoutRequest[]; readonly graphs: readonly GraphRequest[] }
  | { readonly op: 'inspect'; readonly elements: readonly WireElement[] }
  | {
      readonly op: 'render';
      readonly elements: readonly WireElement[];
      readonly assets: readonly AssetBytes[];
      readonly frame: Frame;
      /** Pixels per board unit. */
      readonly scale: number;
      readonly theme: 'light' | 'dark';
      readonly background: boolean;
    }
  | {
      readonly op: 'asset';
      readonly mime: string;
      readonly bytes: Uint8Array;
      /** PDF: the 1-based page. */
      readonly page?: number;
      /** Longest side of the picture in pixels; 0 = only measure. */
      readonly maxSide: number;
    };

export interface PrepareReply {
  readonly layouts: readonly LayoutResult[];
  readonly graphs: readonly GraphResult[];
}

export interface InspectReply {
  readonly byId: Readonly<Record<string, Inspected>>;
}

export interface RenderReply {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** Elements drawn (inside the frame, valid). */
  readonly drawn: number;
  /** Asset ids that could not be shown (not an image this process reads, or damaged). */
  readonly failed: readonly string[];
}

export interface AssetReply {
  readonly kind: 'image' | 'pdf';
  /** Natural size: pixels of an image, points of a PDF page. */
  readonly width: number;
  readonly height: number;
  /** PDF: how many pages. */
  readonly pages?: number;
  /** Absent when maxSide was 0. */
  readonly png?: Uint8Array;
  readonly pngWidth?: number;
  readonly pngHeight?: number;
}

/** First message of the process. */
export interface ReadyMessage {
  readonly ready: true;
  /** False when @napi-rs/canvas could not be loaded: layout still works (formulas exact, prose estimated), drawing does not. */
  readonly canvas: boolean;
}

export interface Envelope {
  readonly id: number;
  readonly request: RenderRequest;
}

export type Answer =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string };
