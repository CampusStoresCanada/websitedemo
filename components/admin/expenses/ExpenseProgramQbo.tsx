"use client";

import { useState, useTransition } from "react";
import { setExpenseProgramQbo } from "@/lib/actions/expense-claims";
import QBAccountPicker from "@/components/admin/qbo/QBAccountPicker";

/**
 * Where one program's payables land in QuickBooks. Until an expense account is
 * set, approved claims wait in the queue and raise an alert rather than post
 * to a guessed account. Tax codes aren't set here: each expense carries the
 * tax its receipt shows, and its code comes from QuickBooks settings.
 */
export default function ExpenseProgramQbo({
  program,
}: {
  program: { id: string; name: string; qboExpenseAccountId: string | null };
}) {
  const [accountId, setAccountId] = useState(program.qboExpenseAccountId);
  const [status, setStatus] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const save = () =>
    startTransition(async () => {
      const result = await setExpenseProgramQbo({ programId: program.id, expenseAccountId: accountId });
      setStatus(result.success ? "Saved." : result.error);
    });

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 text-sm">
      <p className="font-semibold text-gray-900">{program.name}: QuickBooks</p>
      {!program.qboExpenseAccountId && (
        <p className="mt-1 text-amber-800">No expense account yet. Approved claims will wait until one is set.</p>
      )}
      <div className="mt-3 max-w-md">
        <QBAccountPicker value={accountId} onChange={(id) => setAccountId(id)} label="Expense account" required />
      </div>
      <button
        type="button"
        onClick={save}
        disabled={isPending}
        className="mt-3 rounded-md bg-[#163D6D] px-3 py-1.5 font-semibold text-white disabled:opacity-50"
      >
        Save
      </button>
      {status && <span className="ml-3 text-gray-600">{status}</span>}
    </div>
  );
}
