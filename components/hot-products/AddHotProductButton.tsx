"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createHotProduct } from "@/lib/actions/hot-products";

export default function AddHotProductButton({ label, quiet = false }: { label: string; quiet?: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        disabled={isPending}
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const result = await createHotProduct();
            if (!result.success) setError(result.error);
            else router.refresh();
          })
        }
        className={
          quiet
            ? "text-sm font-medium text-[#163D6D] underline disabled:opacity-50"
            : "rounded-md bg-[#EE2A2E] px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
        }
      >
        {isPending ? "Adding…" : label}
      </button>
      {error && <p className="mt-2 text-sm font-medium text-[#C81E22]">{error}</p>}
    </div>
  );
}
