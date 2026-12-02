"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  createHotProductPhotoUpload,
  recordHotProductPhoto,
  saveHotProduct,
  withdrawHotProduct,
  type HotProductSave,
} from "@/lib/actions/hot-products";
import {
  PRESENTER_NAME_MAX,
  PRODUCT_NAME_MAX,
  VENDOR_NAME_MAX,
  WHY_HOT_MAX,
  hotProductGaps,
  parseMarginPercent,
  parsePriceCents,
  type ExhibitorBooths,
  type SlotReason,
} from "@/lib/hot-products/rules";
import HotProductSlide from "./HotProductSlide";
import Modal from "@/components/ui/Modal";

export type EditableProduct = {
  id: string;
  presenterContactId: string | null;
  presenterName: string | null;
  productName: string | null;
  photoPath: string | null;
  photoUrl: string | null;
  vendorOrganizationId: string | null;
  vendorName: string | null;
  priceCents: number | null;
  marginPercent: number | null;
  whyHot: string | null;
  useOnStorePage: boolean;
  completedAt: string | null;
};

const SOMEONE_ELSE = "__else__";
const inputClass =
  "mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-gray-900 disabled:bg-gray-50 disabled:text-gray-500";

/**
 * One product. Each answer saves as it is given, so a colleague can finish what
 * you started, and there is nothing to submit: the last answer is what holds
 * your place.
 */
export default function HotProductForm({
  product,
  school,
  contacts,
  exhibitors,
  place,
  reason,
  closesOn,
  pastClose,
  canOfferPhoto,
  locked,
}: {
  product: EditableProduct;
  school: { name: string; logoUrl: string | null; heroUrl: string | null; color: string | null };
  contacts: Array<{ id: string; name: string }>;
  exhibitors: ExhibitorBooths[];
  place: number;
  reason: SlotReason;
  closesOn: string;
  pastClose: boolean;
  /** Only a page admin can offer the photo for the store's page. */
  canOfferPhoto: boolean;
  locked: boolean;
}) {
  const router = useRouter();
  const [saved, setSaved] = useState(product);
  const [draft, setDraft] = useState({
    presenterName: product.presenterName ?? "",
    productName: product.productName ?? "",
    vendorName: product.vendorName ?? "",
    price: product.priceCents !== null ? (product.priceCents / 100).toFixed(2) : "",
    margin: product.marginPercent !== null ? String(product.marginPercent) : "",
    whyHot: product.whyHot ?? "",
  });
  const [presenterElse, setPresenterElse] = useState(!product.presenterContactId && !!product.presenterName);
  const [vendorElse, setVendorElse] = useState(!product.vendorOrganizationId && !!product.vendorName);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  // Kept per question. Saves queue, so a refusal can arrive after a later save
  // of something else; one shared message would outlive the answer it is about.
  const [errors, setErrors] = useState<Record<string, string>>({});
  const setError = (field: string, text: string | null) =>
    setErrors((current) => {
      const next = { ...current };
      if (text) next[field] = text;
      else delete next[field];
      return next;
    });
  const error = Object.values(errors)[0] ?? null;
  const [uploading, setUploading] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [isRemoving, startRemoving] = useTransition();

  // Saves run one after another, never in parallel, and the form stays usable
  // while they do: two in flight could each decide the entry's finish time.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const save = (change: HotProductSave, next: Partial<EditableProduct>, onFail?: () => void) => {
    setStatus("saving");
    setSaved((s) => ({ ...s, ...next }));
    queue.current = queue.current.then(async () => {
      try {
        const result = await saveHotProduct(product.id, change);
        if (!result.success) {
          onFail?.();
          setError(change.field, result.error);
          setStatus("idle");
          return;
        }
        setError(change.field, null);
        setStatus("saved");
        setSaved((s) => ({ ...s, completedAt: result.data.completedAt }));
        // Finishing, or taking an answer away, moves you in line.
        if ((completedRef.current === null) !== (result.data.completedAt === null)) router.refresh();
        completedRef.current = result.data.completedAt;
      } catch {
        onFail?.();
        setError(change.field, "That didn't save. Check your connection and try again.");
        setStatus("idle");
      }
    });
  };
  const completedRef = useRef(product.completedAt);

  // Typed answers save a moment after you stop typing as well as when you leave
  // the box, so closing the tab on the last answer doesn't lose it.
  const latest = useRef(draft);
  const sent = useRef<Partial<typeof draft>>({ ...draft });
  const timers = useRef<Partial<Record<keyof typeof draft, number>>>({});

  const commit = (key: keyof typeof draft) => {
    window.clearTimeout(timers.current[key]);
    const value = latest.current[key];
    if (sent.current[key] === value) return;
    sent.current[key] = value;
    const again = () => {
      if (sent.current[key] === value) delete sent.current[key];
    };
    const text = value.trim() || null;
    if (key === "presenterName") {
      save({ field: "presenter", contactId: null, name: value }, { presenterContactId: null, presenterName: text }, again);
    } else if (key === "vendorName") {
      save({ field: "vendor", organizationId: null, name: value }, { vendorOrganizationId: null, vendorName: text }, again);
    } else if (key === "price") {
      save({ field: "price", value }, { priceCents: parsePriceCents(value) }, again);
    } else if (key === "margin") {
      save({ field: "margin", value }, { marginPercent: parseMarginPercent(value) }, again);
    } else {
      save({ field: key, value }, { [key]: text }, again);
    }
  };

  const edit = (key: keyof typeof draft, value: string) => {
    latest.current = { ...latest.current, [key]: value };
    setDraft(latest.current);
    window.clearTimeout(timers.current[key]);
    // Half a price isn't a wrong price yet; that is judged when you leave the box.
    const halfTyped =
      (key === "price" && parsePriceCents(value) === null) || (key === "margin" && parseMarginPercent(value) === null);
    if (!halfTyped) timers.current[key] = window.setTimeout(() => commit(key), 900);
  };

  const upload = async (file: File) => {
    setUploading(true);
    setError("photo", null);
    try {
      const authorized = await createHotProductPhotoUpload({
        productId: product.id,
        fileName: file.name,
        contentType: file.type,
        fileSize: file.size,
      });
      if (!authorized.success) return setError("photo", authorized.error);
      const { error: uploadError } = await createClient()
        .storage.from("organization-images")
        .uploadToSignedUrl(authorized.data.path, authorized.data.token, file, { contentType: file.type });
      if (uploadError) return setError("photo", uploadError.message || "That photo didn't upload.");
      await queue.current;
      const recorded = await recordHotProductPhoto(product.id, authorized.data.path);
      if (!recorded.success) return setError("photo", recorded.error);
      setSaved((s) => ({
        ...s,
        photoPath: authorized.data.path,
        photoUrl: recorded.data.photoUrl,
        completedAt: recorded.data.completedAt,
      }));
      completedRef.current = recorded.data.completedAt;
      setStatus("saved");
      router.refresh();
    } catch {
      setError("photo", "That photo didn't upload. Please try again.");
    } finally {
      setUploading(false);
    }
  };

  const exhibitor = exhibitors.find((e) => e.organizationId === saved.vendorOrganizationId) ?? null;
  // The preview follows what is being typed, not just what has saved.
  const live = {
    presenterName: presenterElse ? draft.presenterName : saved.presenterName,
    productName: draft.productName,
    photoPath: saved.photoPath,
    vendorOrganizationId: saved.vendorOrganizationId,
    vendorName: vendorElse ? draft.vendorName : null,
    priceCents: parsePriceCents(draft.price),
    marginPercent: parseMarginPercent(draft.margin),
    whyHot: draft.whyHot,
  };
  const gaps = hotProductGaps(live);
  const done = !error && gaps.length === 0 && saved.completedAt !== null;

  const id = (name: string) => `${name}-${product.id}`;

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <fieldset disabled={locked} className="space-y-5 text-sm">
        <legend className="sr-only">Your hot product</legend>

        <div>
          <label htmlFor={id("presenter")} className="font-medium text-gray-900">
            Who&apos;s presenting?
          </label>
          <select
            id={id("presenter")}
            className={inputClass}
            value={presenterElse ? SOMEONE_ELSE : saved.presenterContactId ?? ""}
            onChange={(e) => {
              window.clearTimeout(timers.current.presenterName);
              delete sent.current.presenterName;
              if (e.target.value === SOMEONE_ELSE) {
                setPresenterElse(true);
                commit("presenterName");
                return;
              }
              setPresenterElse(false);
              const person = contacts.find((c) => c.id === e.target.value) ?? null;
              save(
                { field: "presenter", contactId: person?.id ?? null, name: person?.name ?? "" },
                { presenterContactId: person?.id ?? null, presenterName: person?.name ?? null }
              );
            }}
          >
            <option value="">Choose a person</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
            <option value={SOMEONE_ELSE}>Someone else</option>
          </select>
          {presenterElse && (
            <input
              aria-label="Presenter's name"
              className={inputClass}
              maxLength={PRESENTER_NAME_MAX}
              placeholder="Their name"
              value={draft.presenterName}
              onChange={(e) => edit("presenterName", e.target.value)}
              onBlur={() => commit("presenterName")}
            />
          )}
        </div>

        <div>
          <label htmlFor={id("name")} className="font-medium text-gray-900">
            What&apos;s the product?
          </label>
          <input
            id={id("name")}
            className={inputClass}
            maxLength={PRODUCT_NAME_MAX}
            placeholder="Dino mascot keychain"
            value={draft.productName}
            onChange={(e) => edit("productName", e.target.value)}
            onBlur={() => commit("productName")}
          />
        </div>

        <div>
          <span className="font-medium text-gray-900">Photo</span>
          <div className="mt-1">
            <label
              className={`inline-block rounded-md border border-gray-300 px-3 py-2 font-medium text-[#163D6D] ${
                locked || uploading ? "opacity-50" : "cursor-pointer hover:bg-gray-50"
              }`}
            >
              {uploading ? "Uploading…" : saved.photoPath ? "Change photo" : "Add a photo"}
              <input
                type="file"
                className="sr-only"
                accept="image/jpeg,image/png,image/webp"
                disabled={locked || uploading}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void upload(file);
                }}
              />
            </label>
            <span className="ml-3 text-gray-500">JPG, PNG or WebP, up to 10MB</span>
          </div>
          {canOfferPhoto && saved.photoPath && (
            <label className="mt-2 flex items-start gap-2 text-gray-700">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={saved.useOnStorePage}
                onChange={(e) =>
                  save({ field: "useOnStorePage", value: e.target.checked }, { useOnStorePage: e.target.checked })
                }
              />
              <span>
                Use this photo on our store page too. We&apos;ll cut out the background and replace the product picture there.
              </span>
            </label>
          )}
        </div>

        <div>
          <label htmlFor={id("vendor")} className="font-medium text-gray-900">
            Who&apos;s the vendor?
          </label>
          <select
            id={id("vendor")}
            className={inputClass}
            value={vendorElse ? SOMEONE_ELSE : saved.vendorOrganizationId ?? ""}
            onChange={(e) => {
              window.clearTimeout(timers.current.vendorName);
              delete sent.current.vendorName;
              if (e.target.value === SOMEONE_ELSE) {
                setVendorElse(true);
                commit("vendorName");
                return;
              }
              setVendorElse(false);
              save(
                { field: "vendor", organizationId: e.target.value || null, name: "" },
                { vendorOrganizationId: e.target.value || null, vendorName: null }
              );
            }}
          >
            <option value="">Choose a vendor</option>
            <optgroup label="Exhibiting in Toronto">
              {exhibitors.map((e) => (
                <option key={e.organizationId} value={e.organizationId}>
                  {e.name}
                  {e.booths.length > 0 ? `, booth ${e.booths.join(", ")}` : ""}
                </option>
              ))}
            </optgroup>
            <option value={SOMEONE_ELSE}>Someone else</option>
          </select>
          {vendorElse && (
            <input
              aria-label="Vendor's name"
              className={inputClass}
              maxLength={VENDOR_NAME_MAX}
              placeholder="Vendor name, or “made in-house”"
              value={draft.vendorName}
              onChange={(e) => edit("vendorName", e.target.value)}
              onBlur={() => commit("vendorName")}
            />
          )}
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor={id("price")} className="font-medium text-gray-900">
              Price
            </label>
            <input
              id={id("price")}
              className={inputClass}
              inputMode="decimal"
              placeholder="39.95"
              value={draft.price}
              onChange={(e) => edit("price", e.target.value)}
              onBlur={() => commit("price")}
            />
          </div>
          <div>
            <label htmlFor={id("margin")} className="font-medium text-gray-900">
              Margin %
            </label>
            <input
              id={id("margin")}
              className={inputClass}
              inputMode="decimal"
              placeholder="50"
              value={draft.margin}
              onChange={(e) => edit("margin", e.target.value)}
              onBlur={() => commit("margin")}
            />
          </div>
        </div>

        <div>
          <label htmlFor={id("why")} className="font-medium text-gray-900">
            Why is it hot?
          </label>
          <textarea
            id={id("why")}
            className={inputClass}
            rows={3}
            maxLength={WHY_HOT_MAX}
            placeholder="Sold 150 since mid-November. Kids put them on their backpacks."
            value={draft.whyHot}
            onChange={(e) => edit("whyHot", e.target.value)}
            onBlur={() => commit("whyHot")}
          />
          <p className="text-right text-xs text-gray-500">
            {draft.whyHot.length}/{WHY_HOT_MAX}
          </p>
        </div>
      </fieldset>

      <div className="flex flex-col gap-4 lg:sticky lg:top-24 lg:self-start">
        <div className="overflow-hidden rounded-lg border border-gray-200 shadow-sm">
          <HotProductSlide
            preview
            product={{
              schoolName: school.name,
              schoolLogoUrl: school.logoUrl,
              schoolHeroUrl: school.heroUrl,
              schoolColor: school.color,
              presenterName: live.presenterName,
              productName: draft.productName || null,
              photoUrl: saved.photoUrl,
              vendor: exhibitor?.name ?? (vendorElse ? draft.vendorName || null : null),
              booths: exhibitor?.booths ?? [],
              priceCents: live.priceCents,
              marginPercent: live.marginPercent,
              whyHot: draft.whyHot || null,
            }}
          />
        </div>

        {/* Loud, because with nothing to press this box is the only sign it
            worked. Under the slide on a wide screen, where it sits beside the
            answer you finish on; straight after the form on a phone. */}
        <div
          role="status"
          aria-live="polite"
          className={`order-first rounded-lg border p-4 text-sm lg:order-none ${
            error ? "border-red-200 bg-red-50" : done ? "border-green-200 bg-green-50" : "border-gray-200 bg-gray-50"
          }`}
        >
          {error ? (
            <p className="font-medium text-[#C81E22]">{error}</p>
          ) : done ? (
            <div className="flex gap-3">
              <CheckCircle2 aria-hidden className="mt-0.5 h-6 w-6 shrink-0 text-green-600" />
              <div>
                <p className="text-lg font-semibold text-green-900">You&apos;re in. Your slide is done.</p>
                <p className="mt-1 text-green-900">
                  {reason === "second_product"
                    ? "It's your store's second product, so it goes after everyone's first if there's time."
                    : reason === "on_time"
                      ? `You're number ${place} so far.`
                      : "You're presenting near the end."}{" "}
                  {!locked && "There's nothing to submit. Everything saved as you typed."}
                </p>
              </div>
            </div>
          ) : gaps.length > 0 ? (
            <>
              <p className="text-gray-900">
                <span className="font-semibold">Still needed:</span> {gaps.join(", ")}.
              </p>
              {!locked && (
                <p className="mt-1 text-gray-700">
                  It saves as you type, so there&apos;s no submit button.{" "}
                  {pastClose
                    ? "You're presenting at the end, and you can still finish your slide."
                    : `Finish by ${closesOn} to hold your place.`}
                </p>
              )}
            </>
          ) : (
            <p className="text-gray-700">Saving your last answer…</p>
          )}
        </div>

        <p className="flex items-center gap-4 text-sm text-gray-500">
          {status !== "idle" && <span>{status === "saving" ? "Saving…" : "Saved"}</span>}
          {!locked && (
            <button type="button" onClick={() => setConfirmRemove(true)} className="underline">
              Remove this product
            </button>
          )}
        </p>
      </div>

      <Modal
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title="Remove this product?"
        size="md"
        footer={
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => setConfirmRemove(false)} className="rounded-md border border-gray-300 px-4 py-2 text-sm">
              Keep it
            </button>
            <button
              type="button"
              disabled={isRemoving}
              onClick={() =>
                startRemoving(async () => {
                  const result = await withdrawHotProduct(product.id);
                  setConfirmRemove(false);
                  if (!result.success) setError("remove", result.error);
                  else router.refresh();
                })
              }
              className="rounded-md bg-[#EE2A2E] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              Remove
            </button>
          </div>
        }
      >
        <p className="text-sm text-gray-700">It comes out of the showcase and you lose your place in line.</p>
      </Modal>
    </div>
  );
}
