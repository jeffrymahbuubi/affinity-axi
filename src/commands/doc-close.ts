// `doc close`: one clean document, and `--mine`, which closes every clean open document this tool
// created from the current folder (unsaved ones are kept and listed). Ownership comes from the ledger.

import type { Parsed } from "../cli/args.js";
import { readOwned, pruneOwned, scopeOf } from "../affinity/owned.js";
import { LIST_DOCUMENTS } from "../affinity/scripts.js";
import { AxiError, UsageError } from "../output/errors.js";
import { emitKV, emitList, print } from "../output/toon.js";
import type { AffinityClient, ConnectFn, DocInfo } from "../mcp/types.js";
import { DOC_CLOSE, resolveDoc, runDocScript, urlFlag } from "./doc.js";
import { callJson } from "./run.js";

const BIN = "affinity-axi";
const STILL_OPEN = "check Affinity for an open dialog and answer it by hand; do not re-run blindly";

export async function runClose(parsed: Parsed, connect: ConnectFn): Promise<number> {
  const ref = parsed.positionals[0];
  const mine = parsed.flags["mine"] === true;
  if (ref === undefined && !mine) {
    throw new UsageError("give a document or --mine", `e.g. ${BIN} doc close 70E876CB, or ${BIN} doc close --mine`);
  }
  if (ref !== undefined && mine) {
    throw new UsageError("<doc> and --mine cannot be combined", "--mine closes every document affinity-axi created from this folder");
  }
  const client = await connect({ url: urlFlag(parsed) });
  try {
    return mine ? await closeMine(client) : await closeOne(client, ref!);
  } finally {
    client.close();
  }
}

async function closeOne(client: AffinityClient, ref: string): Promise<number> {
  const doc = await resolveDoc(client, ref);
  const uuid = doc.uuid;
  const uuid8 = uuid.slice(0, 8);
  const refuse = (): never => {
    throw new AxiError(
      `document ${uuid} (${doc.title}) has unsaved changes; closing it would open a save prompt that hangs Affinity`,
      `the SDK cannot discard a document: run '${BIN} doc save ${uuid8} <path-under-Desktop>.af' first, then close it; or close it in Affinity with Don't Save`,
    );
  };
  if (doc.dirty) refuse();
  const out = await runDocScript<{ status: string }>(client, DOC_CLOSE(uuid), "closing the document");
  if (out.status === "dirty") refuse();
  if (out.status === "missing") throw new UsageError(`no open document matches "${ref}"`, `run '${BIN}' to list open documents`);
  if (out.status !== "closed") throw new AxiError(`document ${uuid} is still open after close`, STILL_OPEN);
  print(emitKV([["closed", uuid]]));
  return 0;
}

async function closeMine(client: AffinityClient): Promise<number> {
  const listing = await callJson<{ current: string | null; documents: DocInfo[] }>(client, LIST_DOCUMENTS, "listing documents");
  const ledger = readOwned();
  const scope = scopeOf();
  const ownedOpen = listing.documents.filter((d) => ledger.has(d.uuid.toUpperCase()));
  const targets = ownedOpen.filter((d) => ledger.get(d.uuid.toUpperCase())!.scope === scope);
  const others = ownedOpen.length - targets.length;
  const closed: Array<Record<string, unknown>> = [];
  const kept: Array<Record<string, unknown>> = [];
  const gone = new Set<string>();
  let failed = false;
  const keepUnsaved = (id8: string): void => {
    kept.push({
      doc: id8,
      why: `unsaved; doc save ${id8} <path-under-Desktop>.af then doc close ${id8}, or close it in Affinity with Don't Save`,
    });
  };
  for (const d of targets) {
    const id8 = d.uuid.slice(0, 8);
    const key = d.uuid.toUpperCase();
    try {
      if (!d.dirty) {
        const out = await runDocScript<{ status: string }>(client, DOC_CLOSE(d.uuid), "closing the document");
        if (out.status === "closed" || out.status === "missing") {
          closed.push({ doc: id8, how: "closed" });
          gone.add(key);
        } else if (out.status === "dirty") {
          keepUnsaved(id8);
        } else {
          failed = true;
          kept.push({ doc: id8, why: `still open after close (${out.status})` });
        }
      } else {
        keepUnsaved(id8);
      }
    } catch (err) {
      if (!(err instanceof AxiError)) throw err;
      failed = true;
      kept.push({ doc: id8, why: err.message });
    }
  }
  pruneOwned(listing.documents.map((d) => d.uuid).filter((u) => !gone.has(u.toUpperCase())));
  const out: string[] = [];
  if (targets.length === 0) out.push("note: no open document was created by affinity-axi from this folder");
  else out.push(emitList("closed", closed, ["doc", "how"]));
  if (kept.length > 0) out.push(emitList("kept", kept, ["doc", "why"]));
  if (others > 0) out.push(`others: ${others}   # created from other folders; close them by id`);
  print(out.join("\n"));
  return failed ? 1 : 0;
}
