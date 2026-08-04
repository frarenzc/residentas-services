import { expect, test, vi } from "vitest";

import { approveBatch, cancelBatch, failBatch, submitBatchManually } from "@/lib/finance/transfers";
import { completeBatch } from "@/lib/finance/settlements";

const NOW = "2026-07-28T12:00:00.000Z";

// Chainable/thenable no-op query so the carry-forward release read (added in
// Phase 3C.7) finds no applications and is a no-op in these lifecycle tests.
function emptyQuery() {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in"]) q[m] = () => q;
  q.maybeSingle = async () => ({ data: null, error: null });
  q.insert = async () => ({ error: null });
  q.then = (res: (v: { data: unknown[]; error: null }) => unknown) => Promise.resolve({ data: [], error: null }).then(res);
  return q;
}

function client(result: { applied: boolean; payables_settled: number }, error?: { message: string }) {
  const rpc = vi.fn(async (_name: string, _args?: unknown) => {
    void _name;
    void _args;
    return error ? { data: null, error } : { data: [result], error: null };
  });
  const from = vi.fn(() => emptyQuery());
  return { client: { rpc, from }, rpc };
}

test("approve transitions the batch to approved", async () => {
  const { client: c, rpc } = client({ applied: true, payables_settled: 0 });
  const r = await approveBatch(c as never, "batch_1", NOW);
  expect(r.applied).toBe(true);
  expect(rpc.mock.calls[0]![1]).toMatchObject({ p_batch_id: "batch_1", p_to_status: "approved" });
});

test("manual submission requires and records an external reference", async () => {
  const { client: c, rpc } = client({ applied: true, payables_settled: 0 });
  await submitBatchManually(c as never, "batch_1", "SEPA-2026-07-0001", NOW);
  expect(rpc.mock.calls[0]![1]).toMatchObject({
    p_to_status: "submitted",
    p_external_reference: "SEPA-2026-07-0001",
  });
});

test("manual submission rejects an empty external reference (no Stripe call)", async () => {
  const { client: c, rpc } = client({ applied: true, payables_settled: 0 });
  await expect(submitBatchManually(c as never, "batch_1", "   ", NOW)).rejects.toThrow(/external transfer reference/i);
  expect(rpc).not.toHaveBeenCalled();
});

test("failing a batch is recorded (its payables are released by the RPC for retry)", async () => {
  const { client: c, rpc } = client({ applied: true, payables_settled: 0 });
  await failBatch(c as never, "batch_1", NOW);
  expect(rpc.mock.calls[0]![1]).toMatchObject({ p_to_status: "failed" });
});

test("cancelling a batch is recorded", async () => {
  const { client: c, rpc } = client({ applied: true, payables_settled: 0 });
  await cancelBatch(c as never, "batch_1", NOW);
  expect(rpc.mock.calls[0]![1]).toMatchObject({ p_to_status: "cancelled" });
});

test("completing a submitted batch settles its payables", async () => {
  const { client: c, rpc } = client({ applied: true, payables_settled: 2 });
  const r = await completeBatch(c as never, "batch_1", NOW);
  expect(r).toEqual({ applied: true, payablesSettled: 2 });
  expect(rpc.mock.calls[0]![1]).toMatchObject({ p_to_status: "completed" });
});

test("completion is idempotent: replay applies nothing and settles nothing", async () => {
  const { client: c } = client({ applied: false, payables_settled: 0 });
  const r = await completeBatch(c as never, "batch_1", NOW);
  expect(r).toEqual({ applied: false, payablesSettled: 0 });
});

test("surfaces RPC failures", async () => {
  const { client: c } = client({ applied: false, payables_settled: 0 }, { message: "db down" });
  await expect(completeBatch(c as never, "batch_1", NOW)).rejects.toThrow(/db down/i);
});
