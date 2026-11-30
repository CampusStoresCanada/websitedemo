/* eslint-disable @next/next/no-img-element */
import { formatMargin, formatPrice } from "@/lib/hot-products/rules";

/**
 * One product's slide, in the style of the Connected Exhibitor showcase deck.
 *
 * The same component is the preview a school sees as it fills in the form and
 * the slide in the deck, so what they approve is what goes on screen. Laid out
 * on a 1920 × 1080 canvas in `em`, where 1em is one canvas pixel at whatever
 * width the slide is shown.
 */

export type SlideProduct = {
  schoolName: string;
  schoolLogoUrl: string | null;
  schoolHeroUrl: string | null;
  schoolColor: string | null;
  presenterName: string | null;
  productName: string | null;
  photoUrl: string | null;
  vendor: string | null;
  booths: string[];
  priceCents: number | null;
  marginPercent: number | null;
  whyHot: string | null;
};

const GOTHAM = '"gotham", "Gotham", Arial, sans-serif';
const SLAB = '"museo-slab", Georgia, serif';
const NAVY = "#163D6D";
const RED = "#EE2A2E";

const fit = (length: number, table: Array<[number, number]>) =>
  (table.find(([limit]) => length <= limit) ?? table[table.length - 1])[1];

function hex(color: string | null): string {
  const value = color?.trim() || NAVY;
  return value.startsWith("#") ? value : `#${value}`;
}

/** "University of Guelph" reads UNIVERSITY OF / GUELPH with the name in bold. */
function schoolLines(name: string): Array<{ text: string; bold: boolean }> {
  const of = /^(university|college) of (.+)$/i.exec(name);
  if (of) return [{ text: `${of[1]} of`, bold: false }, { text: of[2], bold: true }];
  const ends = /^(.+) (university|college|polytechnic(?: university)?)$/i.exec(name);
  if (ends) return [{ text: ends[1], bold: true }, { text: ends[2], bold: false }];
  return [{ text: name, bold: true }];
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <p style={{ fontFamily: GOTHAM }}>
      <span style={{ fontSize: "19em", fontWeight: 700, letterSpacing: ".14em", textTransform: "uppercase", color: RED }}>
        {children}
      </span>
    </p>
  );
}

function Band() {
  const row = (text: string, size: number, color: string, gap: string) => (
    <div style={{ fontSize: `${size}em`, fontWeight: 900, lineHeight: 1, color, whiteSpace: "nowrap", letterSpacing: "-.01em" }}>
      {Array.from({ length: 16 }, (_, i) => (
        <span key={i} style={{ marginRight: gap }}>
          {text}
        </span>
      ))}
    </div>
  );
  return (
    <div
      aria-hidden
      style={{ position: "absolute", left: 0, right: 0, top: 0, height: "82em", background: RED, overflow: "hidden", fontFamily: GOTHAM }}
    >
      <div style={{ position: "absolute", left: "-40em", top: "8em" }}>{row("CHOSEN BY CSC MEMBERS", 22, "#fff", ".35em")}</div>
      <div style={{ position: "absolute", left: "-90em", top: "31em" }}>{row("HOT PRODUCT", 52, "#16345a", ".18em")}</div>
    </div>
  );
}

function Frame({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <div style={{ containerType: "inline-size", width: "100%" }}>
      <section
        aria-label={label}
        style={{
          fontSize: "calc(100cqw / 1920)",
          position: "relative",
          width: "100%",
          aspectRatio: "16 / 9",
          overflow: "hidden",
          background: "#D5D9E0",
        }}
      >
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: 'url("/showcase/map.webp") center / cover',
            opacity: 0.55,
            mixBlendMode: "multiply",
          }}
        />
        <div
          style={{ position: "absolute", inset: 0, background: "linear-gradient(100deg, rgba(22,61,109,.10), rgba(255,255,255,.35))" }}
        />
        {children}
      </section>
    </div>
  );
}

export function HotProductCover({ name, when }: { name: string; when: string }) {
  return (
    <Frame label={name}>
      <Band />
      <div style={{ position: "absolute", left: "120em", top: "290em", width: "1150em", fontFamily: GOTHAM }}>
        <Label>{when}</Label>
        {name.split(" ").map((word) => (
          <p key={word}>
            <span style={{ fontSize: "150em", fontWeight: 700, textTransform: "uppercase", color: "#111", lineHeight: 0.98, letterSpacing: "-.02em" }}>
              {word}
            </span>
          </p>
        ))}
      </div>
      <img
        src="/logos/conference-2027-mark.svg"
        alt=""
        style={{ position: "absolute", right: "140em", top: "270em", height: "620em" }}
      />
    </Frame>
  );
}

/**
 * `preview` shows a faint stand-in for anything not filled in yet. In the deck
 * an unanswered question simply isn't there.
 */
export default function HotProductSlide({ product, preview = false }: { product: SlideProduct; preview?: boolean }) {
  const color = hex(product.schoolColor);
  const or = (value: string | null | undefined, standIn: string) => value?.trim() || (preview ? standIn : "");
  const name = or(product.productName, "Your product");
  const why = or(product.whyHot, "Why it's hot");
  const vendor = or(product.vendor, "Your vendor");
  const presenter = or(product.presenterName, "Who's presenting");
  const faint = (value: unknown) => (value === null || value === "" || value === undefined ? 0.35 : 1);
  const lines = schoolLines(product.schoolName);
  const schoolSize = fit(Math.max(...lines.map((l) => l.text.length)), [[10, 62], [15, 52], [22, 44], [80, 36]]);
  // A cut-out sits on the strip; an ordinary photo gets a frame.
  const cutOut = /\.png($|\?)/i.test(product.photoUrl ?? "");

  return (
    <Frame label={`${product.schoolName}: ${name}`}>
      <div style={{ position: "absolute", left: "250em", top: "82em", bottom: 0, width: "470em", overflow: "hidden", background: color }}>
        {product.schoolHeroUrl && (
          <>
            <img
              src={product.schoolHeroUrl}
              alt=""
              style={{ width: "100%", height: "100%", objectFit: "cover", filter: "grayscale(1) contrast(1.12) brightness(1.08)" }}
            />
            <div style={{ position: "absolute", inset: 0, background: color, mixBlendMode: "multiply", opacity: 0.82 }} />
          </>
        )}
      </div>

      <div
        style={{
          position: "absolute",
          left: "60em",
          bottom: 0,
          width: "850em",
          height: "900em",
          display: "flex",
          alignItems: product.photoUrl && cutOut ? "flex-end" : "center",
          justifyContent: "center",
        }}
      >
        {product.photoUrl ? (
          <img
            src={product.photoUrl}
            alt={name}
            style={{
              ...(cutOut
                ? { width: "100%", height: "96%", objectFit: "contain", objectPosition: "bottom" }
                : { width: "660em", maxHeight: "780em", objectFit: "cover", borderRadius: "18em" }),
              filter: "drop-shadow(0 28em 46em rgba(0,0,0,.42))",
            }}
          />
        ) : preview ? (
          <div
            style={{
              width: "520em",
              height: "520em",
              borderRadius: "18em",
              border: "4em dashed rgba(255,255,255,.85)",
              background: "rgba(255,255,255,.35)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <span style={{ fontSize: "34em", fontFamily: GOTHAM, fontWeight: 700, color: "#fff" }}>Your photo</span>
          </div>
        ) : null}
      </div>

      <Band />

      <div style={{ position: "absolute", left: "980em", right: "96em", top: "132em", bottom: "60em", fontFamily: GOTHAM }}>
        <div style={{ display: "flex", alignItems: "center", gap: "30em" }}>
          {product.schoolLogoUrl && (
            <div
              style={{
                width: "130em",
                height: "130em",
                borderRadius: "50%",
                background: "#fff",
                flex: "none",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                boxShadow: "0 6em 24em rgba(16,45,81,.14)",
              }}
            >
              <img src={product.schoolLogoUrl} alt="" style={{ maxWidth: "96em", maxHeight: "82em" }} />
            </div>
          )}
          <div>
            {lines.map((line) => (
              <p key={line.text} style={{ lineHeight: 0 }}>
                <span
                  style={{
                    fontSize: `${schoolSize}em`,
                    fontWeight: line.bold ? 700 : 400,
                    lineHeight: 1.04,
                    textTransform: "uppercase",
                    color: "#15181D",
                  }}
                >
                  {line.text}
                </span>
              </p>
            ))}
          </div>
        </div>

        {presenter && (
          <div style={{ marginTop: "34em", opacity: faint(product.presenterName) }}>
            <Label>Presented by</Label>
            <p style={{ lineHeight: 0 }}>
              <span style={{ fontSize: "40em", color: "#111", lineHeight: 1.25 }}>{presenter}</span>
            </p>
          </div>
        )}

        {name && (
          <h3 style={{ marginTop: "30em", opacity: faint(product.productName), lineHeight: 0 }}>
            <span
              style={{
                display: "block",
                fontSize: `${fit(name.length, [[14, 104], [24, 86], [40, 68], [60, 54]])}em`,
                fontWeight: 700,
                lineHeight: 1,
                letterSpacing: "-.02em",
                color: "#111",
                textWrap: "balance",
              }}
            >
              {name}
            </span>
          </h3>
        )}

        {why && (
          <div style={{ marginTop: "30em", maxWidth: "820em", opacity: faint(product.whyHot) }}>
            <Label>Why it&apos;s hot</Label>
            <p style={{ lineHeight: 0, marginTop: "8em" }}>
              <span
                style={{
                  display: "block",
                  fontFamily: SLAB,
                  fontWeight: 300,
                  fontSize: `${fit(why.length, [[90, 34], [150, 30], [220, 26]])}em`,
                  lineHeight: 1.36,
                  color: "#23303F",
                  textWrap: "balance",
                }}
              >
                {why}
              </span>
            </p>
          </div>
        )}

        <div style={{ position: "absolute", left: 0, bottom: 0, display: "flex", gap: "44em" }}>
          {(product.priceCents !== null || preview) && (
            <div style={{ opacity: faint(product.priceCents) }}>
              <Label>Price</Label>
              <p style={{ lineHeight: 0 }}>
                <span style={{ fontSize: "52em", fontWeight: 700, color: NAVY, lineHeight: 1.1 }}>
                  {product.priceCents !== null ? formatPrice(product.priceCents) : "$0.00"}
                </span>
              </p>
            </div>
          )}
          {(product.marginPercent !== null || preview) && (
            <div style={{ opacity: faint(product.marginPercent) }}>
              <Label>Margin</Label>
              <p style={{ lineHeight: 0 }}>
                <span style={{ fontSize: "52em", fontWeight: 700, color: NAVY, lineHeight: 1.1 }}>
                  {product.marginPercent !== null ? formatMargin(product.marginPercent) : "0%"}
                </span>
              </p>
            </div>
          )}
        </div>

        {vendor && (
          <div
            style={{
              position: "absolute",
              right: 0,
              bottom: 0,
              display: "flex",
              alignItems: "center",
              gap: "24em",
              textAlign: "right",
              opacity: faint(product.vendor),
            }}
          >
            <div style={{ maxWidth: "290em" }}>
              <p style={{ lineHeight: 0 }}>
                <span style={{ fontSize: "20em", letterSpacing: ".12em", textTransform: "uppercase", color: NAVY, lineHeight: 1.3 }}>
                  {product.booths.length > 0 ? `Booth ${product.booths.join(", ")}` : "Vendor"}
                </span>
              </p>
              <p style={{ lineHeight: 0 }}>
                <span
                  style={{
                    display: "block",
                    fontSize: `${fit(vendor.length, [[12, 36], [22, 30], [80, 25]])}em`,
                    fontWeight: 700,
                    color: NAVY,
                    lineHeight: 1.1,
                  }}
                >
                  {vendor}
                </span>
              </p>
            </div>
            <img src="/logos/conference-2027-mark.svg" alt="" style={{ height: "112em" }} />
          </div>
        )}
      </div>
    </Frame>
  );
}
