// Fakes for the axiPattern tests: PATTERN_SOURCE evaluated alone behind stubbed axiRect and
// axiNodesOf, a fake node tree and an affine Transform stub.

import { PATTERN_SOURCE } from "../../src/affinity/helpers-pattern.js";

type Fn = (...a: any[]) => any;
export type Rec = Record<string, any>;

const STUBS = String.raw`
function axiRect(doc, o) {
  const n = rec.node('frame');
  n.pictureFrameEnabled = !!o.frame;
  n.rectOpts = o;
  if (o.name !== undefined) { n.userDescription = o.name; }
  rec.rects.push(n);
  doc.selection.nodes.first = n;
  return n;
}
function axiNodesOf(doc, refs, who) {
  rec.refs.push(refs);
  return refs.map(function (r) { return typeof r === 'string' ? rec.named[r] : r; });
}
`;

/** A 2x3 affine matrix in the Transform shape the SDK uses: multiply(o) applies o first. */
export class Tf {
  constructor(public a = 1, public b = 0, public c = 0, public d = 1, public e = 0, public f = 0) {}
  static createIdentity() { return new Tf(); }
  static createTranslate(x: number, y: number) { return new Tf(1, 0, 0, 1, x, y); }
  static createScale(x: number, y: number) { return new Tf(x, 0, 0, y, 0, 0); }
  static createRotate(r: number) { return new Tf(Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0); }
  multiply(o: Tf) {
    return new Tf(
      this.a * o.a + this.c * o.b, this.b * o.a + this.d * o.b,
      this.a * o.c + this.c * o.d, this.b * o.c + this.d * o.d,
      this.a * o.e + this.c * o.f + this.e, this.b * o.e + this.d * o.f + this.f,
    );
  }
  applyToPoint(p: { x: number; y: number }) { return { x: this.a * p.x + this.c * p.y + this.e, y: this.b * p.x + this.d * p.y + this.f }; }
}
export const at = (t: Tf | null, x: number, y: number) => {
  const p = (t ?? Tf.createIdentity()).applyToPoint({ x, y });
  return { x: Math.round(p.x * 1e6) / 1e6, y: Math.round(p.y * 1e6) / 1e6 };
};

export function rig(opts: { failMove?: boolean; dropLast?: boolean } = {}) {
  const log: Rec[] = [];
  const requires: string[] = [];
  const dups: Rec[] = [];
  const applied: Rec[] = [];
  const rec: Rec = { rects: [], refs: [], named: {} };
  class FakeNode {
    isNode = true;
    userDescription = "";
    pictureFrameEnabled = false;
    children: FakeNode[] = [];
    rectOpts: Rec | undefined;
    xf: Tf | null = null;
    source: FakeNode | null = null;
    constructor(public tag: string) {}
    get selfSelection() { return { node: this }; }
    duplicate(xf: Tf) {
      const c = new FakeNode(this.tag + "-copy");
      c.xf = xf;
      c.source = this;
      dups.push(c);
      return c;
    }
    isSameNode(o: FakeNode) { return o === this; }
  }
  rec.node = (tag: string) => new FakeNode(tag);
  const modules: Record<string, Rec> = {
    "/geometry.js": { Transform: Tf },
    "/commands.js": {
      NodeMoveType: { Inside: "Inside", After: "After" },
      NodeChildType: { Main: "Main" },
      DocumentCommand: {
        createMoveNodes: (sel: Rec, frame: FakeNode, move: string, child: string) => ({ sel, frame, move, child }),
        createSetDescription: (sel: Rec, name: string) => ({ node: sel.node, name }),
      },
      createCompoundCommand: (commands: Rec[]) => ({ commands }),
    },
    "/selections.js": { Selection: { create: (doc: Rec, nodes: unknown) => ({ doc, nodes }) } },
  };
  const doc: Rec = {
    selection: { nodes: { first: null as Rec | null } },
    executeCommand(cmd: Rec) {
      if (cmd.commands) {
        for (const c of cmd.commands) c.node.userDescription = c.name;
        log.push({ kind: "name", nodes: cmd.commands.map((c: Rec) => c.node), names: cmd.commands.map((c: Rec) => c.name) });
        return;
      }
      log.push({ kind: "move", move: cmd.move, child: cmd.child, nodes: cmd.sel.nodes, doc: cmd.sel.doc, frame: cmd.frame });
      if (!opts.failMove) cmd.frame.children.push(...cmd.sel.nodes.slice(0, opts.dropLast ? -1 : undefined));
    },
    applyTransform(xf: Tf, node: Rec) { applied.push({ xf, node }); },
  };
  const body = `${STUBS}\n${PATTERN_SOURCE}\nreturn { axiPattern, axiPatternSeam, axiCellTransform };`;
  const req = (id: string) => { requires.push(id); if (!modules[id]) throw new Error("SDK not available in tests: " + id); return modules[id]; };
  const h = new Function("require", "rec", body)(req, rec) as Record<string, Fn>;
  return { h, doc, rec, log, requires, dups, applied, modules };
}

/** A draw callback that records its cells and makes one node per call. */
export function drawer(r: ReturnType<typeof rig>, perCell = 1) {
  const cells: Rec[] = [];
  const nodes: Rec[] = [];
  const draw = (d: Rec, c: Rec) => {
    cells.push(c);
    const made = Array.from({ length: perCell }, (_, k) => {
      const n = r.rec.node(`draw-${c.i}-${c.j}-${k}`);
      nodes.push(n);
      return n;
    });
    d.selection.nodes.first = made[made.length - 1];
    return perCell === 1 ? made[0] : made;
  };
  return { draw, cells, nodes };
}

export const BOX = { x: 0, y: 0, w: 1080, h: 1080, tile: { w: 180, h: 180 } };
